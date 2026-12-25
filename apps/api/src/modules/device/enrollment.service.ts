import { createHash, randomInt } from 'node:crypto';

import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  UnauthorizedException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { type SupervisorAlert, TOPICS } from '@yanimda/contracts';
import { catalogs } from '@yanimda/messages';
import { and, eq, gt, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import { v4 as uuidv4, v7 as uuidv7 } from 'uuid';

import { fail } from '../../common/catalog-error';
import { MemoryWindow } from '../../common/memory-window';
import { OutboxBus } from '../../common/outbox';
import { safeError } from '../../common/safe-error';
import { DB, type Db, type Tx } from '../../db/client';
import { auditLog, contact, device, invite, protectedPerson, signal } from '../../db/schema';
import { subscriptionProtection } from '../billing/subscription-protection';
import { inactivityThreshold } from '../event/decide';
import { ProtectionService } from '../event/protection.service';
import {
  chargingOf,
  heartbeatOf,
  type HeartbeatParams,
  ladderOf,
  loadRulePack,
  numbersOf,
  ruleFor,
  RULES,
  type RulesProvider,
  staticRules,
} from '../event/rules.loader';
import { latestConsent } from '../profile/consents';
import { REDIS } from '../signal/idempotency.store';
import { normalizePhone } from '../telephony/numbers';
import { bridgedOf, hasOpenUrgentEvent, notifyFamily, retireDevices } from './device-lifecycle';
import { assertDeviceLimits, classOf, DeviceLimitError, devicesToReplace, notifyDeviceLimit } from './device-limits';
import {
  DEVICE_TOKEN_REFRESH_BEFORE_SEC,
  type DeviceTokenKeyring,
  deviceTokenKeyring,
  signDeviceToken,
  verifyDeviceToken,
} from './device-token';
import { simulatorKnownPersonsOnly } from './simulator-mode';

export const INVITE_TTL_MS = 15 * 60_000;
/** Aynı IP'den 15 dk içinde en fazla bu kadar hatalı kod (6 hane = 10⁶ olasılık; kaba kuvveti durdurur). */
export const ENROLL_MAX_FAILURES = 10;
/**
 * T-103 (S-C-076) IP'den bağımsız toplam: çok IP'den dağıtılmış denemeyi de yavaşlatır. Dolunca kayıt tümüyle
 * kapanmaz (bozulan telefonun değişimi de bu uçtan geçer): hatası olan IP pencere sonuna dek bekler, hatasız IP'lerden
 * tüm sistemde ENROLL_SLOW_EVERY_SEC'te bir deneme alınır ve amire O-ENROLL-LIMIT gider. En çok 100 + 60 deneme / 15 dk:
 * aynı anda 20 geçerli kod varken pencere başına ≈ %0,3 tutturma olasılığı.
 */
export const ENROLL_MAX_FAILURES_TOTAL = 100;
export const ENROLL_SLOW_EVERY_SEC = 15;
const ENROLL_FAIL_WINDOW_SEC = 15 * 60;
const FAIL_TOTAL = 'total'; // IP olamaz: anahtarlar çakışmaz
const SLOW = 'enroll:slow';

/** Kayıt olabilen türler. SIMULATOR kayıt olmaz (kayıtsız cihaz zaten simülatöre düşer, üretimde kapalı). */
export const ENROLLABLE_KINDS = ['WEAROS_WATCH', 'ANDROID_PHONE', 'IOS_PHONE'] as const;
type EnrollableKind = (typeof ENROLLABLE_KINDS)[number];
const PHONE_KINDS: readonly string[] = ['ANDROID_PHONE', 'IOS_PHONE'];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CODE = /^\d{6}$/;

export interface DevicePrincipal {
  deviceId: string;
  protectedPersonId: string;
  kind: string;
  /** T-103: token'ın süresi dolmuş, ek süre içinde — yalnız alarm sinyali ve token yenileme. */
  tokenExpired?: true;
  /** H58: token'ın ait olduğu eşleşmenin anı (ms); yenilenen token aynı eşleşmeye bağlı kalır. */
  enrolledAtMs?: number;
}

export interface EnrollRequest {
  inviteCode: string;
  deviceId: string;
  kind: string;
  model?: string;
  osVersion?: string;
  appVersion?: string;
}

export interface TokenResponse {
  deviceId: string;
  protectedPersonId: string;
  token: string;
  expiresAt: string;
  refreshAfter: string;
}

export interface DeviceConfig {
  deviceId: string;
  protectedPersonId: string;
  kind: string;
  rulesVersion: number;
  sleepWindow: { timezone: string; start: string; end: string };
  devicePrompt: { fallWindowSec: number | null; inactivityWindowSec: number | null };
  inactivityThresholdMin: number | null;
  /** T-090 (S4.4): "şarj tamam" eşikleri — pil ≥ chargeDonePct ve ≥ chargeDoneMin dk şarjda (veya %100). */
  charging: { chargeDonePct: number; chargeDoneMin: number };
  /** T-090 (S4.9): bu cihazın son TEST sinyali (aylık deneme hatırlatması); hiç yoksa null. */
  lastTestAt: string | null;
  /** Cihazın göstereceği / seslendireceği metinler (katalog; saat W-*, telefon P-*). */
  messages: Record<string, { text: string; action?: string }>;
  /**
   * T-060 abonelik: `protectionActive=false` (askıda / iptal) iken cihaz koruma kapalı ekranını gösterir ve
   * `messageCode` metnini kullanır. status null = abonelik dışı kişi (koruma açık).
   */
  subscription: {
    status: 'TRIAL' | 'ACTIVE' | 'PAYMENT_PENDING' | 'SUSPENDED' | 'CANCELED' | null;
    protectionActive: boolean;
    until: string | null;
    messageCode: string | null;
  };
  /**
   * Operatörün arayan numaraları (T-054: telefon bu numaradan gelen aramayı hoparlöre alır, rehbere "Yanımda"
   * olarak ekler) ve ana ekranda gösterilen ad (P-HOME-OK `{operator}`). Ortam: OPERATOR_CALLER_IDS (virgüllü) ∪
   * TWILIO_FROM_NUMBER ∪ CPAAS_AGENT_NUMBER ∪ merkez numaraları (E.164, tekil), OPERATOR_DISPLAY_NAME.
   */
  operator: { name: string | null; callerIds: string[] };
  /** Telefon ana ekranı aile kısayolu: ilk sıradaki yakın (B-04). Yalnız telefonlara. */
  familyContact: { displayName: string | null; phone: string } | null;
  /**
   * T-103 sesli yedek yol: SOS `afterSec` içinde sunucu onayı almazsa cihaz merkezi arar (serviceNumber, açılmazsa
   * backupNumber; tanımsızsa null). publicNumber (112) yalnız kişinin kendisi çevirsin diye gösterilir.
   */
  emergency: {
    serviceNumber: string | null;
    backupNumber: string | null;
    publicNumber: string;
    afterSec: number;
  };
  /** T-103 canlılık: HEARTBEAT sıklığı ve en çok bekletme süresi (sn). */
  heartbeat: HeartbeatParams;
  /** T-103: abonelik koruması kapalıyken pasif veri toplanmaz; SOS, düşme ve HEARTBEAT her zaman gönderilir. */
  collect: { location: boolean; health: boolean; passive: boolean };
  /** T-103: aile son konumu şu an görebiliyor mu (aile ayarı ve yaşlının kendi kararı). */
  /** elderOptedOut: yaşlı kendisi kapattı ("Aç" eylemi anlamlı); değilse aile ayarı kapalıdır, telefondan açılamaz. */
  locationSharing: { familyCanSee: boolean; elderOptedOut: boolean };
  flags: { hearingImpaired: boolean };
}

/**
 * Operatör arayan numaraları ve adı (ortamdan; .env.example). Telefon, operatör aramasını arayan numarasından tanır:
 * CPaaS giden aramada TWILIO_FROM_NUMBER'ı gösterir, masa hattı CPAAS_AGENT_NUMBER'dır; merkez kişiyi ana veya yedek
 * numarasından (CPAAS_INBOUND_NUMBER / CPAAS_BACKUP_NUMBER) geri arayabilir. Hepsi OPERATOR_CALLER_IDS (virgüllü) ile
 * birleşir: E.164'e çevrilmiş ve tekil; geçersizler atılır.
 */
export function operatorInfo(env: NodeJS.ProcessEnv = process.env): DeviceConfig['operator'] {
  const callerIds = [
    ...new Set(
      [
        ...listedCallerIds(env),
        normalizePhone(env.TWILIO_FROM_NUMBER),
        normalizePhone(env.CPAAS_AGENT_NUMBER),
        normalizePhone(env.CPAAS_INBOUND_NUMBER),
        normalizePhone(env.CPAAS_BACKUP_NUMBER),
      ].filter((n): n is string => !!n),
    ),
  ];
  return { name: env.OPERATOR_DISPLAY_NAME?.trim() || null, callerIds };
}

const listedCallerIds = (env: NodeJS.ProcessEnv) =>
  (env.OPERATOR_CALLER_IDS ?? '')
    .split(',')
    .map((s) => normalizePhone(s))
    .filter((n): n is string => !!n);

/**
 * Açılış uyarısı: OPERATOR_CALLER_IDS verilmiş ama giden arama numaralarını (TWILIO_FROM_NUMBER, CPAAS_AGENT_NUMBER)
 * içermiyor — yapılandırma tutarsız (config yanıtına yine eklenir). Mesajda numara yok, yalnız sayılar.
 */
export function operatorCallerIdWarning(env: NodeJS.ProcessEnv = process.env): string | null {
  if (!env.OPERATOR_CALLER_IDS?.trim()) return null;
  const listed = new Set(listedCallerIds(env));
  const outbound = [env.TWILIO_FROM_NUMBER, env.CPAAS_AGENT_NUMBER]
    .map((v) => normalizePhone(v))
    .filter((n): n is string => !!n);
  const missing = new Set(outbound.filter((n) => !listed.has(n))).size;
  if (!missing) return null;
  return `OPERATOR_CALLER_IDS ${listed.size} numara içeriyor; giden arama numaralarından ${missing} tanesi listede yok (telefon yapılandırmasına eklenir)`;
}

/** Yeniden eşleşen / geri eklenen cihaz: iptal izleri ve önceki kurulumun bildirdikleri silinir. */
export const FRESH_PAIRING = {
  revokedAt: null,
  replacedBy: null,
  pushProvider: null,
  pushToken: null,
  pushSandbox: null,
  health: null,
  healthAt: null,
  fallConfirmedAt: null,
  fallConfirmedBy: null,
} as const;

const hashCode = (code: string) => createHash('sha256').update(`yanimda-invite:${code}`).digest('hex');
const str = (v: unknown, max: number) => (typeof v === 'string' && v.length > 0 && v.length <= max ? v : undefined);

/**
 * T-041 cihaz kaydı ve yapılandırması (+ T-040'ın davet kodu parçası).
 * - Davet: 6 haneli kod, 15 dk, tek kullanım; yalnız özeti saklanır.
 * - Kayıt: kod + istemcinin ürettiği deviceId → cihaz satırı + 1 yıllık token. Aynı cihaz aynı kodla yeniden
 *   denerse (yanıt yolda kayboldu) kodun süresi içinde yeni token alır; başka cihaz 400, etkin kayıtlı cihaz 409,
 *   kaldırılmış cihaz yeni davetle yeniden etkinleşir (eski token'ları geçersiz kalır).
 * - Doğrulama: imza + süre + cihaz iptal edilmemiş + kişi eşleşiyor. İptal sonrası 401.
 * Log'larda kod, token, ad yok.
 */
@Injectable()
export class EnrollmentService {
  private readonly log = new Logger('Enrollment');
  private readonly rules: RulesProvider;
  private readonly secret: string | DeviceTokenKeyring;
  private readonly failures = new MemoryWindow();

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(REDIS) private readonly redis: Pick<Redis, 'multi' | 'expire' | 'get' | 'set' | 'ttl'>,
    @Inject(ProtectionService) private readonly protection: Pick<ProtectionService, 'settingsOf' | 'coverage'>,
    @Optional() @Inject(RULES) rules?: RulesProvider,
    @Optional() @Inject('DEVICE_TOKEN_SECRET') secret?: string | DeviceTokenKeyring,
    /** T-085: sınır aşımında aileye F-DEVICE-LIMIT. */
    @Optional() @Inject(OutboxBus) private readonly outbox?: Pick<OutboxBus, 'publish'>,
  ) {
    this.rules = rules ?? staticRules(loadRulePack());
    this.secret = secret ?? deviceTokenKeyring();
    const warn = operatorCallerIdWarning();
    if (warn) this.log.warn(warn);
  }

  // MARK: Davet (T-040 parçası)

  async createInvite(protectedPersonId: string, now = new Date()): Promise<{ code: string; expiresAt: string }> {
    if (!UUID.test(protectedPersonId)) throw fail(NotFoundException, 'F-ERR-PERSON-NOT-FOUND');
    const person = await this.db.execute(sql`SELECT 1 FROM profile.protected_person WHERE id = ${protectedPersonId}`);
    if (!(person as unknown as { rows: unknown[] }).rows.length)
      throw fail(NotFoundException, 'F-ERR-PERSON-NOT-FOUND');
    const expiresAt = new Date(now.getTime() + INVITE_TTL_MS);
    for (let attempt = 0; attempt < 5; attempt++) {
      const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
      const codeHash = hashCode(code);
      // Aynı anda geçerli iki davet aynı kodu taşımasın (kayıt kodu kişiye eşler).
      const clash = await this.db
        .select({ id: invite.id })
        .from(invite)
        .where(and(eq(invite.codeHash, codeHash), isNull(invite.usedAt), gt(invite.expiresAt, now)));
      if (clash.length) continue;
      await this.db.insert(invite).values({ id: uuidv4(), protectedPersonId, codeHash, expiresAt, createdAt: now });
      return { code, expiresAt: expiresAt.toISOString() };
    }
    throw fail(HttpStatus.SERVICE_UNAVAILABLE, 'F-ERR-INVITE-CODE-FAILED');
  }

  // MARK: Kayıt

  async enroll(body: unknown, ip = 'unknown', now = new Date()): Promise<{ created: boolean; body: TokenResponse }> {
    await this.checkRate(ip);
    const req = this.parse(body);
    const codeHash = hashCode(req.inviteCode);

    const result = await this.enrollTx(req, codeHash, now).catch(async (e: unknown) => {
      // T-085 (S1.7): kişi başına cihaz sınırı aşıldı → 409 F-DEVICE-LIMIT + aileye bildirim (kod tüketilmez).
      if (e instanceof DeviceLimitError && this.outbox)
        await notifyDeviceLimit(this.db, this.outbox, e.protectedPersonId, now).catch((err: unknown) =>
          this.log.warn(`F-DEVICE-LIMIT yazılamadı: ${safeError(err)}`),
        );
      throw e;
    });

    if ('error' in result) {
      if (result.error === 'exists') throw fail(ConflictException, 'P-ERR-DEVICE-EXISTS');
      await this.recordFailure(ip, now);
      throw fail(BadRequestException, 'P-ERR-INVITE-INVALID');
    }
    this.log.log(`Cihaz kaydedildi: ${req.kind}${result.created ? '' : ' (yeniden deneme)'}`);
    return {
      created: result.created,
      body: this.issueToken(
        {
          deviceId: req.deviceId,
          protectedPersonId: result.personId,
          kind: req.kind,
          enrolledAtMs: result.enrolledAt?.getTime(),
        },
        now,
      ),
    };
  }

  private enrollTx(req: EnrollRequest & { kind: EnrollableKind }, codeHash: string, now: Date) {
    return this.db.transaction(async (tx) => {
      const [inv] = await tx
        .select()
        .from(invite)
        .where(and(eq(invite.codeHash, codeHash), gt(invite.expiresAt, now)))
        .orderBy(sql`${invite.createdAt} DESC`)
        .limit(1)
        .for('update');
      if (!inv) return { error: 'code' as const };
      const [existing] = await tx
        .select({
          personId: device.protectedPersonId,
          revokedAt: device.revokedAt,
          replacedBy: device.replacedBy,
          enrolledAt: device.enrolledAt,
        })
        .from(device)
        .where(eq(device.id, req.deviceId));

      if (inv.usedAt) {
        // Yeniden deneme: aynı cihaz, aynı kod, kod süresi içinde → yeni token. Başka cihaz → yanlış kod.
        if (inv.usedByDeviceId === req.deviceId && existing && !existing.revokedAt)
          return { created: false, personId: inv.protectedPersonId, enrolledAt: existing.enrolledAt };
        return { error: 'code' as const };
      }
      if (existing && !existing.revokedAt) return { error: 'exists' as const };
      const cls = await classOf(tx, req.kind);
      // cihaz-13 (T-103): aile koduyla gelen yeni cihaz, sınır doluysa aynı kategorideki eskisinin yerine geçer (bozulan
      // telefonunu değiştiren aile kilitlenmez). Ailenin kaldırdığı cihaz bu yolla başkasını düşüremez.
      const removedByFamily = !!existing && !existing.replacedBy;
      let replaced: string[] = [];
      if (removedByFamily) await assertDeviceLimits(tx, inv.protectedPersonId, cls, req.deviceId);
      else replaced = await devicesToReplace(tx, inv.protectedPersonId, cls, req.deviceId);
      // S-C-088: açık P1 / P2 olayda eski cihaz emekli edilmez (yanlış telefona girilen kod, alarm veren telefonun
      // token'ını düşürmesin). Kod tüketilmez: olay kapanınca aynı kodla yeniden denenir.
      if (replaced.length && (await hasOpenUrgentEvent(tx, inv.protectedPersonId)))
        throw fail(ConflictException, 'P-ERR-PAIR-OPEN-EVENT');

      await tx.update(invite).set({ usedAt: now, usedByDeviceId: req.deviceId }).where(eq(invite.id, inv.id));
      const fields = {
        protectedPersonId: inv.protectedPersonId,
        kind: req.kind,
        modelId: cls.modelId,
        category: cls.category,
        tier: cls.tier,
        retiredAt: null,
        model: req.model ?? null,
        osVersion: req.osVersion ?? null,
        appVersion: req.appVersion ?? null,
        enrolledAt: now,
      };
      if (existing) {
        // Kaldırılmış cihaz yeni davetle yeniden eşleşir (aynı kurulum, aynı deviceId). enrolledAt yenilenir:
        // iptalden önce verilmiş token'lar geçersiz kalır (authenticate: kayıt sürümü `er`).
        await tx
          .update(device)
          .set({ ...fields, ...FRESH_PAIRING })
          .where(eq(device.id, req.deviceId));
      } else {
        await tx.insert(device).values({ id: req.deviceId, ...fields });
      }
      // T-103 (cihaz-1): kapsama satırı ilk sinyali beklemez — eşleştirilip hiç açılmayan cihaz da "kapsama yok"
      // hatırlatmasını, aile bildirimini ve operatör olayını başlatır.
      const retired = replaced.length
        ? await this.takeOver(tx, inv.protectedPersonId, req.deviceId, replaced, now)
        : [];
      await this.protection.coverage.syncDevices(
        tx,
        inv.protectedPersonId,
        { add: req.deviceId, remove: retired },
        now,
      );
      return { created: true, personId: inv.protectedPersonId, enrolledAt: now };
    });
  }

  /** Devralma: eski cihaz(lar) ve onlara bağlı BLE cihazlar emekli; denetim ve aileye F-DEVICE-REPLACED (24 sa geri al). */
  private async takeOver(tx: Tx, personId: string, newId: string, ids: string[], now: Date): Promise<string[]> {
    const retired = await retireDevices(tx, [...ids, ...(await bridgedOf(tx, ids))], now, newId);
    await tx.insert(auditLog).values(
      retired.map((id) => ({
        actorKind: 'USER',
        actorId: newId,
        action: 'device.replaced',
        entityType: 'device',
        entityId: id,
        data: { by: newId },
      })),
    );
    // Geri alma yalnız hesap sahibine açık: "Geri al" eylemi ona gider, diğer üyelere eylemsiz metin.
    const notices = [
      { code: 'F-DEVICE-REPLACED', memberRole: 'OWNER' },
      { code: 'F-DEVICE-REPLACED-MEMBER', memberRole: 'MEMBER' },
    ] as const;
    for (const n of this.outbox ? notices : [])
      await notifyFamily(
        this.outbox!,
        tx,
        { ...n, protectedPersonId: personId, dedupeKey: `device-replaced:${ids[0]}:${newId}:${n.code}` },
        now,
      );
    return retired;
  }

  private parse(body: unknown): EnrollRequest & { kind: EnrollableKind } {
    const b = (body ?? {}) as Record<string, unknown>;
    const inviteCode = typeof b.inviteCode === 'string' ? b.inviteCode.trim() : '';
    if (!CODE.test(inviteCode)) throw fail(BadRequestException, 'P-ERR-INVITE-FORMAT');
    if (typeof b.deviceId !== 'string' || !UUID.test(b.deviceId))
      throw fail(BadRequestException, 'A-ERR-FIELD-UUID', { field: 'deviceId' });
    if (!ENROLLABLE_KINDS.includes(b.kind as EnrollableKind))
      throw fail(BadRequestException, 'A-ERR-FIELD-ENUM', { field: 'kind', values: ENROLLABLE_KINDS.join(', ') });
    return {
      inviteCode,
      deviceId: b.deviceId.toLowerCase(),
      kind: b.kind as EnrollableKind,
      model: str(b.model, 100),
      osVersion: str(b.osVersion, 50),
      appVersion: str(b.appVersion, 50),
    };
  }

  private async checkRate(ip: string) {
    // Redis yoksa kayıt kapanmaz ama sınırsız da kalmaz: bu sürecin kendi sayacı geçerli (T-103, S-C-077).
    let own = this.failures.count(ip);
    let total = this.failures.count(FAIL_TOTAL);
    try {
      own = Math.max(own, await this.failCount(ip, ENROLL_MAX_FAILURES));
      total = Math.max(total, await this.failCount(FAIL_TOTAL, ENROLL_MAX_FAILURES_TOTAL));
    } catch (e) {
      this.log.warn(`Kayıt hız sınırı okunamadı: ${safeError(e)}`);
    }
    const blocked =
      own >= ENROLL_MAX_FAILURES || (total >= ENROLL_MAX_FAILURES_TOTAL && (own > 0 || !(await this.slowSlot())));
    if (blocked) throw fail(HttpStatus.TOO_MANY_REQUESTS, 'P-ERR-TOO-MANY-ATTEMPTS');
  }

  /** Hata sayısı; sınıra dayanmış ama süresiz kalmış anahtara süre verilir (kalıcı kilit olmasın). */
  private async failCount(id: string, limit: number): Promise<number> {
    const k = `enroll:fail:${id}`;
    const n = Number((await this.redis.get(k)) ?? 0);
    if (n >= limit && (await this.redis.ttl(k)) === -1) await this.redis.expire(k, ENROLL_FAIL_WINDOW_SEC);
    return n;
  }

  /** Genel sınır doluyken sıradaki tek deneme yeri boş mu (tüm kopyalar ortak; Redis yoksa süreç içi). */
  private async slowSlot(): Promise<boolean> {
    try {
      return (await this.redis.set(SLOW, '1', 'EX', ENROLL_SLOW_EVERY_SEC, 'NX')) === 'OK';
    } catch {
      return this.failures.hit(SLOW, ENROLL_SLOW_EVERY_SEC).count === 1;
    }
  }

  private async recordFailure(ip: string, now: Date) {
    this.failures.hit(ip, ENROLL_FAIL_WINDOW_SEC);
    let total = this.failures.hit(FAIL_TOTAL, ENROLL_FAIL_WINDOW_SEC).count;
    try {
      // Süre ve sayım tek işlemde: arada kopan bağlantı ortak anahtarı süresiz bırakamaz.
      const m = this.redis.multi();
      for (const id of [ip, FAIL_TOTAL])
        m.set(`enroll:fail:${id}`, '0', 'EX', ENROLL_FAIL_WINDOW_SEC, 'NX').incr(`enroll:fail:${id}`);
      const r = await m.exec();
      total = Number(r?.[3]?.[1] ?? total);
    } catch (e) {
      this.log.warn(`Kayıt hız sınırı yazılamadı: ${safeError(e)}`);
    }
    if (total === ENROLL_MAX_FAILURES_TOTAL) await this.alertLimit(now); // pencere başına bir kez
  }

  /** Genel sınır doldu: amire uyarı (IP, kod ve kişi yok). Yazılamazsa kayıt yanıtı değişmez. */
  private async alertLimit(now: Date) {
    this.log.warn('Eşleştirme kodu: genel yanlış deneme sınırı doldu, yeni kayıt yavaşlatıldı');
    const alert: SupervisorAlert & { dedupeKey: string } = {
      code: 'O-ENROLL-LIMIT',
      eventId: 'system:enroll',
      eventType: 'SYSTEM',
      at: now.toISOString(),
      dedupeKey: `enroll-limit:${now.toISOString()}`,
    };
    await this.outbox
      ?.publish(TOPICS.supervisorAlert, {
        eventId: uuidv7(),
        type: TOPICS.supervisorAlert,
        version: 1,
        occurredAt: alert.at,
        countryCode: this.rules.current().country,
        subjectUserId: alert.eventId ?? 'system:enroll',
        payload: alert,
      })
      .catch((e: unknown) => this.log.warn(`O-ENROLL-LIMIT yazılamadı: ${safeError(e)}`));
  }

  /** Cihaz token'ı üretir (kayıt, yenileme ve telefonun saat kaydı — CompanionService). */
  issueToken(p: DevicePrincipal, now: Date): TokenResponse {
    const { token, claims } = signDeviceToken(
      { sub: p.deviceId, pp: p.protectedPersonId, kind: p.kind, er: p.enrolledAtMs },
      this.secret,
      now,
    );
    return {
      deviceId: p.deviceId,
      protectedPersonId: p.protectedPersonId,
      token,
      expiresAt: new Date(claims.exp * 1000).toISOString(),
      refreshAfter: new Date((claims.exp - DEVICE_TOKEN_REFRESH_BEFORE_SEC) * 1000).toISOString(),
    };
  }

  // MARK: Doğrulama, yenileme, iptal

  /**
   * Authorization başlığının değeri ("Bearer …"). Geçersiz/iptal/süresi dolmuş → 401. `graceSec` verilirse süresi en
   * çok o kadar önce dolmuş token da geçer ve sonuç `tokenExpired` taşır; iptal ve yeniden eşleşme yine 401.
   */
  async authenticate(authorization: string, now = new Date(), graceSec = 0): Promise<DevicePrincipal> {
    const m = /^Bearer\s+(\S+)$/i.exec(authorization);
    const claims = m ? verifyDeviceToken(m[1]!, this.secret, now, graceSec) : null;
    if (!claims) throw fail(UnauthorizedException, 'P-ERR-TOKEN-INVALID');
    const [row] = await this.db
      .select({
        personId: device.protectedPersonId,
        kind: device.kind,
        revokedAt: device.revokedAt,
        enrolledAt: device.enrolledAt,
      })
      .from(device)
      .where(eq(device.id, claims.sub));
    if (!row || row.revokedAt || row.personId !== claims.pp) throw fail(UnauthorizedException, 'P-ERR-TOKEN-INVALID');
    // Yeniden eşleşmeden önce verilmiş token (iptal edilmiş eşleşmeden kalma) geçersiz. Kayıt sürümü taşımayan eski
    // token saniyeyle karşılaştırılır. Eşitlik değil "daha eski": yedekten dönen veritabanında enrolled_at token'dan eski
    // kalabilir; o cihazın SOS'u reddedilmez.
    const enrolled = row.enrolledAt?.getTime();
    if (enrolled !== undefined && (claims.er ?? claims.iat * 1000 + 999) < enrolled)
      throw fail(UnauthorizedException, 'P-ERR-TOKEN-INVALID');
    return {
      deviceId: claims.sub,
      protectedPersonId: claims.pp,
      kind: row.kind,
      ...(enrolled === undefined ? {} : { enrolledAtMs: enrolled }),
      ...(claims.exp <= Math.floor(now.getTime() / 1000) ? { tokenExpired: true as const } : {}),
    };
  }

  /**
   * Token'sız (simülatör yolu) sinyal: kayıtla gelmiş veya kaldırılmış cihaz adına kabul edilmez (401). Böylece
   * kaldırılan telefon token'sız yeniden denemeyle sinyal sokamaz. Tohum/simülatör cihazları (enrolled_at boş) geçer.
   */
  async assertTokenless(batch: unknown): Promise<void> {
    if (!Array.isArray(batch)) return;
    if (simulatorKnownPersonsOnly()) await this.assertKnownPersons(batch);
    const ids = [
      ...new Set(
        batch
          .map((s) => (s as { deviceId?: unknown })?.deviceId)
          .filter((d): d is string => typeof d === 'string' && UUID.test(d)),
      ),
    ];
    if (!ids.length) return;
    const rows = await this.db
      .select({ id: device.id })
      .from(device)
      .where(and(inArray(sql`${device.id}::text`, ids), or(isNotNull(device.enrolledAt), isNotNull(device.revokedAt))))
      .limit(1);
    if (rows.length) throw fail(UnauthorizedException, 'P-ERR-TOKEN-REQUIRED');
  }

  /** SIMULATOR_KNOWN_PERSONS_ONLY: token'sız sinyaldeki her kişi kayıtlı olmalı; değilse 422 (kimlik yanıtta yok). */
  private async assertKnownPersons(batch: unknown[]): Promise<void> {
    const ids = [
      ...new Set(batch.map((s) => (s as { protectedPersonId?: unknown })?.protectedPersonId).filter((p) => p != null)),
    ];
    if (!ids.length) return;
    if (ids.some((p) => typeof p !== 'string' || !UUID.test(p)))
      throw fail(UnprocessableEntityException, 'P-ERR-PERSON-UNREGISTERED');
    const rows = await this.db
      .select({ id: protectedPerson.id })
      .from(protectedPerson)
      .where(inArray(protectedPerson.id, ids as string[]));
    if (rows.length !== ids.length) throw fail(UnprocessableEntityException, 'P-ERR-PERSON-UNREGISTERED');
  }

  refresh(p: DevicePrincipal, now = new Date()): TokenResponse {
    return this.issueToken(p, now);
  }

  /**
   * Cihazı kaldır (kayıp / çalıntı / değişim, S1.9 ve S9.4): token anında geçersiz (401), cihaz emekli olarak işaretlenir
   * (geçmiş silinmez, sınırlara sayılmaz). Kişinin kimliğini döner (kapsama hemen yeniden hesaplanır — çağıran).
   */
  async revoke(deviceId: string, now = new Date()): Promise<{ protectedPersonId: string }> {
    if (!UUID.test(deviceId)) throw fail(NotFoundException, 'F-ERR-DEVICE-NOT-FOUND');
    await this.db.transaction((tx) => retireDevices(tx, [deviceId], now, null));
    const [exists] = await this.db
      .select({ id: device.id, personId: device.protectedPersonId })
      .from(device)
      .where(eq(device.id, deviceId));
    if (!exists) throw fail(NotFoundException, 'F-ERR-DEVICE-NOT-FOUND');
    return { protectedPersonId: exists.personId };
  }

  /** Yol parametresi token'ın cihazı olmalı (başka cihazın yapılandırması/push token'ı değiştirilemez). */
  static assertSelf(p: DevicePrincipal, deviceId: string) {
    if (p.deviceId !== deviceId.toLowerCase()) throw fail(ForbiddenException, 'P-ERR-OTHER-DEVICE');
  }

  // MARK: Push token (T-053 kullanır)

  async setPushToken(p: DevicePrincipal, body: unknown, now = new Date()): Promise<void> {
    const b = (body ?? {}) as Record<string, unknown>;
    if (b.provider !== 'APNS' && b.provider !== 'FCM')
      throw fail(BadRequestException, 'A-ERR-FIELD-ENUM', { field: 'provider', values: 'APNS | FCM' });
    const token = str(b.token, 4096);
    if (!token) throw fail(BadRequestException, 'A-ERR-FIELD-REQUIRED', { field: 'token' });
    if (b.provider === 'APNS' && p.kind !== 'IOS_PHONE') throw fail(BadRequestException, 'P-ERR-APNS-IOS-ONLY');
    await this.db
      .update(device)
      .set({
        pushProvider: b.provider,
        pushToken: token,
        pushSandbox: b.sandbox === true,
        pushUpdatedAt: now,
      })
      .where(eq(device.id, p.deviceId));
  }

  // MARK: Yapılandırma

  private async firstContact(protectedPersonId: string): Promise<DeviceConfig['familyContact']> {
    const [c] = await this.db
      .select({ displayName: contact.displayName, phone: contact.phoneE164 })
      .from(contact)
      .where(
        and(eq(contact.protectedPersonId, protectedPersonId), eq(contact.role, 'CONTACT'), eq(contact.active, true)),
      )
      .orderBy(contact.priority)
      .limit(1);
    return c ? { displayName: c.displayName ?? null, phone: c.phone } : null;
  }

  private async personFlags(
    protectedPersonId: string,
  ): Promise<{ familyCanSee: boolean; elderOptedOut: boolean; hearingImpaired: boolean }> {
    const [r] = await this.db
      .select({
        sharing: protectedPerson.locationSharing,
        optout: protectedPerson.elderLocationOptout,
        hearing: protectedPerson.hearingSpeechImpaired,
      })
      .from(protectedPerson)
      .where(eq(protectedPerson.id, protectedPersonId));
    return {
      familyCanSee: !!r && r.sharing && !r.optout,
      elderOptedOut: r?.optout ?? false,
      hearingImpaired: r?.hearing ?? false,
    };
  }

  private async lastTestAt(deviceId: string): Promise<string | null> {
    const [r] = await this.db
      .select({ at: sql<Date | string | null>`max(${signal.time})` })
      .from(signal)
      .where(and(eq(signal.deviceId, deviceId), eq(signal.kind, 'TEST')));
    return r?.at ? new Date(r.at).toISOString() : null;
  }

  async config(p: DevicePrincipal, now = new Date()): Promise<{ etag: string; body: DeviceConfig }> {
    const pack = this.rules.current();
    const fall = ruleFor(pack, 'FALL');
    const inact = ruleFor(pack, 'INACTIVITY');
    const charging = chargingOf(pack);
    const prefix = PHONE_KINDS.includes(p.kind) ? 'P-' : 'W-';
    const settings = await this.protection.settingsOf(p.protectedPersonId);
    const sub = await subscriptionProtection(this.db, p.protectedPersonId, now);
    const person = await this.personFlags(p.protectedPersonId);
    // Açık "hayır" uygulanır; cevap yokken davranış ayrı karardır (ELDER_CONSENT_REQUIRED).
    const health = await latestConsent(this.db, p.protectedPersonId, 'HEALTH', { kind: 'ELDER' });
    const messages: DeviceConfig['messages'] = {};
    const hideDev = process.env.NODE_ENV === 'production';
    for (const [code, m] of Object.entries(catalogs.tr ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
      // Yalnız geliştirme ekranlarının metni (katalogda `dev: true`) üretimde cihaza gitmez.
      if (hideDev && (m as { dev?: boolean }).dev === true) continue;
      if (code.startsWith(prefix)) messages[code] = m.action ? { text: m.text, action: m.action } : { text: m.text };
    }
    const body: DeviceConfig = {
      deviceId: p.deviceId,
      protectedPersonId: p.protectedPersonId,
      kind: p.kind,
      rulesVersion: pack.version,
      sleepWindow: { timezone: settings.timezone, start: settings.start, end: settings.end },
      devicePrompt: {
        fallWindowSec: fall?.devicePrompt?.enabled
          ? (settings.fallPromptSec ?? fall.devicePrompt.windowSec ?? null) // T-061 aile ayarı
          : null,
        inactivityWindowSec: inact?.devicePrompt?.enabled ? (inact.devicePrompt.windowSec ?? null) : null,
      },
      inactivityThresholdMin: inactivityThreshold(pack, settings.inactivityMin) ?? null, // T-070 kişiye özel
      charging: { chargeDonePct: charging.chargeDonePct, chargeDoneMin: charging.chargeDoneMin },
      lastTestAt: await this.lastTestAt(p.deviceId),
      messages,
      operator: operatorInfo(),
      familyContact: PHONE_KINDS.includes(p.kind) ? await this.firstContact(p.protectedPersonId) : null,
      subscription: { ...sub, messageCode: subscriptionMessage(sub.status, prefix) },
      emergency: {
        serviceNumber: normalizePhone(process.env.CPAAS_INBOUND_NUMBER),
        backupNumber: normalizePhone(process.env.CPAAS_BACKUP_NUMBER),
        publicNumber: numbersOf(pack).emergency,
        afterSec: ladderOf(pack).deviceFallbackCallSec,
      },
      heartbeat: heartbeatOf(pack),
      collect: {
        location: sub.protectionActive,
        health: sub.protectionActive && health?.accepted !== false,
        passive: sub.protectionActive,
      },
      locationSharing: { familyCanSee: person.familyCanSee, elderOptedOut: person.elderOptedOut },
      flags: { hearingImpaired: person.hearingImpaired },
    };
    const etag = `"${createHash('sha256').update(JSON.stringify(body)).digest('base64url').slice(0, 22)}"`;
    return { etag, body };
  }
}

/** Abonelik durumunun cihaz metni (katalog): ödeme bekliyor yalnız telefonda; askı/iptal ikisinde. */
function subscriptionMessage(status: DeviceConfig['subscription']['status'], prefix: string): string | null {
  if (status === 'SUSPENDED' || status === 'CANCELED') return `${prefix}SUB-OFF`;
  if (status === 'PAYMENT_PENDING' && prefix === 'P-') return 'P-SUB-PAY';
  return null;
}

/** If-None-Match başlığı ETag'i içeriyor mu (virgüllü liste, W/ öneki ve * desteklenir). */
export function etagMatches(ifNoneMatch: string | undefined, etag: string): boolean {
  if (!ifNoneMatch) return false;
  return ifNoneMatch
    .split(',')
    .map((s) => s.trim().replace(/^W\//, ''))
    .some((t) => t === '*' || t === etag);
}
