import {
  BadGatewayException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  type OnModuleDestroy,
  type OnModuleInit,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { type ChainStep, TOPICS } from '@yanimda/contracts';
import { t } from '@yanimda/messages';
import { and, asc, desc, eq, inArray, isNull, lt, or, type SQL, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';

import { fail } from '../../common/catalog-error';
import { OutboxBus } from '../../common/outbox';
import { safeError } from '../../common/safe-error';
import { DB, type Db, type Tx } from '../../db/client';
import { auditLog, call, contact, device, event, protectedPerson } from '../../db/schema';
import { replaceAll } from '../profile/contact-items';
import {
  type ChainContact,
  chainContacts,
  contactForStep,
  type ContactInput,
  type ContactRole,
  personNumber,
} from '../profile/contacts';
import { conferenceTwiml, type CpaasProvider, EMPTY_TWIML, sayTwiml, type WebhookUrls } from './cpaas';
import type { RecordingStore } from './recording-store';
import { clientIdentity, twilioVoiceToken, voiceConfigFromEnv } from './voice-token';

export const CPAAS = Symbol('CPAAS');
export const RECORDINGS = Symbol('RECORDINGS');
export const TELEPHONY_ENV = Symbol('TELEPHONY_ENV');

export type CallStatus =
  'queued' | 'ringing' | 'in-progress' | 'completed' | 'busy' | 'no-answer' | 'failed' | 'canceled';
export type SuggestedResult = 'REACHED' | 'NO_ANSWER' | 'BUSY' | 'WRONG_NUMBER';
export type WebhookKind = 'status' | 'dial' | 'agent' | 'recording' | 'announce' | 'party';
export const WEBHOOK_KINDS: WebhookKind[] = ['status', 'dial', 'agent', 'recording', 'announce', 'party'];

/** Konsola giden arama özeti: numara yok. */
export interface CallView {
  id: string;
  stepN: number;
  status: CallStatus;
  answered: boolean;
  suggestedResult: SuggestedResult | null;
  durationSec: number | null;
  recorded: boolean;
  /** T-051: görüşme konferansta, aranan beklemede, eklenen yakın sayısı. */
  conference: boolean;
  held: boolean;
  parties: number;
  error: string | null;
  createdAt: string;
}

/** T-051 yazılım telefonu token'ı (konsol Device kaydı). Sahte sağlayıcıda sahte token. */
export interface VoiceToken {
  provider: 'twilio' | 'fake';
  identity: string;
  token: string;
  ttlSec: number;
  expiresAt: string;
}

export type { ContactInput, ContactRole };

const RANK: Record<CallStatus, number> = {
  queued: 0,
  ringing: 1,
  'in-progress': 2,
  completed: 3,
  busy: 3,
  'no-answer': 3,
  failed: 3,
  canceled: 3,
};
const ACTIVE: CallStatus[] = ['queued', 'ringing', 'in-progress'];
/**
 * T-105: "Ara"yı engelleyen görüşme en çok bu kadar eski olabilir (sn). Bitiş bildirimi kaybolmuş satır, asılı arama
 * eşiği (CALL_MAX_DURATION_SEC, 2 saat) boyunca operatörü acil olayda aramasız bırakmasın.
 */
export const BUSY_MAX_SEC = 15 * 60;
/** Sağlayıcı "bu arama sürmüyor" diyor (Twilio: bitmiş arama 400, bilinmeyen 404): kapatma amacına ulaşmıştır. */
const callIsGone = (e: unknown) => /\bHTTP (400|404)\b/.test((e as Error | undefined)?.message ?? '');

const int = (v: string | undefined, d: number) =>
  v !== undefined && v !== '' && Number.isFinite(+v) && +v > 0 ? +v : d;

/**
 * Asılı arama eşikleri (denetim bulgusu): satır `queued` yazılıp süreç arama öncesi öldüyse ya da sağlayıcının durum
 * webhook'ları hiç gelmediyse satır sonsuza dek "aktif" kalıyordu — "Ara" yeniden aramıyor, operatör gelen SOS
 * aramalarında meşgul sayılıyordu. `queued`/`ringing` son durum değişiminden `CALL_SETUP_STALE_SEC` (120) sonra,
 * `in-progress` başlangıçtan `CALL_MAX_DURATION_SEC` (7200) sonra bitmiş sayılır (tarama `failed`/`stale` yazar).
 */
export interface CallStaleness {
  setupSec: number;
  maxSec: number;
}
export function callStalenessFromEnv(env: NodeJS.ProcessEnv = process.env): CallStaleness {
  return { setupSec: int(env.CALL_SETUP_STALE_SEC, 120), maxSec: int(env.CALL_MAX_DURATION_SEC, 7200) };
}
export function isStaleCall(
  r: { status: string; createdAt: Date; updatedAt: Date },
  now: Date,
  s: CallStaleness,
): boolean {
  if (r.status === 'queued' || r.status === 'ringing') return now.getTime() - r.updatedAt.getTime() > s.setupSec * 1000;
  if (r.status === 'in-progress') return now.getTime() - r.createdAt.getTime() > s.maxSec * 1000;
  return false;
}
/** Ham SQL (takma ad `c` = telephony.call): aktif ve asılı olmayan arama. Gelen arama "meşgul" denetimi kullanır. */
export function liveCallSql(now: Date, s: CallStaleness): SQL {
  const setup = new Date(now.getTime() - s.setupSec * 1000).toISOString();
  const max = new Date(now.getTime() - s.maxSec * 1000).toISOString();
  return sql`((c.status IN ('queued', 'ringing') AND c.updated_at >= ${setup}::timestamptz)
    OR (c.status = 'in-progress' AND c.created_at >= ${max}::timestamptz))`;
}
type StepRef = Pick<ChainStep, 'target' | 'contactIndex'>;
interface PickOptions {
  now: Date;
  timeZone: string;
  ignoreHours?: boolean;
  voice?: 'WATCH' | 'ELDER_PHONE';
}

/** Twilio CallStatus / DialCallStatus → bizim durumumuz. */
export function mapStatus(s: string | undefined): CallStatus | null {
  switch (s) {
    case 'queued':
    case 'initiated':
      return 'queued';
    case 'ringing':
      return 'ringing';
    case 'in-progress':
    case 'answered':
      return 'in-progress';
    case 'completed':
    case 'busy':
    case 'no-answer':
    case 'failed':
    case 'canceled':
      return s;
    default:
      return null;
  }
}

/**
 * Numaranın kendisinin geçersiz olduğunu söyleyen sağlayıcı kodları. Twilio: 21211 / 21217 geçersiz numara, 13223
 * numara biçimi hatalı. SIP: 404 numara yok, 410 numara kaldırılmış, 484 eksik numara, 604 hiçbir yerde yok. Nedeni
 * birden çok olabilen kodlar (21214 "ulaşılamıyor", 13224 "desteklenmiyor ya da geçersiz", SIP 480) listede yoktur.
 */
const BAD_NUMBER_CODES = new Set(['21211', '21217', '13223', 'sip:404', 'sip:410', 'sip:484', 'sip:604']);

/** Webhook'taki hata kodu: `21211` ya da `sip:404`. Yalnız kod alınır; serbest metin (numara taşıyabilir) alınmaz. */
export function providerErrorOf(p: Record<string, string>): string | null {
  const code = /^\d{4,6}$/.exec(p.ErrorCode ?? '')?.[0];
  const sip = /^[4-6]\d\d$/.exec(p.DialSipResponseCode ?? p.SipResponseCode ?? '')?.[0];
  if (code && BAD_NUMBER_CODES.has(code)) return code;
  if (sip && BAD_NUMBER_CODES.has(`sip:${sip}`)) return `sip:${sip}`;
  return code ?? (sip ? `sip:${sip}` : null);
}

/**
 * E-05 (4): arama sonucu adım sonucunu önerir; operatör onaylar. T-113 (S-B-044): `failed` kapalı telefon, kapsama
 * dışı ya da ağ hatası da olabilir, "cevap yok" önerilir; "yanlış numara" yalnız kod numaranın geçersiz olduğunu
 * söylüyorsa.
 */
export function suggestionFor(
  status: CallStatus,
  answered: boolean,
  error: string | null = null,
): SuggestedResult | null {
  switch (status) {
    case 'completed':
      return answered ? 'REACHED' : 'NO_ANSWER';
    case 'busy':
      return 'BUSY';
    case 'no-answer':
      return 'NO_ANSWER';
    case 'failed':
      return error && BAD_NUMBER_CODES.has(error) ? 'WRONG_NUMBER' : 'NO_ANSWER';
    default:
      return null;
  }
}

/**
 * T-050 (E-05) giden arama ve kayıt. "Ara" (zincir adımı) → olay kilidi altında `telephony.call` satırı → commit
 * sonrası sağlayıcı araması (transaction boyunca dış istek yok). Webhook'lar (imzalı) durumu ilerletir (geri gitmez),
 * son durumda adım sonucu önerilir. Kayıt hazır olunca indirilir → S3'e (nesne kilidi) → sağlayıcıdan silinir.
 * Numara yalnız arama anında okunur; log'a, audit'e ve call satırına yazılmaz.
 */
@Injectable()
export class TelephonyService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('Telephony');
  private timer?: NodeJS.Timeout;

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(OutboxBus) private readonly outbox: OutboxBus,
    @Optional() @Inject(CPAAS) readonly provider: CpaasProvider | null = null,
    @Optional() @Inject(RECORDINGS) private readonly store: RecordingStore | null = null,
    @Optional() @Inject(TELEPHONY_ENV) private readonly env: NodeJS.ProcessEnv = process.env,
  ) {}

  get enabled() {
    return !!this.provider;
  }

  get staleness(): CallStaleness {
    return callStalenessFromEnv(this.env);
  }

  onModuleInit() {
    const every = Number(this.env.CALL_SWEEP_MS ?? 60_000);
    if (!this.provider || !(every > 0)) return;
    this.timer = setInterval(
      () => void this.sweepStale().catch((e) => this.log.warn(`Asılı arama taraması: ${safeError(e)}`)),
      every,
    );
    this.timer.unref();
  }
  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  /**
   * Asılı aramaları (bkz. CallStaleness) `failed` + error `stale` olarak kapatır; öneri yok (operatör sonucu kendisi
   * girer), audit `telephony.call.stale`, konsola `event.updated`. Geç gelen webhook son durumu geri almaz.
   */
  async sweepStale(now = new Date()): Promise<number> {
    const s = this.staleness;
    const setup = new Date(now.getTime() - s.setupSec * 1000);
    const max = new Date(now.getTime() - s.maxSec * 1000);
    const rows = await this.db
      .select({ id: call.id })
      .from(call)
      .where(
        or(
          and(inArray(call.status, ['queued', 'ringing']), lt(call.updatedAt, setup)),
          and(eq(call.status, 'in-progress'), lt(call.createdAt, max)),
        ),
      );
    let n = 0;
    for (const { id } of rows) {
      let marked = false;
      await this.update(
        id,
        (r) => {
          if (!isStaleCall(r, now, s)) return r;
          marked = true;
          return { ...r, status: 'failed', suggestedResult: null, error: 'stale' };
        },
        (r) => ({ action: 'telephony.call.stale', data: { callId: r.id, from: r.status } }),
      );
      if (marked) n++;
    }
    if (n) this.log.warn(`${n} asılı arama kapatıldı (webhook gelmedi veya arama başlatılamadı)`);
    return n;
  }

  /** Webhook kök adresi (sağlayıcının erişebildiği, imzada kullanılan). */
  webhookBase(): string {
    return (this.env.CPAAS_WEBHOOK_BASE || `http://127.0.0.1:${this.env.PORT ?? 3000}`).replace(/\/+$/, '');
  }

  urls(callId: string): WebhookUrls {
    const u = (k: WebhookKind) => `${this.webhookBase()}/v1/webhooks/cpaas/${k}?call=${callId}`;
    return {
      status: u('status'),
      dial: u('dial'),
      agent: u('agent'),
      recording: u('recording'),
      announce: u('announce'),
      party: u('party'),
    };
  }

  // ---- yazılım telefonu (T-051) ----

  /**
   * Yazılım telefonu: CPAAS_SOFTPHONE=off değilse ve sağlayıcı destekliyorsa (sahte sağlayıcı ya da Twilio + API
   * anahtarı) açık. Kapalıysa operatör ucu masa hattıdır.
   */
  get softphone(): boolean {
    if (!this.provider || this.env.CPAAS_SOFTPHONE === 'off') return false;
    return this.provider.name === 'fake' || !!voiceConfigFromEnv(this.env);
  }

  /** Operatörün ucu: yazılım telefonu açıksa `client:<operatör>`, değilse masa hattı (CPAAS_AGENT_NUMBER). */
  agentFor(operatorId: string): string | null {
    if (this.softphone) return `client:${clientIdentity(operatorId)}`;
    return this.env.CPAAS_AGENT_NUMBER || null;
  }

  /** `GET /v1/telephony/token`: kısa ömürlü Voice token'ı (kimlik `client:<sub>`). Kapalıysa 503. */
  voiceToken(operatorId: string, now: Date = new Date()): VoiceToken {
    if (!this.softphone) throw fail(ServiceUnavailableException, 'O-ERR-SOFTPHONE-OFF');
    const identity = clientIdentity(operatorId);
    if (this.provider!.name === 'fake') {
      const ttlSec = 3600;
      return {
        provider: 'fake',
        identity,
        token: `fake.${identity}`,
        ttlSec,
        expiresAt: new Date(now.getTime() + ttlSec * 1000).toISOString(),
      };
    }
    const cfg = voiceConfigFromEnv(this.env)!;
    return {
      provider: 'twilio',
      identity,
      token: twilioVoiceToken(cfg, identity, now),
      ttlSec: cfg.ttlSec,
      expiresAt: new Date(Math.floor(now.getTime() / 1000) * 1000 + cfg.ttlSec * 1000).toISOString(),
    };
  }

  private room = (callId: string) => `yanimda-${callId}`;

  /** Yalnız aramayı başlatan operatör; yoksa 404, başkası 403. */
  private async own(callId: string, operatorId: string) {
    if (!this.provider) throw fail(ServiceUnavailableException, 'O-ERR-TELEPHONY-OFF');
    const [r] = await this.db.select().from(call).where(eq(call.id, callId));
    if (!r) throw fail(NotFoundException, 'O-ERR-CALL-NOT-FOUND');
    if (r.operatorId !== operatorId) throw fail(ForbiddenException, 'O-ERR-CALL-OTHER-OPERATOR');
    return r;
  }

  private talking(r: typeof call.$inferSelect) {
    if (r.status !== 'in-progress' || !r.providerLegId || !r.providerCallId)
      throw fail(ConflictException, 'O-ERR-CALL-ENDED');
  }

  /** Köprüyü konferansa çevir (bir kez). Önce işaretlenir: taşıma sonrası gelen dial webhook'u odaya katılır. */
  private async ensureConference(r: typeof call.$inferSelect) {
    if (r.conference) return;
    await this.db.update(call).set({ conference: true, updatedAt: new Date() }).where(eq(call.id, r.id));
    try {
      await this.provider!.conference({
        kind: 'move',
        room: this.room(r.id),
        legCallId: r.providerLegId!,
        urls: this.urls(r.id),
      });
    } catch (e) {
      await this.db.update(call).set({ conference: false }).where(eq(call.id, r.id));
      this.log.warn(`Konferansa taşınamadı (call=${r.id}): ${safeError(e)}`);
      throw fail(BadGatewayException, 'O-ERR-CONFERENCE-FAILED');
    }
    await this.audit(r, 'telephony.conference.started', {});
  }

  /** Konsol "Aile ekle": rehberdeki CONTACT (sıra `contactIndex`) konferansa aranır. */
  async addFamily(callId: string, operatorId: string, contactIndex = 1): Promise<CallView> {
    const r = await this.own(callId, operatorId);
    this.talking(r);
    const [ev] = await this.db.select({ personId: event.protectedPersonId }).from(event).where(eq(event.id, r.eventId));
    const [c] = ev
      ? await this.db
          .select()
          .from(contact)
          .where(
            and(
              eq(contact.protectedPersonId, ev.personId),
              eq(contact.role, 'CONTACT'),
              eq(contact.priority, contactIndex),
              eq(contact.active, true),
            ),
          )
      : [];
    if (!c) throw fail(ConflictException, 'O-ERR-CONTACT-NOT-SET');
    await this.ensureConference(r);
    try {
      await this.provider!.conference({
        kind: 'add',
        room: this.room(r.id),
        to: c.phoneE164,
        announce: t('V-CALL-RECORDED'),
        urls: this.urls(r.id),
      });
    } catch (e) {
      this.log.warn(`Yakın konferansa aranamadı (call=${r.id}): ${safeError(e)}`);
      throw fail(BadGatewayException, 'O-ERR-CONTACT-CALL-FAILED');
    }
    await this.db
      .update(call)
      .set({ parties: r.parties + 1, updatedAt: new Date() })
      .where(eq(call.id, r.id));
    await this.audit(r, 'telephony.conference.added', { role: 'CONTACT', priority: contactIndex }, operatorId);
    return this.view(r.id);
  }

  /** Konsol "Beklet" / "Devam": aranan bacak konferansta bekletilir (Twilio Participant Hold). */
  async hold(callId: string, operatorId: string, on: boolean): Promise<CallView> {
    const r = await this.own(callId, operatorId);
    this.talking(r);
    if (r.held === on) return this.view(r.id);
    await this.ensureConference(r);
    try {
      await this.provider!.conference({ kind: 'hold', room: this.room(r.id), legCallId: r.providerLegId!, hold: on });
    } catch (e) {
      this.log.warn(`Bekletme başarısız (call=${r.id}): ${safeError(e)}`);
      throw fail(BadGatewayException, 'O-ERR-HOLD-FAILED');
    }
    await this.db.update(call).set({ held: on, updatedAt: new Date() }).where(eq(call.id, r.id));
    await this.audit(r, 'telephony.call.hold', { on }, operatorId);
    return this.view(r.id);
  }

  /**
   * Konsol "Kapat": operatör bacağı kapatılır (konferansta oda da kapanır). Bitmiş aramada etkisiz. T-105: satır
   * sağlayıcının bildirimi beklenmeden bitirilir (bildirim kaybolursa operatör meşgul kalıyordu).
   */
  async hangup(callId: string, operatorId: string): Promise<CallView> {
    const r = await this.own(callId, operatorId);
    if (!ACTIVE.includes(r.status as CallStatus) || !r.providerCallId) return this.view(r.id);
    try {
      await this.provider!.hangup(r.providerCallId);
    } catch (e) {
      this.log.warn(`Arama kapatılamadı (call=${r.id}): ${safeError(e)}`);
      if (!callIsGone(e)) throw fail(BadGatewayException, 'O-ERR-HANGUP-FAILED');
    }
    await this.audit(r, 'telephony.call.hangup', {}, operatorId);
    await this.update(r.id, (x) => {
      if (RANK[x.status as CallStatus] === 3) return x; // bildirim daha önce geldi
      const status: CallStatus = x.answered ? 'completed' : 'canceled';
      return { ...x, status, suggestedResult: suggestionFor(status, x.answered) };
    });
    return this.view(r.id);
  }

  private async view(callId: string): Promise<CallView> {
    const [r] = await this.db.select().from(call).where(eq(call.id, callId));
    return toView(r!);
  }

  private async audit(r: typeof call.$inferSelect, action: string, data: Record<string, unknown>, operatorId?: string) {
    await this.db.insert(auditLog).values({
      actorKind: operatorId ? 'OPERATOR' : 'SYSTEM',
      ...(operatorId ? { actorId: operatorId } : {}),
      action,
      entityType: 'event',
      entityId: r.eventId,
      data: { callId: r.id, ...data },
    });
  }

  // ---- rehber (asgari; tam profil T-040) ----

  /** Yönetici betikleri ve testler için (aile/yönetici HTTP ucu T-040 ProfileController). */
  setContacts(personId: string, input: unknown): Promise<{ count: number }> {
    return replaceAll(this.db, personId, input, { kind: 'ADMIN' });
  }

  /** Adımda aranacak rehber kaydı (seçim: profile/contacts.ts contactForStep). */
  private async contactFor(q: Db | Tx, personId: string, step: StepRef, o: PickOptions): Promise<ChainContact | null> {
    const rows = await chainContacts(q, personId);
    if (!rows.length) return null;
    const pick = (s: StepRef) =>
      contactForStep(rows, s, { now: o.now, timeZone: o.timeZone, ignoreHours: o.ignoreHours });
    if (step.target !== 'VOICE_DEVICE') return pick(step);
    // T-087 en iyi cihaza yeniden: merdivenin seçtiği sesli hedef; yoksa saat, o da yoksa telefon.
    for (const target of o.voice ? [o.voice] : (['WATCH', 'ELDER_PHONE'] as const)) {
      const c = pick({ target });
      if (c) return c;
    }
    return null;
  }

  private async timeZoneOf(q: Db | Tx, personId: string): Promise<string> {
    const [p] = /^[0-9a-f-]{36}$/i.test(personId)
      ? await q.select({ tz: protectedPerson.timezone }).from(protectedPerson).where(eq(protectedPerson.id, personId))
      : [];
    return p?.tz ?? 'Europe/Istanbul';
  }

  /**
   * T-105 adımın numarası (operatöre gösterim; denetim çağıranda). Cihazın kendi numarası önce, sonra rehber. 112
   * adımında kişinin kendi numarası. CPaaS kapalıyken de çalışır. Log'a yazılmaz.
   */
  async numberFor(
    q: Db | Tx,
    p: {
      personId: string;
      step: StepRef;
      now: Date;
      ignoreHours?: boolean;
      deviceId?: string;
      voice?: 'WATCH' | 'ELDER_PHONE';
    },
  ): Promise<string | null> {
    if (p.step.target === 'EMERGENCY') return personNumber(q, p.personId);
    const own = p.deviceId ? await this.deviceNumberOf(q, p.deviceId) : null;
    if (own) return own;
    const c = await this.contactFor(q, p.personId, p.step, { ...p, timeZone: await this.timeZoneOf(q, p.personId) });
    return c?.phoneE164 ?? null;
  }

  /** T-087 (S5.2): cihaza özel sesli arama numarası (etkin cihaz); yoksa null. Log'a yazılmaz. */
  private async deviceNumberOf(q: Pick<Db, 'select'>, deviceId: string): Promise<string | null> {
    if (!/^[0-9a-f-]{36}$/i.test(deviceId)) return null;
    const [d] = await q
      .select({ n: device.voiceNumber })
      .from(device)
      .where(and(eq(device.id, deviceId), isNull(device.revokedAt)));
    return d?.n ?? null;
  }

  /**
   * T-105: operatörün süren başka araması (bu adımınki değil). Bitiş bildirimi gecikebilir ya da hiç gelmeyebilir; bu
   * yüzden yalnız gerçekten sürüyor olabilecek arama sayılır: olayı hâlâ bu operatörde ve açık, adımına (aramadan
   * sonra) hiçbir sonuç yazılmamış, en çok BUSY_MAX_SEC eski. Kaybolan bildirim acil zinciri bekletmesin.
   */
  private async busyWithOther(tx: Tx, operatorId: string, eventId: string, stepN: number): Promise<boolean> {
    const { setupSec, maxSec } = this.staleness;
    const live = liveCallSql(new Date(), { setupSec, maxSec: Math.min(maxSec, BUSY_MAX_SEC) });
    const r = (await tx.execute(sql`
      SELECT 1 FROM telephony.call c JOIN event.event e ON e.id = c.event_id
      WHERE c.operator_id = ${operatorId} AND ${live}
        AND NOT (c.event_id = ${eventId}::uuid AND c.step_n = ${stepN})
        AND e.operator_id = ${operatorId} AND e.state NOT IN ('CLOSED', 'CANCELLED_BY_USER')
        AND NOT EXISTS (
          SELECT 1 FROM chain.chain_run r JOIN chain.chain_step s ON s.run_id = r.id
          WHERE r.event_id = c.event_id AND s.n = c.step_n
            AND (s.result IS NOT NULL OR s.reopened_at > c.created_at))
      LIMIT 1`)) as unknown as { rows: unknown[] };
    return r.rows.length > 0;
  }

  // ---- arama ----

  /**
   * Olay kilidi altında (çağıranın transaction'ı): adım aranabiliyorsa `queued` satırı yazar ve kimliği döner.
   * Aynı adımda süren arama varsa onu döner (çift "Ara" yeni arama açmaz). Aranamıyorsa null (yalnız arama zamanı).
   */
  async prepare(
    tx: Tx,
    p: {
      eventId: string;
      personId: string;
      step: ChainStep;
      operatorId: string;
      voice?: 'WATCH' | 'ELDER_PHONE';
      /** T-087 (S5.2): aranacak cihaz; kendi numarası (device.voice_number) varsa ondan aranır. */
      deviceId?: string;
      /** T-105: P1'de ve 112 sonrasında anahtar sahibinin ulaşılabilir saatine bakılmaz. */
      ignoreHours?: boolean;
    },
  ): Promise<{ callId: string; fresh: boolean } | null> {
    if (!this.provider) return null;
    const own = p.deviceId ? await this.deviceNumberOf(tx, p.deviceId) : null;
    const c = own
      ? null
      : await this.contactFor(tx, p.personId, p.step, {
          now: new Date(),
          timeZone: await this.timeZoneOf(tx, p.personId),
          voice: p.voice,
          ignoreHours: p.ignoreHours,
        });
    if (!c && !own) return null;
    if (await this.busyWithOther(tx, p.operatorId, p.eventId, p.step.n))
      throw fail(ConflictException, 'O-ERR-CALL-IN-PROGRESS');
    const [last] = await tx
      .select()
      .from(call)
      .where(and(eq(call.eventId, p.eventId), eq(call.stepN, p.step.n)))
      .orderBy(desc(call.createdAt))
      .limit(1);
    if (last && ACTIVE.includes(last.status as CallStatus)) {
      // Adım aramadan sonra geri açıldıysa (T-105) eski arama o denemeye aittir.
      const old = !!p.step.reopenedAt && last.createdAt < new Date(p.step.reopenedAt);
      if (!old && !isStaleCall(last, new Date(), this.staleness)) return { callId: last.id, fresh: false };
      // Asılı satır (arama öncesi çökme / webhook gelmedi): kapatılır, yeniden aranır.
      await tx
        .update(call)
        .set({ status: 'failed', suggestedResult: null, held: false, error: 'stale', updatedAt: new Date() })
        .where(eq(call.id, last.id));
      await tx.insert(auditLog).values({
        actorKind: 'SYSTEM',
        action: 'telephony.call.stale',
        entityType: 'event',
        entityId: p.eventId,
        data: { callId: last.id, from: last.status },
      });
    }
    const id = uuidv7();
    await tx.insert(call).values({
      id,
      eventId: p.eventId,
      stepN: p.step.n,
      operatorId: p.operatorId,
      contactId: c?.id ?? null,
      deviceId: own ? p.deviceId : null,
      provider: this.provider.name,
    });
    await tx.insert(auditLog).values({
      actorKind: 'OPERATOR',
      actorId: p.operatorId,
      action: 'telephony.call.started',
      entityType: 'event',
      entityId: p.eventId,
      data: { callId: id, step: p.step.n, role: c?.role ?? 'DEVICE' },
    });
    return { callId: id, fresh: true };
  }

  /** Commit'ten sonra: sağlayıcıyı ara. Hata olursa arama `failed` olur (olay akışı etkilenmez). */
  async dial(callId: string, timeoutSec: number): Promise<void> {
    if (!this.provider) return;
    const [row] = await this.db.select().from(call).where(eq(call.id, callId));
    if (!row || row.providerCallId) return;
    try {
      const agent = this.agentFor(row.operatorId);
      if (!agent) throw new Error('Operatör hattı tanımlı değil (CPAAS_AGENT_NUMBER)');
      const to = row.deviceId
        ? await this.deviceNumberOf(this.db, row.deviceId)
        : row.contactId
          ? ((
              await this.db
                .select()
                .from(contact)
                .where(and(eq(contact.id, row.contactId), eq(contact.active, true)))
            )[0]?.phoneE164 ?? null)
          : null;
      if (!to) throw new Error('Numara bulunamadı');
      const { providerCallId } = await this.provider.call({
        callId,
        to,
        agent,
        timeoutSec,
        urls: this.urls(callId),
      });
      await this.db.update(call).set({ providerCallId, updatedAt: new Date() }).where(eq(call.id, callId));
    } catch (e) {
      const msg = (e as Error).message;
      this.log.warn(`Arama başlatılamadı (call=${callId}): ${safeError(e)}`);
      await this.update(callId, (r) => ({ ...r, status: 'failed', error: msg.slice(0, 200) }));
    }
  }

  async callsFor(eventId: string, q: Db | Tx = this.db): Promise<CallView[]> {
    const rows = await q.select().from(call).where(eq(call.eventId, eventId)).orderBy(asc(call.createdAt));
    return rows.map(toView);
  }

  // ---- webhook ----

  /** İmza denetimi denetleyicide. Dönen metin TwiML (anons / boş yanıt). */
  async webhook(kind: WebhookKind, callId: string, p: Record<string, string>): Promise<string> {
    if (kind === 'announce') return sayTwiml(t('V-CALL-RECORDED'));
    const [row] = await this.db
      .select({ id: call.id, eventId: call.eventId, conference: call.conference })
      .from(call)
      .where(eq(call.id, callId));
    if (!row) return EMPTY_TWIML; // bilinmeyen arama: sağlayıcı yeniden denemesin
    if (kind === 'recording') {
      if (p.RecordingStatus === 'completed' && p.RecordingSid) await this.storeRecording(callId, p.RecordingSid);
      return EMPTY_TWIML;
    }
    if (kind === 'agent') {
      const s = mapStatus(p.CallStatus);
      // Operatör ucu açılmadıysa aranan hiç aranmaz.
      if (s && s !== 'completed' && RANK[s] === 3)
        await this.update(callId, (r) => (r.status === 'queued' ? { ...r, status: 'failed', error: 'agent' } : r));
      return EMPTY_TWIML;
    }
    if (kind === 'party') {
      // Konferansa eklenen yakın: yalnız iz (numara yok); görüşmenin durumu aranan bacaktan.
      const s = mapStatus(p.CallStatus);
      if (s)
        await this.db.insert(auditLog).values({
          actorKind: 'SYSTEM',
          action: 'telephony.party.status',
          entityType: 'event',
          entityId: row.eventId,
          data: { callId, status: s },
        });
      return EMPTY_TWIML;
    }
    // Konferansa taşındıysa operatörün <Dial>'ı biter: operatör odaya katılır (çıkınca oda kapanır, kayıt başından).
    if (kind === 'dial' && row.conference)
      return conferenceTwiml(this.room(callId), { endOnExit: true, recordingUrl: this.urls(callId).recording });
    const status = mapStatus(kind === 'dial' ? p.DialCallStatus : p.CallStatus);
    if (!status) return EMPTY_TWIML;
    const leg = kind === 'status' ? p.CallSid : undefined;
    const dur = Number(kind === 'dial' ? p.DialCallDuration : p.CallDuration);
    const code = status === 'failed' ? providerErrorOf(p) : null;
    await this.update(callId, (r) => {
      // Aynı başarısızlık iki webhook'la gelir (bacak ve `<Dial action>`); kod ikincisinde olabilir. Kendi hatası
      // (agent, stale, numara yok) yazılmış satıra dokunulmaz.
      if (r.status === 'failed' && code && !r.error)
        return { ...r, error: code, suggestedResult: suggestionFor('failed', r.answered, code) };
      const seconds = Number.isFinite(dur) && dur >= 0 ? dur : r.durationSec;
      // "Kapat" satırı bildirimden önce bitirir: geç gelen bitiş yalnız eksik süreyi tamamlar.
      if (r.status === 'completed' && status === 'completed' && r.durationSec === null && seconds !== null)
        return { ...r, durationSec: seconds };
      if (RANK[status] < RANK[r.status as CallStatus] || RANK[r.status as CallStatus] === 3) return r; // geri gitmez
      if (leg && !r.providerLegId) r = { ...r, providerLegId: leg };
      const answered = r.answered || status === 'in-progress' || (kind === 'dial' && status === 'completed');
      return {
        ...r,
        status,
        answered,
        suggestedResult: suggestionFor(status, answered, code),
        durationSec: seconds,
        ...(code ? { error: code } : {}),
      };
    });
    return EMPTY_TWIML;
  }

  private async update(
    callId: string,
    fn: (r: typeof call.$inferSelect) => typeof call.$inferSelect,
    extraAudit?: (r: typeof call.$inferSelect) => { action: string; data: Record<string, unknown> },
  ): Promise<void> {
    await this.db.transaction(async (tx) => {
      const [r] = await tx.select().from(call).where(eq(call.id, callId)).for('update');
      if (!r) return;
      const n = fn(r);
      if (n === r) return;
      await tx
        .update(call)
        .set({
          status: n.status,
          answered: n.answered,
          suggestedResult: n.suggestedResult,
          durationSec: n.durationSec,
          providerLegId: n.providerLegId,
          held: ACTIVE.includes(n.status as CallStatus) ? n.held : false,
          error: n.error,
          updatedAt: new Date(),
        })
        .where(eq(call.id, callId));
      if (n.status !== r.status)
        await tx.insert(auditLog).values({
          actorKind: 'SYSTEM',
          action: 'telephony.call.status',
          entityType: 'event',
          entityId: r.eventId,
          data: { callId, status: n.status, suggested: n.suggestedResult },
        });
      if (extraAudit) {
        const a = extraAudit(r);
        await tx
          .insert(auditLog)
          .values({ actorKind: 'SYSTEM', action: a.action, entityType: 'event', entityId: r.eventId, data: a.data });
      }
      await this.outbox.publish(
        TOPICS.eventUpdated,
        {
          eventId: uuidv7(),
          type: TOPICS.eventUpdated,
          version: 1,
          occurredAt: new Date().toISOString(),
          countryCode: this.env.COUNTRY_CODE ?? 'TR',
          subjectUserId: r.eventId,
          payload: { eventId: r.eventId, call: { id: callId, status: n.status } },
        },
        tx,
      );
    });
  }

  /**
   * Kayıt: indir → depo (nesne kilidi) → sağlayıcıdan sil. Depo yoksa sağlayıcıda bırakılır (kayıp olmasın).
   * Konferansa geçilen görüşmede iki kayıt olur: köprü (`<arama>.mp3`, call satırında) ve oda (`<arama>-<kayıt>.mp3`).
   */
  private async storeRecording(callId: string, recordingId: string) {
    const [r] = await this.db.select().from(call).where(eq(call.id, callId));
    if (!r || !this.provider || r.recordingProviderId === recordingId) return;
    const first = !r.recordingRef;
    if (!this.store) {
      this.log.warn(`Kayıt deposu yok (S3_*): kayıt sağlayıcıda bırakıldı (call=${callId})`);
      if (first) await this.db.update(call).set({ recordingProviderId: recordingId }).where(eq(call.id, callId));
      return;
    }
    const country = (this.env.COUNTRY_CODE ?? 'TR').toLowerCase();
    const key = `recordings/${country}/${r.eventId}/${callId}${first ? '' : `-${recordingId}`}.mp3`;
    if (!first && (await this.store.exists(key))) return; // tekrar teslim
    const body = await this.provider.fetchRecording(recordingId);
    await this.store.put(key, body, 'audio/mpeg');
    if (first)
      await this.db
        .update(call)
        .set({ recordingRef: key, recordingProviderId: recordingId, updatedAt: new Date() })
        .where(eq(call.id, callId));
    await this.db.insert(auditLog).values({
      actorKind: 'SYSTEM',
      action: 'telephony.recording.stored',
      entityType: 'event',
      entityId: r.eventId,
      data: { callId, key, bytes: body.length },
    });
    await this.provider.deleteRecording(recordingId).catch((e) => {
      this.log.warn(`Sağlayıcıdan kayıt silinemedi (call=${callId}): ${safeError(e)}`);
    });
  }
}

function toView(r: typeof call.$inferSelect): CallView {
  return {
    id: r.id,
    stepN: r.stepN,
    status: r.status as CallStatus,
    answered: r.answered,
    suggestedResult: (r.suggestedResult as SuggestedResult) ?? null,
    durationSec: r.durationSec,
    recorded: !!r.recordingRef,
    conference: r.conference,
    held: r.held,
    parties: r.parties,
    error: r.error,
    createdAt: r.createdAt.toISOString(),
  };
}
