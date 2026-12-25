import { createHmac, timingSafeEqual } from 'node:crypto';

import { BadRequestException, HttpStatus, Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { t } from '@yanimda/messages';
import { and, asc, eq, isNull, sql } from 'drizzle-orm';

import { fail } from '../../common/catalog-error';
import { OutboxBus } from '../../common/outbox';
import { safeError } from '../../common/safe-error';
import { DB, type Db } from '../../db/client';
import { auditLog, contact, familyMember, protectedPerson } from '../../db/schema';
import { contactNoticeEnabled, dueNotices, optOut } from '../profile/contact-items';
import type { CpaasProvider } from '../telephony/cpaas';
import { BILLING_CONFIG, BILLING_SMS, type BillingConfig, CONSUMER_ACCOUNTS } from './billing.service';
import type { ConsumerAccounts } from './consumer-accounts';
import { daytime, publishNotice } from './notice';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** SMS gidemezse en çok bu süre denenir; sonra bırakılır (aylar sonra gelen "sizi ekledi" anlamsızdır). */
const GIVE_UP_MS = 3 * 86_400_000;

const mac = (secret: string, id: string) =>
  createHmac('sha256', secret).update(`contact-optout:${id}`).digest('base64url').slice(0, 22);

/** SMS bağlantısındaki imzalı kod. Tek kullanım: kişi çıkınca aynı kod bir daha çalışmaz. */
export const optOutCode = (secret: string, contactId: string) => `${contactId}.${mac(secret, contactId)}`;

export function readOptOutCode(secret: string, code: unknown): string | null {
  if (typeof code !== 'string') return null;
  const [id, sig, ...rest] = code.trim().split('.');
  if (!id || !sig || rest.length || !UUID.test(id)) return null;
  const want = Buffer.from(mac(secret, id.toLowerCase()));
  const got = Buffer.from(sig);
  return want.length === got.length && timingSafeEqual(want, got) ? id.toLowerCase() : null;
}

/**
 * T-107 aranacak kişiye bilgi: rehbere yeni numara eklenince bir kez S-CONTACT-ADDED SMS'i (kim, kimin için ekledi ve
 * "Beni çıkar" bağlantısı). `CONTACT_NOTICE`: üretimde varsayılan kapalı (contactNoticeEnabled). Numara ve ad log'a / denetime yazılmaz.
 */
@Injectable()
export class ContactNoticeService {
  private readonly log = new Logger('ContactNotice');

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(OutboxBus) private readonly outbox: OutboxBus,
    @Inject(BILLING_CONFIG) private readonly cfg: BillingConfig,
    @Inject(CONSUMER_ACCOUNTS) private readonly accounts: Pick<ConsumerAccounts, 'contactOf'>,
    @Optional() @Inject(BILLING_SMS) private readonly sms: Pick<CpaasProvider, 'sendSms'> | null = null,
  ) {}

  /** Bekleyen bilgi SMS'leri; gönderilen sayısı. Kişinin saatinde 09–20 dışında bekler. */
  async sweep(now = new Date()): Promise<number> {
    if (!this.sms || !contactNoticeEnabled(this.cfg.env)) return 0;
    let n = 0;
    for (const row of await dueNotices(this.db)) {
      const [person] = await this.db
        .select()
        .from(protectedPerson)
        .where(sql`${protectedPerson.id}::text = ${row.protectedPersonId}`);
      if (!person || now.getTime() - row.createdAt.getTime() > GIVE_UP_MS) {
        await this.db.update(contact).set({ noticeDue: false }).where(eq(contact.id, row.id));
        continue;
      }
      if (!daytime(now, person.timezone)) continue;
      // Önce sahiplen: iki kopya aynı kişiye iki SMS göndermesin.
      const mine = await this.db
        .update(contact)
        .set({ noticeDue: false, noticeSentAt: now })
        .where(and(eq(contact.id, row.id), eq(contact.noticeDue, true), isNull(contact.noticeSentAt)))
        .returning({ id: contact.id });
      if (!mine.length) continue;
      try {
        const link = `${this.cfg.webBase}/cikar#k=${optOutCode(this.cfg.signupSecret, row.id)}`;
        const owner = await this.ownerName(person.id);
        await this.sms.sendSms(
          row.phoneE164,
          t('S-CONTACT-ADDED', person.language, { owner, name: person.displayName, link }),
        );
        await this.db.insert(auditLog).values({
          actorKind: 'SYSTEM',
          actorId: null,
          action: 'profile.contact_notice_sent',
          entityType: 'protected_person',
          entityId: person.id,
          data: { contactId: row.id, code: 'S-CONTACT-ADDED' },
        });
        n++;
      } catch (e) {
        await this.db.update(contact).set({ noticeDue: true, noticeSentAt: null }).where(eq(contact.id, row.id));
        this.log.warn(`Bilgi SMS'i gönderilemedi (kayıt=${row.id}): ${safeError(e)}`);
      }
    }
    return n;
  }

  private async ownerName(personId: string): Promise<string> {
    const [m] = await this.db
      .select({ name: familyMember.displayName, subject: familyMember.subject })
      .from(familyMember)
      .where(and(eq(familyMember.protectedPersonId, personId), eq(familyMember.role, 'OWNER')))
      .orderBy(asc(familyMember.createdAt))
      .limit(1);
    if (m?.name) return m.name;
    const c = m && (await this.accounts.contactOf(m.subject).catch(() => null));
    return (c && `${c.firstName} ${c.lastName}`.trim()) || t('F-NAME-UNKNOWN');
  }

  /** POST /v1/public/contacts/opt-out { code } — kişi listeden kendisi çıkar; hesap sahibine F-CONTACT-OPTOUT. */
  async optOut(code: unknown, now = new Date()): Promise<{ optedOut: true }> {
    const id = readOptOutCode(this.cfg.signupSecret, code);
    if (!id) throw fail(BadRequestException, 'F-ERR-OPTOUT-INVALID');
    await this.db.transaction(async (tx) => {
      const r = await optOut(tx, id);
      if (!r) throw fail(HttpStatus.GONE, 'F-ERR-OPTOUT-USED');
      await tx.insert(auditLog).values({
        actorKind: 'USER',
        actorId: null,
        action: 'profile.contact_opted_out',
        entityType: 'protected_person',
        entityId: r.personId,
        data: { contactId: id, contactsLeft: r.countLeft },
      });
      if (UUID.test(r.personId))
        await publishNotice(
          this.outbox,
          tx,
          r.personId,
          {
            code: 'F-CONTACT-OPTOUT',
            dedupeKey: `contact:${id}:optout`,
            vars: { contact: r.name ?? t('F-NAME-UNKNOWN') },
          },
          now,
        );
    });
    this.outbox.notifyCommitted();
    return { optedOut: true };
  }
}
