import { BadRequestException, Inject, Injectable, Logger } from '@nestjs/common';

import { fail } from '../../common/catalog-error';
import { safeError } from '../../common/safe-error';
import { DB, type Db } from '../../db/client';
import { acceptMemberInvite, assertInviteUsable, inviteRateKey } from '../profile/members';
import {
  BILLING_CONFIG,
  type BillingConfig,
  BillingService,
  CONSUMER_ACCOUNTS,
  E164,
  EMAIL,
  obj,
  text,
} from './billing.service';
import type { ConsumerAccounts } from './consumer-accounts';
import { legalTexts } from './legal-texts';

/** Aynı davet koduyla saatte en çok bu kadar hesap denemesi (kod tek kullanımlık; e-posta düzeltmeye yeter). */
const PER_CODE_HOUR = 5;

/**
 * T-107 hesabı olmayan aile üyesi: geçerli davet koduyla hesap açar ve doğrudan MEMBER olur. Abonelik, kişi ve ödeme
 * açılmaz (önceden üye önce kendi adına abonelik başlatmak zorundaydı). Üyelik yazılamazsa hesap geri alınır.
 */
@Injectable()
export class MemberSignupService {
  private readonly log = new Logger('MemberSignup');

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(BillingService) private readonly billing: Pick<BillingService, 'limit' | 'assertOpen'>,
    @Inject(CONSUMER_ACCOUNTS) private readonly accounts: ConsumerAccounts,
    @Inject(BILLING_CONFIG) private readonly cfg: BillingConfig,
  ) {}

  async signup(body: unknown, now = new Date()): Promise<{ protectedPersonId: string; role: 'MEMBER' }> {
    // Yeni kişisel veri toplar ve KVKK metnini onaylatır: taslak metinle üretimde kapalıdır (kayıt ile aynı kapı).
    this.billing.assertOpen();
    const b = obj(body);
    const email = text(b.email, 'email', 254).toLowerCase();
    if (!EMAIL.test(email)) throw fail(BadRequestException, 'A-ERR-FIELD-INVALID', { field: 'email' });
    const phone = text(b.phone, 'phone', 16);
    if (!E164.test(phone)) throw fail(BadRequestException, 'A-ERR-FIELD-E164', { field: 'phone' });
    const firstName = text(b.firstName, 'firstName', 60);
    const lastName = text(b.lastName, 'lastName', 60);
    if (b.kvkkVersion !== this.cfg.kvkkNoticeVersion) throw fail(BadRequestException, 'F-ERR-KVKK-VERSION');

    const key = inviteRateKey(b.code);
    if (key) await this.billing.limit(`member-signup:code:${key}`, PER_CODE_HOUR, 3600);
    await assertInviteUsable(this.db, b.code, now);

    const { subject } = await this.accounts.create({ email, phone, firstName, lastName });
    let accepted: Awaited<ReturnType<typeof acceptMemberInvite>>;
    try {
      accepted = await acceptMemberInvite(
        this.db,
        { kind: 'FAMILY', id: subject },
        { code: b.code, displayName: `${firstName} ${lastName}`.slice(0, 100) },
        now,
        { text: legalTexts(this.cfg.env, this.cfg.kvkkNoticeVersion).kvkkNotice, channel: 'WEB' },
      );
    } catch (e) {
      await this.accounts.remove(subject).catch((x) => this.log.warn(`Hesap telafisi: ${safeError(x)}`));
      throw e;
    }
    await this.accounts
      .sendSetupEmail(subject, `${this.cfg.webBase}/hesap`)
      .catch((e) => this.log.warn(`Kurulum e-postası: ${safeError(e)}`));
    return { protectedPersonId: accepted.protectedPersonId, role: 'MEMBER' };
  }
}
