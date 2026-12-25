import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  Optional,
} from '@nestjs/common';
import { type KafkaEnvelope, type NotifyRequest, TOPICS } from '@yanimda/contracts';
import { and, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import { v7 as uuidv7 } from 'uuid';

import { fail } from '../../common/catalog-error';
import { OutboxBus } from '../../common/outbox';
import { ALARM_KINDS } from '../../common/rate-limit';
import { safeError } from '../../common/safe-error';
import { DB, type Db } from '../../db/client';
import { auditLog, device } from '../../db/schema';
import { ProtectionService } from '../event/protection.service';
import { loadRulePack, RULES, type RulesProvider, staticRules } from '../event/rules.loader';
import { REDIS } from '../signal/idempotency.store';
import type { SignalRejectReason } from '../signal/signal-reject';
import { BRIDGED_MODELS } from './adapters/ble-bridged.adapter';
import { setupRequirementOf, type StoredHealth } from './device-health';
import { assertDeviceLimits, classOf, DeviceLimitError, lockPerson, notifyDeviceLimit } from './device-limits';
import { type DevicePrincipal, EnrollmentService, type TokenResponse } from './enrollment.service';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PHONE_KINDS: readonly string[] = ['ANDROID_PHONE', 'IOS_PHONE'];
const str = (v: unknown, max: number) => (typeof v === 'string' && v.length > 0 && v.length <= max ? v : undefined);

/** Kurulum sihirbazının bildirebileceği eksikler (yanimda-android `Requirement`). */
export const SETUP_REQUIREMENTS = [
  'NOTIFICATIONS',
  'CALLS',
  'LOCATION',
  'LOCATION_BACKGROUND',
  'MOTION',
  'BATTERY',
  'WATCH',
  'HEALTH',
] as const;

export interface SetupStateView {
  deviceId: string;
  kind: string;
  step: string;
  completed: boolean;
  missing: string[];
  watchPaired: boolean | null;
  updatedAt: string;
}

const setupKey = (deviceId: string) => `device:setup:${deviceId}`;

/**
 * Telefon ↔ saat bağı (B-03) ve kurulum ilerlemesi (B-02, T-042):
 * - Telefon, eşleşik saatini aynı kişiye kaydeder (`POST /devices/{telefon}/companions`); saatte kod yazılmaz.
 *   Kaldırılmış saat 409 P-ERR-WATCH-REMOVED: yalnız aile yeniden ekler (`POST /devices/{saat}/restore`).
 * - Telefon token'ı aynı kişinin etkin saat(ler)inin sinyallerini köprüleyebilir (saat cihaz kimliğiyle; adaptör
 *   WEAROS_WATCH). Başka kişi, iptal edilmiş saat veya telefon olmayan token → o sinyal reddedilir (yazılmaz);
 *   partinin geri kalanı yazılır. Partide kabul edilebilir sinyal yoksa 403.
 * - Kurulum durumu Redis'te (kalıcı şema gerekmez; aile ekranı için anlık görüntü). Kurulum eksik izinle bittiyse
 *   aileye F-PERM (gün başına aynı eksik kümesi için bir kez).
 * Log'da kişi/cihaz kimliği, token yok.
 */
@Injectable()
export class CompanionService {
  private readonly log = new Logger('Companion');
  private readonly rules: RulesProvider;

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(REDIS) private readonly redis: Pick<Redis, 'get' | 'set'>,
    @Inject(OutboxBus) private readonly outbox: Pick<OutboxBus, 'publish'>,
    @Inject(EnrollmentService) private readonly enrollment: Pick<EnrollmentService, 'issueToken'>,
    @Optional() @Inject(RULES) rules?: RulesProvider,
    /** T-103: saat kaydında kapsama satırı hemen güncellenir. */
    @Optional() @Inject(ProtectionService) private readonly protection?: Pick<ProtectionService, 'coverage'>,
  ) {
    this.rules = rules ?? staticRules(loadRulePack());
  }

  // MARK: Saat kaydı

  async enrollCompanion(
    p: DevicePrincipal,
    body: unknown,
    now = new Date(),
  ): Promise<{ created: boolean; body: TokenResponse }> {
    if (!PHONE_KINDS.includes(p.kind)) throw fail(ForbiddenException, 'P-ERR-PHONE-ONLY-WATCH');
    const b = (body ?? {}) as Record<string, unknown>;
    if (typeof b.deviceId !== 'string' || !UUID.test(b.deviceId))
      throw fail(BadRequestException, 'A-ERR-FIELD-UUID', { field: 'deviceId' });
    if ((b.kind ?? 'WEAROS_WATCH') !== 'WEAROS_WATCH')
      throw fail(BadRequestException, 'A-ERR-FIELD-ENUM', { field: 'kind', values: 'WEAROS_WATCH' });
    const id = b.deviceId.toLowerCase();
    if (id === p.deviceId) throw fail(BadRequestException, 'P-ERR-SELF-AS-WATCH');
    const base = {
      protectedPersonId: p.protectedPersonId,
      kind: 'WEAROS_WATCH',
      model: str(b.model, 100) ?? null,
      osVersion: str(b.osVersion, 50) ?? null,
      appVersion: str(b.appVersion, 50) ?? null,
    };

    const { created, enrolledAt } = await this.db
      .transaction(async (tx) => {
        await lockPerson(tx, p.protectedPersonId); // kilit sırası: kişi → cihaz → kapsama
        const [row] = await tx
          .select({
            personId: device.protectedPersonId,
            kind: device.kind,
            revokedAt: device.revokedAt,
            enrolledAt: device.enrolledAt,
          })
          .from(device)
          .where(eq(device.id, id))
          .for('update');
        const cls = await classOf(tx, 'WEAROS_WATCH');
        const fields = { ...base, modelId: cls.modelId, category: cls.category, tier: cls.tier, retiredAt: null };
        // T-085 (S1.7): yeni saat kişi başına sınırlara takılabilir.
        if (!row) {
          await assertDeviceLimits(tx, p.protectedPersonId, cls, id);
          await tx.insert(device).values({ id, ...fields, enrolledAt: now });
          await this.protection?.coverage.syncDevices(tx, p.protectedPersonId, { add: id }, now);
          return { created: true, enrolledAt: now };
        }
        if (row.personId !== p.protectedPersonId || row.kind !== 'WEAROS_WATCH')
          throw fail(ConflictException, 'P-ERR-DEVICE-EXISTS');
        // Aile / yönetici kaldırdıysa saat yalnız aile yeniden ekleyince döner (POST /devices/{id}/restore);
        // telefonun yeniden eşleştirmesi kaldırılmış saati diriltmez.
        if (row.revokedAt) throw fail(ConflictException, 'P-ERR-WATCH-REMOVED');
        // Aynı kişinin etkin saati: yeniden deneme (yanıt yolda kayboldu) veya telefon yeniden kuruldu → yeni token.
        await tx
          .update(device)
          .set({ model: fields.model, osVersion: fields.osVersion, appVersion: fields.appVersion })
          .where(eq(device.id, id));
        return { created: false, enrolledAt: row.enrolledAt };
      })
      .catch(async (e: unknown) => {
        if (!(e instanceof DeviceLimitError)) throw e;
        await notifyDeviceLimit(this.db, this.outbox, e.protectedPersonId, now).catch((err: unknown) =>
          this.log.warn(`F-DEVICE-LIMIT yazılamadı: ${safeError(err)}`),
        );
        // Kodu yaşlının telefonu gösterir: aile metni (F-DEVICE-LIMIT) yerine onun yapabileceğini söyleyen kendi kodu.
        throw fail(ConflictException, 'P-ERR-WATCH-LIMIT');
      });
    this.log.log(`Saat telefon üzerinden kaydedildi${created ? '' : ' (yeniden)'}`);
    return {
      created,
      body: this.enrollment.issueToken(
        {
          deviceId: id,
          protectedPersonId: p.protectedPersonId,
          kind: 'WEAROS_WATCH',
          enrolledAtMs: enrolledAt?.getTime(),
        },
        now,
      ),
    };
  }

  // MARK: Köprü yetkisi

  /**
   * Token'lı partinin izni (signal.controller), sinyal başına: her sinyal token'ın kişisine ait olmalı; deviceId
   * token'ın cihazı değilse token telefon olmalı ve cihaz aynı kişinin etkin saati olmalı. Uymayan sinyalin sırası
   * nedeniyle döner; SignalService yalnız onu reddeder (D-01: telefonun SOS'u, aynı partideki az önce iptal edilmiş
   * saatin HEARTBEAT'i yüzünden kaybolmaz). Partide kabul edilebilir sinyal kalmazsa SignalService 403 döner.
   * Reddedilen sinyal hiç yazılmaz; kabul edilenler zaten token'ın yetkisinde — sinyal başına ret yetki açmaz.
   */
  async authorizeBatch(p: DevicePrincipal | undefined, batch: unknown): Promise<Map<number, SignalRejectReason>> {
    const denied = new Map<number, SignalRejectReason>();
    if (!p || !Array.isArray(batch)) return denied;
    const bridged = new Map<number, string>();
    (batch as ({ deviceId?: unknown; protectedPersonId?: unknown; kind?: unknown } | null)[]).forEach((s, i) => {
      if (s?.protectedPersonId !== p.protectedPersonId) denied.set(i, 'PERSON_MISMATCH');
      // T-103 (S-C-089): süresi dolmuş token yalnız alarm taşır (telefonun köprülediği saatin alarmı dahil).
      else if (p.tokenExpired && !ALARM_KINDS.has(String(s.kind))) denied.set(i, 'TOKEN_EXPIRED');
      else if (s.deviceId === p.deviceId) return;
      else if (
        !PHONE_KINDS.includes(p.kind) ||
        typeof s.deviceId !== 'string' ||
        !UUID.test(s.deviceId) ||
        s.deviceId !== s.deviceId.toLowerCase()
      )
        denied.set(i, 'DEVICE_MISMATCH');
      else bridged.set(i, s.deviceId);
    });
    if (!bridged.size) return denied;
    const rows = await this.db
      .select({ id: sql<string>`${device.id}::text` })
      .from(device)
      .where(
        and(
          inArray(sql`${device.id}::text`, [...new Set(bridged.values())]),
          eq(device.protectedPersonId, p.protectedPersonId),
          // T-092 (S7.5): bu telefona bağlı etkin BLE cihazlar da (POST /devices/bridged); sinyal türünü adaptör sınar.
          or(
            eq(device.kind, 'WEAROS_WATCH'),
            and(inArray(device.kind, BRIDGED_MODELS), eq(device.bridgeDeviceId, p.deviceId)),
          ),
          isNull(device.revokedAt),
        ),
      );
    const active = new Set(rows.map((r) => r.id));
    for (const [i, id] of bridged) if (!active.has(id)) denied.set(i, 'DEVICE_NOT_BRIDGED');
    return denied;
  }

  /**
   * T-103 (S-C-089): süresi dolmuş token'la alınan alarm partisi denetime yazılır (yalnız türler; konum, kişi yok).
   * Sinyal bu noktada yazılmıştır: denetim hatası yanıtı düşürmez.
   */
  async auditExpiredToken(p: DevicePrincipal, batch: unknown): Promise<void> {
    const kinds = (Array.isArray(batch) ? batch : [])
      .map((s) => String((s as { kind?: unknown } | null)?.kind))
      .filter((k) => ALARM_KINDS.has(k));
    try {
      await this.db.insert(auditLog).values({
        actorKind: 'USER',
        actorId: p.deviceId,
        action: 'signal.expired_token',
        entityType: 'device',
        entityId: p.deviceId,
        data: { kinds: [...new Set(kinds)].sort() },
      });
    } catch (e) {
      this.log.warn(`Süresi dolmuş token denetimi yazılamadı: ${safeError(e)}`);
    }
  }

  // MARK: Kurulum durumu

  async setSetupState(p: DevicePrincipal, body: unknown, now = new Date()): Promise<void> {
    const b = (body ?? {}) as Record<string, unknown>;
    const step = str(b.step, 40);
    if (!step || !/^[A-Z_]+$/.test(step)) throw fail(BadRequestException, 'P-ERR-STEP-REQUIRED');
    if (typeof b.completed !== 'boolean')
      throw fail(BadRequestException, 'A-ERR-FIELD-BOOLEAN', { field: 'completed' });
    const rawMissing = b.missing ?? [];
    if (!Array.isArray(rawMissing) || rawMissing.length > SETUP_REQUIREMENTS.length)
      throw fail(BadRequestException, 'A-ERR-FIELD-ARRAY', { field: 'missing' });
    for (const m of rawMissing)
      if (!SETUP_REQUIREMENTS.includes(m as (typeof SETUP_REQUIREMENTS)[number]))
        throw fail(BadRequestException, 'A-ERR-FIELD-ENUM', {
          field: 'missing',
          values: SETUP_REQUIREMENTS.join(', '),
        });
    const missing = [...new Set(rawMissing as string[])].sort();
    const view: SetupStateView = {
      deviceId: p.deviceId,
      kind: p.kind,
      step,
      completed: b.completed,
      missing,
      watchPaired: typeof b.watchPaired === 'boolean' ? b.watchPaired : null,
      updatedAt: now.toISOString(),
    };
    await this.redis.set(setupKey(p.deviceId), JSON.stringify(view));
    if (!view.completed || !missing.length) return;
    const day = now.toISOString().slice(0, 10);
    const payload: NotifyRequest = {
      code: 'F-PERM',
      audience: 'FAMILY',
      protectedPersonId: p.protectedPersonId,
      dedupeKey: `setup-perm:${p.deviceId}:${day}:${missing.join(',')}`,
    };
    const env: KafkaEnvelope<NotifyRequest> = {
      eventId: uuidv7(),
      type: TOPICS.notifyRequested,
      version: 1,
      occurredAt: now.toISOString(),
      countryCode: this.rules.current().country,
      subjectUserId: p.protectedPersonId,
      payload,
    };
    await this.outbox.publish(TOPICS.notifyRequested, env);
  }

  /**
   * Aile ekranı: kişinin etkin cihazlarının son kurulum durumu (bildirmemiş cihaz listede yok). T-103: kurulumdan sonra
   * geri alınan izinler canlılık sinyaliyle gelir (`health.missingPerms`) ve eksiklere eklenir.
   */
  async setupStates(protectedPersonId: string): Promise<SetupStateView[]> {
    const rows = await this.db
      .select({ id: device.id, kind: device.kind, health: device.health, healthAt: device.healthAt })
      .from(device)
      .where(and(eq(device.protectedPersonId, protectedPersonId), isNull(device.revokedAt)));
    const out: SetupStateView[] = [];
    for (const r of rows) {
      let view: SetupStateView | null = null;
      try {
        const v = await this.redis.get(setupKey(r.id));
        if (v) view = JSON.parse(v) as SetupStateView;
      } catch (e) {
        this.log.warn(`Kurulum durumu okunamadı: ${safeError(e)}`);
      }
      const reported = ((r.health as StoredHealth | null)?.missingPerms ?? [])
        .map(setupRequirementOf)
        .filter((m): m is string => m !== null);
      if (view) out.push({ ...view, missing: [...new Set([...view.missing, ...reported])].sort() });
      else if (reported.length)
        out.push({
          deviceId: r.id,
          kind: r.kind,
          step: 'DONE',
          completed: true,
          missing: [...new Set(reported)].sort(),
          watchPaired: null,
          updatedAt: r.healthAt!.toISOString(),
        });
    }
    return out.sort((a, b) => a.deviceId.localeCompare(b.deviceId));
  }
}
