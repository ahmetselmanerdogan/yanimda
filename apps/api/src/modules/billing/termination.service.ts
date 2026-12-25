import { BadRequestException, Inject, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { type NotifyRequest, TOPICS } from '@yanimda/contracts';
import { and, eq, isNull, ne, sql } from 'drizzle-orm';

import { fail } from '../../common/catalog-error';
import { OutboxBus } from '../../common/outbox';
import { safeError } from '../../common/safe-error';
import { DB, type Db, type Tx } from '../../db/client';
import {
  accountTermination,
  auditLog,
  checkCall,
  checkPlan,
  contact,
  dailySummary,
  device,
  familyMember,
  invite,
  medicalSummary,
  memberInvite,
  protectedPerson,
  subscription,
  supervisorAlert,
  vendorLink,
  vitalAlert,
  vitalProfile,
  vitalReview,
  vitalSample,
} from '../../db/schema';
import { BridgedDeviceService } from '../device/bridged.service';
import { EnrollmentService } from '../device/enrollment.service';
import { EventService } from '../event/event.service';
import { ProtectionService } from '../event/protection.service';
import type { Actor } from '../profile/contacts';
import { ProfileService } from '../profile/profile.service';
import { publishNotice } from './notice';
import { dateText, refundMinor } from './plans';
import { queueProviderCancel } from './provider-cancel';
import type { ProviderName } from './providers/provider';
import { hasOpenEvent } from './subscription-protection';

export const TERMINATION_REASONS = ['DECEASED', 'CARE_HOME', 'OTHER'] as const;
export type TerminationReason = (typeof TERMINATION_REASONS)[number];

const DAY = 86_400_000;
/** Kapatılmış kişide kapsama uyarıları süresiz susar (`hold_until`); aile görünümünde gösterilmez. */
const HOLD_FOREVER = new Date('9999-01-01T00:00:00Z');
/** Purge sonrası zorunlu ad alanı: kişiyi tanıtmayan işaret. */
const ANONYMOUS_NAME = '-';

/** Kapatmanın değiştirdiği ayarlar (`account_termination.restore`); tarih ISO metin. */
interface Restore {
  checkPlan: boolean;
  dailySummary: boolean;
  holdMode: string | null;
  holdUntil: string | null;
  learningModeUntil: string | null;
}

export const purgeDays = (env: NodeJS.ProcessEnv = process.env): number => {
  const n = Number(env.ACCOUNT_PURGE_DAYS || 30);
  return Number.isInteger(n) && n >= 0 ? n : 30;
};

/**
 * T-107 hizmeti sonlandırma (vefat, bakım evi, diğer). Abonelik iptal edilir (sağlayıcı iptali kuyrukta yeniden
 * denenir), cihazlar mevcut kaldırma yolundan geçer, alarm olmayan açık olaylar kapanır, hatırlatma ve düzenli aramalar
 * durur; kişisel veri `ACCOUNT_PURGE_DAYS` (30) gün sonra silinir. Süren acil olay (P1–P2) varken yalnız istek
 * kaydedilir, olay kapanınca uygulanır. Vefatta aileye ödeme ya da otomatik bildirim gitmez.
 */
@Injectable()
export class TerminationService {
  private readonly log = new Logger('Termination');

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(OutboxBus) private readonly outbox: OutboxBus,
    @Inject(ProfileService) private readonly profile: Pick<ProfileService, 'authorizeOwner'>,
    @Inject(EnrollmentService) private readonly enrollment: Pick<EnrollmentService, 'revoke'>,
    @Inject(EventService) private readonly events: Pick<EventService, 'closeBySystem'>,
    @Inject(ProtectionService) private readonly protection: ProtectionService,
    @Optional() @Inject(BridgedDeviceService) private readonly bridged?: BridgedDeviceService,
  ) {}

  /** POST /v1/protected-persons/{id}/terminate { reason } — OWNER ya da yönetici. Tekrarı aynı sonucu verir. */
  async terminate(actor: Actor, personId: string, body: unknown, now = new Date()): Promise<void> {
    await this.profile.authorizeOwner(actor, personId);
    const reason = (body as Record<string, unknown> | null)?.reason;
    if (!TERMINATION_REASONS.includes(reason as TerminationReason))
      throw fail(BadRequestException, 'A-ERR-FIELD-ENUM', { field: 'reason', values: TERMINATION_REASONS.join(' | ') });
    const id = personId.toLowerCase();
    await this.db.transaction(async (tx) => {
      const [person] = await tx.select().from(protectedPerson).where(eq(protectedPerson.id, id)).for('update');
      if (!person) throw fail(NotFoundException, 'F-ERR-PERSON-NOT-FOUND');
      const fresh = await tx
        .insert(accountTermination)
        .values({
          protectedPersonId: id,
          reason: reason as string,
          requestedAt: now,
          requestedBy: actor.id ?? actor.kind,
          purgeAt: new Date(now.getTime() + purgeDays() * DAY),
        })
        .onConflictDoNothing()
        .returning({ id: accountTermination.protectedPersonId });
      if (!fresh.length) return;
      await audit(tx, actor.kind, actor.id ?? null, 'profile.termination_requested', id, { reason });
    });
    await this.complete(id, now);
  }

  /** Bekleyen kapatmalar (açık olay bitti, yarıda kalan) ve süresi dolan silmeler. */
  async sweep(now = new Date()): Promise<{ completed: number; purged: number }> {
    let completed = 0;
    let purged = 0;
    const open = await this.db
      .select({ id: accountTermination.protectedPersonId })
      .from(accountTermination)
      .where(isNull(accountTermination.completedAt))
      .limit(50);
    for (const { id } of open)
      try {
        if (await this.complete(id, now)) completed++;
      } catch (e) {
        this.log.error(`Kapatma tamamlanamadı (kişi=${id}): ${safeError(e)}`);
      }
    const due = await this.db
      .select({ id: accountTermination.protectedPersonId })
      .from(accountTermination)
      .where(
        and(
          isNull(accountTermination.purgedAt),
          sql`${accountTermination.completedAt} IS NOT NULL`,
          sql`${accountTermination.purgeAt} <= ${now}`,
        ),
      )
      .limit(50);
    for (const { id } of due)
      try {
        if (await this.purge(id, now)) purged++;
      } catch (e) {
        this.log.error(`Kişi verisi silinemedi (kişi=${id}): ${safeError(e)}`);
      }
    return { completed, purged };
  }

  /** Adımlar tekrarlanabilir: yarıda kalırsa tarama baştan uygular, `completed_at` en sonda yazılır. */
  private async complete(id: string, now: Date): Promise<boolean> {
    const [row] = await this.db.select().from(accountTermination).where(eq(accountTermination.protectedPersonId, id));
    if (!row || row.completedAt) return false;
    // Süren acil durumda koruma ve cihaz bağlantısı kesilmez; operatör işini bitirir.
    if (await hasOpenEvent(this.db, id, 2)) return false;
    const deceased = row.reason === 'DECEASED';
    if (!(await this.db.transaction((tx) => this.shutDown(tx, id, row.requestedBy, deceased, now)))) return false;
    this.outbox.notifyCommitted();

    const devices = await this.db
      .select({ id: device.id })
      .from(device)
      .where(and(eq(device.protectedPersonId, id), isNull(device.revokedAt)));
    for (const d of devices) {
      await this.enrollment.revoke(d.id, now);
      await audit(this.db, 'SYSTEM', null, 'device.revoked', d.id, { reason: 'terminated' }, 'device');
      await this.protection.coverage.removeDevice(id, d.id, now);
      await this.bridged?.revokeBridgedOf(d.id, { kind: 'SYSTEM', id: null }, now);
    }

    const events = (await this.db.execute(sql`
      SELECT id FROM event.event WHERE protected_person_id = ${id} AND state <> 'CLOSED'`)) as unknown as {
      rows: { id: string }[];
    };
    for (const e of events.rows) await this.events.closeBySystem(e.id, 'SUPPRESSED', 'ACCOUNT_TERMINATED');
    if (deceased) await this.dropQueued(id, now);
    await this.db.transaction(async (tx) => {
      await tx.update(accountTermination).set({ completedAt: now }).where(eq(accountTermination.protectedPersonId, id));
      await audit(tx, 'SYSTEM', null, 'profile.terminated', id, { reason: row.reason, devices: devices.length });
    });
    this.log.log(`Hesap kapatıldı (kişi=${id})`);
    return true;
  }

  /** false: kişi bu arada kapatmaktan vazgeçti (withdrawTermination). */
  private async shutDown(tx: Tx, id: string, requestedBy: string, deceased: boolean, now: Date): Promise<boolean> {
    const [person] = await tx.select().from(protectedPerson).where(eq(protectedPerson.id, id)).for('update');
    const [row] = await tx
      .select()
      .from(accountTermination)
      .where(eq(accountTermination.protectedPersonId, id))
      .for('update');
    if (!row || row.completedAt) return false;
    if (!row.restore && person) {
      // Yarıda kalıp yinelenen kapatmada kapatılmış değerler saklananın üstüne yazılmasın.
      const [plan] = await tx.select().from(checkPlan).where(eq(checkPlan.protectedPersonId, id));
      const restore: Restore = {
        checkPlan: !!plan?.enabled,
        dailySummary: person.dailySummaryEnabled,
        holdMode: person.holdMode,
        holdUntil: person.holdUntil?.toISOString() ?? null,
        learningModeUntil: person.learningModeUntil?.toISOString() ?? null,
      };
      await tx.update(accountTermination).set({ restore }).where(eq(accountTermination.protectedPersonId, id));
    }
    const subs = await tx
      .select()
      .from(subscription)
      .where(and(eq(subscription.protectedPersonId, id), ne(subscription.status, 'CANCELED')))
      .for('update');
    for (const s of subs) {
      if (s.provider && s.providerSubscriptionRef)
        await queueProviderCancel(
          tx,
          {
            provider: s.provider as ProviderName,
            ref: s.providerSubscriptionRef,
            subscriptionId: s.id,
            reason: 'TERMINATED',
          },
          now,
        );
      await tx
        .update(subscription)
        .set({
          status: 'CANCELED',
          canceledAt: now,
          cancelAt: null,
          // İptal anında hesaplanmışsa o tutar kalır.
          refundMinor: s.refundMinor ?? (s.status === 'ACTIVE' ? refundMinor(s, now) : null),
          updatedAt: now,
        })
        .where(eq(subscription.id, s.id));
      await audit(
        tx,
        'SYSTEM',
        requestedBy,
        'subscription.canceled',
        s.id,
        { from: s.status, to: 'CANCELED' },
        'subscription',
      );
      if (!deceased && person)
        await publishNotice(
          this.outbox,
          tx,
          id,
          {
            code: 'F-CANCEL-MEMBERS',
            dedupeKey: `subscription:${s.id}:terminated:F-CANCEL-MEMBERS`,
            vars: { date: dateText(now, person.timezone) },
          },
          now,
          s.countryCode,
        );
    }
    await tx
      .update(protectedPerson)
      .set({
        status: 'CANCELED',
        learningModeUntil: null,
        dailySummaryEnabled: false,
        // Cihazlar kaldırılınca "koruma yok" uyarısı ne aileye ne operatöre gitsin.
        holdMode: 'TRAVEL',
        holdUntil: HOLD_FOREVER,
        updatedAt: now,
      })
      .where(eq(protectedPerson.id, id));
    await tx.update(checkPlan).set({ enabled: false, updatedAt: now }).where(eq(checkPlan.protectedPersonId, id));
    await tx.delete(checkCall).where(and(eq(checkCall.protectedPersonId, id), eq(checkCall.status, 'SCHEDULED')));
    await tx.delete(invite).where(and(eq(invite.protectedPersonId, id), isNull(invite.usedAt)));
    await tx.delete(memberInvite).where(and(eq(memberInvite.protectedPersonId, id), isNull(memberInvite.usedAt)));
    await tx.update(contact).set({ noticeDue: false }).where(eq(contact.protectedPersonId, id));
    return true;
  }

  /** Vefat: olaya bağlı olmayan, henüz gönderilmemiş aile bildirimleri gitmez. */
  private async dropQueued(id: string, now: Date) {
    const audience: NotifyRequest['audience'] = 'FAMILY';
    await this.db.execute(sql`
      UPDATE event.outbox SET processed_at = ${now}
      WHERE topic = ${TOPICS.notifyRequested} AND processed_at IS NULL AND pkey = ${id}
        AND envelope #>> '{payload,audience}' = ${audience} AND envelope #>> '{payload,eventId}' IS NULL`);
    await this.db.execute(sql`
      UPDATE notify.notification SET status = 'failed', error = 'account_closed', lease_until = NULL, fallback_done = true
      WHERE protected_person_id = ${id} AND event_id IS NULL AND status = 'queued'`);
  }

  /**
   * Süre dolunca kişisel veri silinir: rehber, aile bağı, davetler, tıbbi özet, değer ölçümleri, günlük özetler; kişi
   * satırı kimliksizleşir. Abonelik ve ödeme kayıtları, rıza kayıtları, olaylar ve denetim kaydı kalır (saklama.md S-1).
   */
  private purge(id: string, now: Date): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      const [row] = await tx
        .select()
        .from(accountTermination)
        .where(eq(accountTermination.protectedPersonId, id))
        .for('update');
      if (!row || row.purgedAt || !row.completedAt) return false;
      await tx.delete(contact).where(eq(contact.protectedPersonId, id));
      await tx.delete(invite).where(eq(invite.protectedPersonId, id));
      await tx.delete(memberInvite).where(eq(memberInvite.protectedPersonId, id));
      await tx.delete(familyMember).where(eq(familyMember.protectedPersonId, id));
      await tx.delete(medicalSummary).where(eq(medicalSummary.protectedPersonId, id));
      await tx.delete(checkPlan).where(eq(checkPlan.protectedPersonId, id));
      await tx.delete(dailySummary).where(eq(dailySummary.protectedPersonId, id));
      for (const x of [vitalSample, vitalAlert, vitalReview, vitalProfile])
        await tx.delete(x).where(eq(x.protectedPersonId, id));
      for (const t of ['vital_daily', 'vital_baseline', 'vital_silence'])
        await tx.execute(sql`DELETE FROM health.${sql.identifier(t)} WHERE protected_person_id = ${id}`);
      // Uyarı vardiya geçmişidir, kalır; kişi kimliği yalnız o anda aramak içindi.
      await tx
        .update(supervisorAlert)
        .set({ protectedPersonId: null })
        .where(eq(supervisorAlert.protectedPersonId, id));
      await tx
        .update(vendorLink)
        .set({ vendorAccountEnc: null, tokenEnc: null })
        .where(eq(vendorLink.protectedPersonId, id));
      await tx
        .update(device)
        .set({ nickname: null, voiceNumber: null, pushToken: null, bridgeAddressHash: null })
        .where(eq(device.protectedPersonId, id));
      await tx
        .update(protectedPerson)
        .set({
          displayName: ANONYMOUS_NAME,
          fullName: null,
          birthYear: null,
          addressLine: null,
          district: null,
          city: null,
          postalCode: null,
          lat: null,
          lng: null,
          geocodedAt: null,
          doorAccessNoteEnc: null,
          hearingSpeechImpaired: false,
          locationSharing: false,
          updatedAt: now,
        })
        .where(eq(protectedPerson.id, id));
      await tx.update(accountTermination).set({ purgedAt: now }).where(eq(accountTermination.protectedPersonId, id));
      await audit(tx, 'SYSTEM', null, 'profile.purged', id, {});
      return true;
    });
  }
}

/** Aile görünümü: hesap kapatma isteği (yoksa null). `reason` DECEASED ise web ve uygulama taziye metnini gösterir. */
export async function terminationOf(db: Pick<Db, 'select'>, personId: string) {
  const [r] = await db.select().from(accountTermination).where(eq(accountTermination.protectedPersonId, personId));
  return r
    ? { reason: r.reason as TerminationReason, pending: !r.completedAt, purgeAt: r.purgeAt.toISOString() }
    : null;
}

/**
 * Kapatmaktan vazgeçildi: istek (ve silme işi) düşer, kapatmanın kapattığı ayarlar eski değerine döner. Cihazlar
 * kaldırılmışsa yeniden eşleştirilir. Kişi satırı ve `row` çağıranda kilitlidir.
 */
export async function withdrawTermination(
  tx: Tx,
  row: typeof accountTermination.$inferSelect,
  actor: { kind: string; id?: string | null },
  now: Date,
): Promise<void> {
  const id = row.protectedPersonId;
  await tx.delete(accountTermination).where(eq(accountTermination.protectedPersonId, id));
  const r = row.restore as Restore | null;
  if (r) {
    // Süresi geçmiş bekleme / öğrenme modu geri konmaz.
    const ahead = (v: string | null) => (v && new Date(v) > now ? new Date(v) : null);
    const holdUntil = ahead(r.holdUntil);
    await tx
      .update(protectedPerson)
      .set({
        dailySummaryEnabled: r.dailySummary,
        holdMode: holdUntil ? r.holdMode : null,
        holdUntil,
        learningModeUntil: ahead(r.learningModeUntil),
        updatedAt: now,
      })
      .where(eq(protectedPerson.id, id));
    if (r.checkPlan)
      await tx.update(checkPlan).set({ enabled: true, updatedAt: now }).where(eq(checkPlan.protectedPersonId, id));
  }
  await audit(tx, actor.kind, actor.id ?? null, 'profile.termination_withdrawn', id, { completed: !!row.completedAt });
}

function audit(
  tx: Pick<Db, 'insert'>,
  actorKind: string,
  actorId: string | null,
  action: string,
  entityId: string,
  data: Record<string, unknown>,
  entityType = 'protected_person',
) {
  return tx.insert(auditLog).values({ actorKind, actorId, action, entityType, entityId, data });
}
