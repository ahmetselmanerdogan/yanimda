import {
  ConflictException,
  Inject,
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
  Optional,
} from '@nestjs/common';
import { TOPICS } from '@yanimda/contracts';
import { t } from '@yanimda/messages';
import { and, eq, lte, type SQL, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';

import { fail } from '../../common/catalog-error';
import type { FieldCipher } from '../../common/field-cipher';
import { OutboxBus } from '../../common/outbox';
import { safeError } from '../../common/safe-error';
import { raiseSupervisorAlert } from '../../common/supervisor-alert';
import { DB, type Db, type Tx } from '../../db/client';
import { auditLog, type InboundAttempt, inboundCall, operator } from '../../db/schema';
import { ChainService } from '../chain/chain.service';
import { EventService } from '../event/event.service';
import { loadRulePack, numbersOf, RULES, type RulesProvider, staticRules } from '../event/rules.loader';
import { notRespondingOperator, ONLINE_WINDOW_SEC, openUrgentCount, respondingOperator } from '../metrics/operators';
import type { OperatorStatus } from '../metrics/supervisor.service';
import { type CpaasProvider, EMPTY_TWIML, xml } from './cpaas';
import { formatTrNational, normalizePhone, trNumberKind } from './numbers';
import type { RecordingStore } from './recording-store';
import { CPAAS, liveCallSql, RECORDINGS, TELEPHONY_ENV, TelephonyService } from './telephony.service';
import { clientIdentity } from './voice-token';

export type InboundKind = 'call' | 'status' | 'dial' | 'agent' | 'wait' | 'leave' | 'recording';
export const INBOUND_KINDS: InboundKind[] = ['call', 'status', 'dial', 'agent', 'wait', 'leave', 'recording'];
/** Numara düzeyindeki geri çağrılar (Twilio numarasının Voice URL'i ve durum geri çağrısı): CallSid ile bulunur. */
export const BY_CALL_SID: InboundKind[] = ['call', 'status'];

export type InboundStatus = 'routing' | 'ringing' | 'queued' | 'connected' | 'completed' | 'abandoned';
const ENDED: InboundStatus[] = ['completed', 'abandoned'];
/** Arayanın rehberdeki yeri: kişinin kendisi / saati, yakını, komşusu, anahtarı olan yakını. */
export type CallerRole = 'ELDER' | 'CONTACT' | 'NEIGHBOR' | 'KEY_HOLDER';
interface CallerMatch {
  personId: string | null;
  eventId: string | null;
  role: CallerRole | null;
  /** Numara birden çok korunan kişide kayıtlı: arayanın kim olduğu bilinmez, operatör seçer. */
  candidates: string[] | null;
}
/** Mola nedeni (yalnız denetim kaydında). */
export const BREAK_REASONS = ['MEAL', 'TRAINING', 'TECH'] as const;
export type BreakReason = (typeof BREAK_REASONS)[number];
/** Bağlanamayan arayanın şifreli numarasının ömrü. */
const CALLER_TTL_MS = 24 * 3600_000;
/** Bu süreden uzun bekleyen arayana 112 önerilir, amir uyarılır. */
const LONG_WAIT_SEC = 60;
export const INBOUND_CIPHER = Symbol('INBOUND_CIPHER');
/** caller_enc alanının AAD'si (field-reencrypt.ts ile aynı). */
export const ctxCaller = (id: string) => `inbound-caller:${id}`;
/** Numara silinirken süre yalnız adaylar için kalır (aday listesi de en geç o anda silinir). */
export const keepForCandidates = sql`CASE WHEN ${inboundCall.candidateIds} IS NOT NULL THEN ${inboundCall.callerExpiresAt} END`;
/** Masa hattı modunda (yazılım telefonu kapalı) çalan uç. */
export const DESK = 'desk';

export interface TelephonyConfig {
  softphone: boolean;
  inbound: boolean;
  /** Masa sabit hattı (ulusal gösterim); 112 geri arama numarası olarak okunur. */
  deskLine: string | null;
  emergencyNumber: string;
}

export interface MyStatus {
  subject: string;
  status: OperatorStatus;
  statusAt: string | null;
  /** İki teklifi kaçırdı: durumu Müsait ama müsait sayılmıyor (son müsait operatör, mola ve O-NO-OPERATOR kararı). */
  notResponding: boolean;
}

const HANGUP = '<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>';
const say = (text: string) => `<Say language="tr-TR" voice="Polly.Filiz">${xml(text)}</Say>`;
const response = (body: string) => `<?xml version="1.0" encoding="UTF-8"?><Response>${body}</Response>`;
const int = (v: string | undefined, d: number) => (v !== undefined && v !== '' && Number.isFinite(+v) ? +v : d);
/** Eşzamanlı gelen aramalar aynı operatörü seçmesin: seçim bu kilit altında (transaction sonuna kadar). */
export const ROUTING_LOCK = 0x59_4e_42; // "YNB"

type Row = typeof inboundCall.$inferSelect;

/** Ham SQL (takma ad `b` = telephony.inbound_call): süren geri arama. Webhook gelmezse süreyle düşer. */
export function liveCallbackSql(now: Date, s: { setupSec: number; maxSec: number }): SQL {
  const ago = (sec: number) => new Date(now.getTime() - sec * 1000).toISOString();
  return sql`(b.callback IS NOT NULL AND b.callback->>'endedAt' IS NULL
    AND (b.callback->>'at')::timestamptz >=
        CASE WHEN b.callback->>'answeredAt' IS NULL THEN ${ago(s.setupSec)}::timestamptz ELSE ${ago(s.maxSec)}::timestamptz END)`;
}

/**
 * T-051 kalan (E-05) gelen SOS aramaları. CPaaS numarasına (Twilio numarası ya da SIP trunk → Twilio BYOC) gelen
 * arama `POST /v1/webhooks/cpaas-inbound/call`'a düşer. Arayan rehberdeki saat/telefon numarasıyla eşleşir ve kişinin
 * açık olayı varsa o olayı yürüten operatör (bağlıysa; molada olsa bile) çalar. Yoksa bağlı (WS 90 sn) ve AVAILABLE
 * operatörler sırayla, açık olayı olmayan ve en uzun boşta kalan önce (`INBOUND_RING_SEC`, varsayılan 20 sn). Kimse
 * yoksa arama kuyruğa alınır (`<Enqueue>`); bekleme döngüsü (`wait`) her turda V-INBOUND-WAIT okur ve müsait operatör
 * çıkınca kuyruktan bırakır (`<Leave/>` → `leave` → yeniden yönlendirme). Cevapsız operatör `INBOUND_RETRY_SEC`
 * (30 sn) sonra yeniden denenir.
 *
 * T-102: kişinin kendisi arıyorsa ve olayı yürüten yoksa arama OLAY AÇAR (SOS, P1, doğrudan kuyruk): hat düşse de
 * olay kalır. Yakını, komşusu ya da anahtar sahibi arıyorsa arama kişinin açık olayına bağlanır, yoksa olay açılmaz.
 * Numara birden çok korunan kişide kayıtlıysa (aynı ev hattını paylaşan eşler) olay kendiliğinden açılmaz: yanlış
 * kişinin ailesine haber ve yanlış sağlık kartı gitmesin; operatör adaylardan seçer (`persons/search` + `events/manual`).
 * Açan operatör olayı üstlenir. Olay açma hatası aramayı durdurmaz; bekleme turlarında yeniden denenir. Aramanın
 * başından beri 60 sn geçtiyse (çaldırma dahil) arayana 112 önerilir ve amir uyarılır. Arayan numara log'a ve denetime yazılmaz; olaya bağlanamayan
 * aramada geri arama için şifreli, en çok 24 saat tutulur (`caller_enc`) ve görüşme bağlanınca silinir.
 */
@Injectable()
export class InboundService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('Inbound');
  private readonly rules: RulesProvider;
  private timer?: NodeJS.Timeout;

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(OutboxBus) private readonly outbox: OutboxBus,
    @Inject(TelephonyService) private readonly tel: TelephonyService,
    @Optional() @Inject(CPAAS) readonly provider: CpaasProvider | null = null,
    @Optional() @Inject(RECORDINGS) private readonly store: RecordingStore | null = null,
    @Optional() @Inject(TELEPHONY_ENV) private readonly env: NodeJS.ProcessEnv = process.env,
    @Optional() @Inject(RULES) rules?: RulesProvider,
    @Optional() @Inject(EventService) private readonly events: EventService | null = null,
    @Optional() @Inject(ChainService) private readonly chain: ChainService | null = null,
    @Optional() @Inject(INBOUND_CIPHER) private readonly cipher: FieldCipher | null = null,
  ) {
    this.rules = rules ?? staticRules(loadRulePack());
  }

  onModuleInit() {
    const every = int(this.env.INBOUND_SWEEP_MS, 60_000);
    if (every <= 0) return;
    this.timer = setInterval(
      () => void this.sweepCallers().catch((e) => this.log.warn(`Numara temizliği: ${safeError(e)}`)),
      every,
    );
    this.timer.unref();
  }
  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  /** Süresi dolan şifreli numaraları ve aday listelerini siler. */
  async sweepCallers(now = new Date()): Promise<number> {
    const r = await this.db
      .update(inboundCall)
      .set({ callerEnc: null, callerExpiresAt: null, candidateIds: null })
      .where(lte(inboundCall.callerExpiresAt, now))
      .returning({ id: inboundCall.id });
    return r.length;
  }

  private get ringSec() {
    return int(this.env.INBOUND_RING_SEC, 20);
  }
  private get retrySec() {
    return int(this.env.INBOUND_RETRY_SEC, 30);
  }
  private get pauseSec() {
    return int(this.env.INBOUND_WAIT_PAUSE_SEC, 8);
  }
  private get queueName() {
    return `yanimda-inbound-${(this.env.COUNTRY_CODE ?? 'TR').toLowerCase()}`;
  }

  urls(id: string) {
    const u = (k: InboundKind) => `${this.tel.webhookBase()}/v1/webhooks/cpaas-inbound/${k}?call=${id}`;
    return { dial: u('dial'), agent: u('agent'), wait: u('wait'), leave: u('leave'), recording: u('recording') };
  }

  /** `GET /v1/telephony/config`: konsolun 112 adımı ve telefon barı için (sır yok). */
  config(): TelephonyConfig {
    const desk = this.env.CPAAS_AGENT_NUMBER;
    return {
      softphone: this.tel.softphone,
      inbound: !!this.provider,
      deskLine: desk ? formatTrNational(desk) : null,
      emergencyNumber: numbersOf(this.rules.current()).emergency,
    };
  }

  /** `GET /v1/operators/me`: kayıt yoksa varsayılan AVAILABLE. */
  async operatorStatus(subject: string, now = new Date()): Promise<MyStatus> {
    const [r] = (
      (await this.db.execute(sql`
        SELECT o.status, o.status_at, ${notRespondingOperator(now)} AS not_responding
        FROM identity.operator o WHERE o.subject = ${subject}`)) as unknown as {
        rows: { status: OperatorStatus; status_at: Date | string; not_responding: boolean }[];
      }
    ).rows;
    return {
      subject,
      status: r?.status ?? 'AVAILABLE',
      statusAt: r ? new Date(r.status_at).toISOString() : null,
      notResponding: r?.not_responding ?? false,
    };
  }

  /**
   * Operatör molaya çıkar (T-102). Yerine müsait, bağlı ve tekliflere yanıt veren operatör kalmıyorsa çıkamaz: gelen
   * aramalar ve alarmlar karşılıksız kalır. Elinde yürüyen acil olay olan da çıkamaz (amirin ucuyla aynı kural ve kod).
   * Amir zorla değiştirebilir (kendi ucu); amirin kendi durumu ve zaten müsait olmayan operatör serbesttir.
   *
   * Karar, ilgili operatör satırları sabit sırada kilitlendikten sonra verilir (AssignmentService.breakIfCovered ile
   * aynı kilit): aynı anda molaya basan ya da teklifi kaçıran iki operatörden biri kalır. Kendi satırının kilidi, o anda
   * yazılan teklifi de bekletir (reserve). Yönlendirme kilidi, seçilmiş ama henüz çalmayan aramayı korur.
   */
  async takeBreak(subject: string, reason: BreakReason | undefined, now = new Date()) {
    return this.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(${ROUTING_LOCK})`);
      await tx.insert(operator).values({ subject }).onConflictDoNothing();
      const locked = (await tx.execute(sql`
        SELECT o.subject, o.kind, o.status, coalesce(${respondingOperator(now)}, false) AS responding
        FROM identity.operator o WHERE o.subject = ${subject} OR (${respondingOperator(now)})
        ORDER BY o.subject FOR UPDATE`)) as unknown as {
        rows: { subject: string; kind: string; status: string; responding: boolean }[];
      };
      const me = locked.rows.find((o) => o.subject === subject);
      const held = (await tx.execute(sql`SELECT ${openUrgentCount(subject)} AS n`)) as unknown as {
        rows: { n: number }[];
      };
      if (Number(held.rows[0]?.n ?? 0) > 0) throw fail(ConflictException, 'O-ERR-OPEN-URGENT');
      if (
        me?.kind === 'OPERATOR' &&
        me.status === 'AVAILABLE' &&
        !locked.rows.some((o) => o.subject !== subject && o.responding)
      )
        throw fail(ConflictException, 'O-ERR-LAST-OPERATOR');
      const [row] = await tx
        .update(operator)
        .set({ status: 'BREAK', statusAt: now, statusBy: subject, statusReason: null })
        .where(eq(operator.subject, subject))
        .returning();
      await tx.insert(auditLog).values({
        actorKind: 'OPERATOR',
        actorId: subject,
        action: 'operator.status',
        entityType: 'operator',
        entityId: subject,
        data: { status: 'BREAK', ...(reason ? { reason } : {}) },
      });
      return { subject, status: 'BREAK' as const, statusAt: row!.statusAt.toISOString(), statusBy: subject };
    });
  }

  // ---- webhook ----

  /** İmza denetimi denetleyicide. `call`/`status` CallSid ile, diğerleri `?call=<kimlik>` ile. Dönen metin TwiML. */
  async webhook(
    kind: InboundKind,
    id: string | undefined,
    p: Record<string, string>,
    now = new Date(),
  ): Promise<string> {
    if (kind === 'call') return this.onCall(p, now);
    if (kind === 'status') return this.onStatus(p, now);
    const r = id ? await this.row(id) : undefined;
    if (!r) return EMPTY_TWIML; // bilinmeyen arama: sağlayıcı yeniden denemesin
    switch (kind) {
      case 'dial':
        return this.onDial(r, p, now);
      case 'agent':
        return this.onAgent(r, p, now);
      case 'wait':
        if (ENDED.includes(r.status as InboundStatus)) return HANGUP;
        if (await this.pick(this.db, await this.ensureEvent(r), now)) return response('<Leave/>');
        return this.onWait(r, now);
      case 'leave':
        if (p.QueueResult === 'hangup') {
          await this.end(r, 'abandoned', now);
          return HANGUP;
        }
        if (ENDED.includes(r.status as InboundStatus)) return HANGUP;
        if (p.QueueResult === 'bridged') return EMPTY_TWIML;
        return response(await this.routeAfterWait(r, now));
      case 'recording':
        if (p.RecordingStatus === 'completed' && p.RecordingSid) await this.storeRecording(r, p.RecordingSid);
        return EMPTY_TWIML;
      default:
        return EMPTY_TWIML;
    }
  }

  private async row(id: string, q: Db | Tx = this.db): Promise<Row | undefined> {
    const [r] = await q.select().from(inboundCall).where(eq(inboundCall.id, id));
    return r;
  }

  /** Yeni gelen arama: kayıt anonsu + yönlendirme. Sağlayıcı aynı CallSid'i yeniden gönderirse aynı satır. */
  private async onCall(p: Record<string, string>, now: Date): Promise<string> {
    if (!p.CallSid || !this.provider) return HANGUP;
    const provider = this.provider.name;
    const found = await this.bySid(p.CallSid);
    if (found) return response(await this.resume(found));
    const from = normalizePhone(p.From);
    const m = await this.match(from);
    const id = uuidv7();
    const callerEnc = m.eventId ? null : this.sealCaller(id, from, m);
    const [ins] = await this.db
      .insert(inboundCall)
      .values({
        id,
        provider,
        providerCallId: p.CallSid,
        protectedPersonId: m.personId,
        eventId: m.eventId,
        callerRole: m.role,
        callerEnc,
        candidateIds: m.candidates,
        callerExpiresAt: callerEnc || m.candidates ? new Date(now.getTime() + CALLER_TTL_MS) : null,
        createdAt: now,
      })
      .onConflictDoNothing()
      .returning();
    if (!ins) {
      const again = await this.bySid(p.CallSid);
      return again ? response(await this.resume(again)) : HANGUP;
    }
    const r = await this.ensureEvent(ins);
    await this.audit(r, 'telephony.inbound.received', {
      matched: !!m.personId,
      event: !!r.eventId,
      callerRole: m.role,
      ...(m.candidates ? { candidates: m.candidates.length } : {}),
      raised: !!r.eventId && r.eventId !== m.eventId,
    });
    return response(say(t('V-CALL-RECORDED')) + (await this.route(id, now)));
  }

  private async bySid(sid: string): Promise<Row | undefined> {
    const [r] = await this.db
      .select()
      .from(inboundCall)
      .where(and(eq(inboundCall.provider, this.provider!.name), eq(inboundCall.providerCallId, sid)));
    return r;
  }

  /** Tekrar teslimde mevcut durumun TwiML'i (yeni deneme açmadan). */
  private async resume(r: Row): Promise<string> {
    if (r.status === 'ringing' && r.operatorId) return this.dialTwiml(r, r.operatorId);
    if (r.status === 'queued') return this.enqueueTwiml(r.id);
    if (r.status === 'routing') {
      await this.ensureEvent(r); // ilk teslimde yarıda kalmış olabilir
      return this.route(r.id, new Date());
    }
    return '<Hangup/>';
  }

  /**
   * T-102: kişinin kendisi arıyorsa ve olayını yürüten bir operatör yoksa SOS olayı açar (kuyruktaki / sorudaki olayı
   * SOS'a yükseltir) ve aramayı bağlar. Kaynak kimliği aramadır: tekrar çağrı yeni olay açmaz. Hata aramayı durdurmaz.
   */
  private async ensureEvent(r: Row, force = false): Promise<Row> {
    if (!this.events || r.callerRole !== 'ELDER' || !r.protectedPersonId) return r;
    try {
      if (r.eventId && !force && (await this.handled(r))) return r;
      const { eventId } = await this.events.raiseInbound(r.protectedPersonId, `inbound:${r.id}`, 'gelen arama');
      if (eventId === r.eventId && !r.callerEnc) return r;
      const [u] = await this.db
        .update(inboundCall)
        .set({ eventId, callerEnc: null, callerExpiresAt: null })
        .where(eq(inboundCall.id, r.id))
        .returning();
      return u ?? r;
    } catch (e) {
      this.log.error(`Gelen arama için olay açılamadı (inbound=${r.id}), sonraki turda yeniden: ${safeError(e)}`);
      return r;
    }
  }

  /** Bağlı olay bir operatörde yürüyor ya da bu arama olayı zaten açtı / yükseltti. */
  private async handled(r: Row): Promise<boolean> {
    const res = (await this.db.execute(sql`
      SELECT 1 FROM event.event WHERE id = ${r.eventId}
        AND (state IN ('OPERATOR_ASSIGNED', 'CONTACT_CHAIN', 'CONFIRMED_EMERGENCY', 'DISPATCH')
             OR source_signal_ids @> ARRAY[${`inbound:${r.id}`}]::text[])`)) as unknown as { rows: unknown[] };
    return res.rows.length > 0;
  }

  /**
   * Geri arama için arayan numara (şifreli). Yurt dışı numara yalnız rehberdeyse: tanınmayan yabancı numarayı geri
   * aramak ücretli hat dolandırıcılığına (wangiri) kapı açar. Şifrelenemezse arama yine sürer.
   */
  private sealCaller(id: string, e164: string | null, m: CallerMatch): string | null {
    if (!this.cipher || !e164 || !(m.personId || m.candidates || trNumberKind(e164))) return null;
    try {
      return this.cipher.encrypt(e164, ctxCaller(id));
    } catch (e) {
      this.log.error(`Arayan numara şifrelenemedi (inbound=${id}): ${safeError(e)}`);
      return null;
    }
  }

  /** Bekleme turu. Uzun beklemede arayan 112'ye yönlendirilir (sistem aramaz). */
  private async onWait(r: Row, now: Date): Promise<string> {
    const pause = `<Pause length="${this.pauseSec}"/>`;
    if (!this.longWait(r, now)) return response(say(t('V-INBOUND-WAIT')) + pause);
    await this.warnLongWait(r, now);
    return response(say(t('V-INBOUND-112')) + pause);
  }

  /** Bekleme aramanın başından ölçülür: operatörlerin çaldığı süre de arayanın beklemesidir. */
  private longWait(r: Row, now: Date): boolean {
    return now.getTime() - r.createdAt.getTime() >= LONG_WAIT_SEC * 1000;
  }

  /**
   * Cevapsız çaldırmadan ya da kuyruktan sonra yönlendirme. Bekleme uzadıysa ve arayan 112 önerisini henüz duymadıysa
   * yeni operatör çalmadan önce okunur (bir kez: her çaldırmayı geciktirmesin). Kuyruğa giriyorsa ilk bekleme turu okur.
   */
  private async routeAfterWait(r: Row, now: Date): Promise<string> {
    const told = !this.longWait(r, now) || !(await this.warnLongWait(r, now));
    const twiml = await this.route(r.id, now);
    return told || !twiml.startsWith('<Dial') ? twiml : say(t('V-INBOUND-112')) + twiml;
  }

  /** Amir uyarısı, arama başına bir kez. İlk kezse (ya da yazılamadıysa) true. */
  private async warnLongWait(r: Row, now: Date): Promise<boolean> {
    return this.alert(r, 'O-INBOUND-WAITING', 'inbound-waiting', now);
  }

  private async alert(r: Row, code: string, key: string, now: Date): Promise<boolean> {
    try {
      const first = await this.db.transaction((tx) =>
        raiseSupervisorAlert(
          tx,
          this.outbox,
          {
            code,
            eventId: r.eventId ?? `inbound:${r.id}`,
            eventType: 'SOS',
            at: now.toISOString(),
            dedupeKey: `${key}:${r.id}`,
          },
          this.env.COUNTRY_CODE ?? 'TR',
        ),
      );
      if (first) this.outbox.notifyCommitted();
      return first;
    } catch (e) {
      this.log.error(`Amir uyarısı yazılamadı (${code}, inbound=${r.id}): ${safeError(e)}`);
      return true;
    }
  }

  /**
   * Arayan → rehber ve etkin cihazın sesli numarası → kişi, rolü, açık olayı. Aynı numara birden çok kişide olabilir
   * (eşinin yakını olan ama kendisi de korunan kişi). Sıra: kendi açık olayı; yakını olduğu kişinin açık P1/P2 olayı;
   * kendisi; yakını olduğu kişinin diğer olayı. Yani sıradan bir olay (pil, geri arama) kişinin kendi yardım
   * çağrısını yutmaz.
   *
   * Numara birden çok kişinin KENDİ numarasıysa arayan bilinmez: kişi ve rol boş kalır, adaylar yazılır. Yalnız biri
   * (ya da yakını olduğu biri) açık P1/P2 olaydaysa arama ona bağlanır; olay açılmaz, yükseltilmez.
   */
  private async match(e164: string | null): Promise<CallerMatch> {
    if (!e164) return { personId: null, eventId: null, role: null, candidates: null };
    const res = (await this.db.execute(sql`
      SELECT c.person, e.id AS event, c.role, coalesce(e.priority <= 2 AND NOT e.is_test, false) AS urgent
      FROM (
        SELECT protected_person_id AS person,
               CASE WHEN role IN ('WATCH', 'ELDER') THEN 'ELDER' WHEN has_key THEN 'KEY_HOLDER' ELSE role END AS role
        FROM profile.contact WHERE phone_e164 = ${e164} AND active
          AND role IN ('WATCH', 'ELDER', 'CONTACT', 'NEIGHBOR')
        UNION ALL
        SELECT protected_person_id::text, 'ELDER' FROM device.device
        WHERE voice_number = ${e164} AND revoked_at IS NULL AND protected_person_id IS NOT NULL
      ) c
      LEFT JOIN event.event e ON e.protected_person_id = c.person AND e.state NOT IN ('CLOSED', 'CANCELLED_BY_USER')
      ORDER BY CASE WHEN c.role = 'ELDER' AND e.id IS NOT NULL THEN 0
                    WHEN c.role <> 'ELDER' AND e.priority <= 2 AND NOT e.is_test THEN 1
                    WHEN c.role = 'ELDER' THEN 2
                    WHEN e.id IS NOT NULL THEN 3 ELSE 4 END,
               e.priority, e.created_at DESC, (c.role = 'KEY_HOLDER') DESC, c.person`)) as unknown as {
      rows: { person: string; event: string | null; role: CallerRole; urgent: boolean }[];
    };
    const elders = [...new Set(res.rows.filter((x) => x.role === 'ELDER').map((x) => x.person))];
    if (elders.length <= 1) {
      const r = res.rows[0];
      return { personId: r?.person ?? null, eventId: r?.event ?? null, role: r?.role ?? null, candidates: null };
    }
    const urgent = res.rows.filter((x) => x.urgent);
    const own = [...new Set(urgent.filter((x) => elders.includes(x.person)).map((x) => x.person))];
    const r =
      own.length === 1
        ? urgent.find((x) => x.person === own[0])
        : own.length === 0
          ? urgent.find((x) => !elders.includes(x.person))
          : undefined;
    return {
      personId: r?.person ?? null,
      eventId: r?.event ?? null,
      role: r && !elders.includes(r.person) ? r.role : null,
      candidates: elders,
    };
  }

  /**
   * Sıradaki operatörü seç ve çaldır; kimse yoksa kuyruğa al. Seçim tek kilit altında (eşzamanlı iki arama aynı
   * operatöre düşmez: çalan/bağlı operatör meşgul sayılır). Dönen TwiML parçası (`<Response>` içi).
   */
  private async route(id: string, now: Date): Promise<string> {
    const out = await this.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(${ROUTING_LOCK})`);
      const [r] = await tx.select().from(inboundCall).where(eq(inboundCall.id, id)).for('update');
      if (!r || ENDED.includes(r.status as InboundStatus)) return null;
      // T-113 (S-B-114): aynı webhook'un tekrarı bu kilidi beklerken ilk teslim operatörü çaldırmış olabilir. O deneme
      // sürüyorsa aynı operatör döner; ikinci bir operatör çaldırılmaz, satırdaki deneme ezilmez.
      if (r.status === 'ringing' && r.operatorId && r.attempts.at(-1)?.result === 'ringing')
        return { ...r, operatorId: r.operatorId };
      const target = await this.pick(tx, r, now);
      if (target) {
        const attempts: InboundAttempt[] = [...r.attempts, { op: target, at: now.toISOString(), result: 'ringing' }];
        await tx
          .update(inboundCall)
          .set({ status: 'ringing', operatorId: target, attempts, updatedAt: now })
          .where(eq(inboundCall.id, id));
        await this.audit(r, 'telephony.inbound.ringing', { operatorId: target, attempt: attempts.length }, tx);
        return { ...r, status: 'ringing', operatorId: target };
      }
      await tx
        .update(inboundCall)
        .set({ status: 'queued', operatorId: null, queuedAt: r.queuedAt ?? now, updatedAt: now })
        .where(eq(inboundCall.id, id));
      if (r.status !== 'queued') await this.audit(r, 'telephony.inbound.queued', {}, tx);
      return { ...r, status: 'queued', operatorId: null };
    });
    if (!out) return '<Hangup/>';
    return out.status === 'ringing' ? this.dialTwiml(out, out.operatorId!) : this.enqueueTwiml(id);
  }

  /**
   * Aday: (1) olayı yürüten operatör — bağlı, çevrim dışı değil, meşgul değil; (2) bağlı ve AVAILABLE operatörler
   * (amir değil), açık olayı olmayanlar önce, sonra en uzun boşta kalan (durum değişimi, son gelen arama bitişi, son
   * giden arama — hangisi yeniyse). Son `INBOUND_RETRY_SEC` içinde denenen ve aramada olan atlanır.
   */
  private async pick(q: Db | Tx, r: Row, now: Date): Promise<string | null> {
    const recent = new Set(
      r.attempts.filter((a) => now.getTime() - Date.parse(a.at) < this.retrySec * 1000).map((a) => a.op),
    );
    const busy = (op: string | SQL) => sql`(
      EXISTS (SELECT 1 FROM telephony.inbound_call i
              WHERE i.operator_id = ${op} AND i.status IN ('ringing', 'connected') AND i.id <> ${r.id})
      OR EXISTS (SELECT 1 FROM telephony.call c
                 WHERE c.operator_id = ${op} AND ${liveCallSql(now, this.tel.staleness)})
      OR EXISTS (SELECT 1 FROM telephony.inbound_call b
                 WHERE b.callback->>'by' = ${op} AND ${liveCallbackSql(now, this.tel.staleness)}))`;
    const rows = async <T>(s: SQL) => ((await q.execute(s)) as unknown as { rows: T[] }).rows;

    if (!this.tel.softphone) {
      if (!this.env.CPAAS_AGENT_NUMBER || recent.has(DESK)) return null;
      const [b] = await rows<{ busy: boolean }>(sql`SELECT ${busy(DESK)} AS busy`);
      return b?.busy ? null : DESK;
    }
    const online = new Date(now.getTime() - ONLINE_WINDOW_SEC * 1000).toISOString();
    if (r.eventId) {
      const [owner] = await rows<{ subject: string }>(sql`
        SELECT o.subject FROM event.event e JOIN identity.operator o ON o.subject = e.operator_id
        WHERE e.id = ${r.eventId} AND e.state NOT IN ('CLOSED', 'CANCELLED_BY_USER')
          AND o.status <> 'OFFLINE' AND o.last_seen_at > ${online}::timestamptz AND NOT ${busy(sql`o.subject`)}`);
      if (owner && !recent.has(owner.subject)) return owner.subject;
    }
    const skip = recent.size
      ? sql`AND o.subject NOT IN (${sql.join(
          [...recent].map((s) => sql`${s}`),
          sql`, `,
        )})`
      : sql``;
    const [next] = await rows<{ subject: string }>(sql`
      SELECT o.subject FROM identity.operator o
      WHERE o.kind = 'OPERATOR' AND o.status = 'AVAILABLE' AND o.last_seen_at > ${online}::timestamptz
        ${skip} AND NOT ${busy(sql`o.subject`)}
      ORDER BY
        EXISTS (SELECT 1 FROM event.event e WHERE e.operator_id = o.subject
                AND e.state IN ('OPERATOR_ASSIGNED', 'CONTACT_CHAIN', 'CONFIRMED_OK', 'CONFIRMED_EMERGENCY', 'DISPATCH')),
        greatest(
          o.status_at,
          coalesce((SELECT max(i.ended_at) FROM telephony.inbound_call i WHERE i.operator_id = o.subject), 'epoch'),
          coalesce((SELECT max(c.updated_at) FROM telephony.call c WHERE c.operator_id = o.subject), 'epoch')
        ),
        o.subject
      LIMIT 1`);
    return next?.subject ?? null;
  }

  private dialTwiml(r: Pick<Row, 'id' | 'eventId' | 'callerRole' | 'candidateIds'>, target: string): string {
    const u = this.urls(r.id);
    const dial =
      `<Dial timeout="${this.ringSec}" action="${xml(u.dial)}" record="record-from-answer-dual"` +
      ` recordingStatusCallback="${xml(u.recording)}" recordingStatusCallbackEvent="completed">`;
    const cb = `statusCallback="${xml(u.agent)}" statusCallbackEvent="answered completed"`;
    if (target === DESK) {
      const byoc = this.env.TWILIO_BYOC_TRUNK_SID ? ` byoc="${xml(this.env.TWILIO_BYOC_TRUNK_SID)}"` : '';
      return `${dial}<Number${byoc} ${cb}>${xml(this.env.CPAAS_AGENT_NUMBER ?? '')}</Number></Dial>`;
    }
    const params =
      `<Parameter name="inboundId" value="${r.id}"/>` +
      (r.eventId ? `<Parameter name="eventId" value="${r.eventId}"/>` : '') +
      (r.callerRole ? `<Parameter name="callerRole" value="${r.callerRole}"/>` : '') +
      (r.candidateIds ? `<Parameter name="candidates" value="${r.candidateIds.length}"/>` : '');
    return `${dial}<Client ${cb}><Identity>${xml(clientIdentity(target))}</Identity>${params}</Client></Dial>`;
  }

  private enqueueTwiml(id: string): string {
    const u = this.urls(id);
    return (
      `<Enqueue action="${xml(u.leave)}" waitUrl="${xml(u.wait)}" waitUrlMethod="POST">` +
      `${xml(this.queueName)}</Enqueue>`
    );
  }

  /** `<Dial action>`: cevaplanıp biten görüşme kapanır; cevapsız/meşgul/hatada sıradaki operatör. */
  private async onDial(r: Row, p: Record<string, string>, now: Date): Promise<string> {
    if (ENDED.includes(r.status as InboundStatus)) return HANGUP;
    const s = p.DialCallStatus;
    if (s === 'completed' || s === 'answered' || r.status === 'connected') {
      const dur = Number(p.DialCallDuration);
      await this.end(r, 'completed', now, Number.isFinite(dur) && dur >= 0 ? dur : null);
      return HANGUP;
    }
    const result = (['no-answer', 'busy', 'failed', 'canceled'] as const).find((x) => x === s) ?? 'failed';
    await this.markAttempt(r, result, now);
    if (p.CallStatus === 'completed') {
      // Arayan çalarken kapattı.
      await this.end(r, 'abandoned', now);
      return HANGUP;
    }
    return response(await this.routeAfterWait(r, now));
  }

  /** Operatör bacağının durumu (`<Client>`/`<Number>` statusCallback): açınca bağlı. */
  private async onAgent(r: Row, p: Record<string, string>, now: Date): Promise<string> {
    if (p.CallStatus !== 'in-progress' && p.CallStatus !== 'answered') return EMPTY_TWIML;
    if (r.status !== 'ringing') return EMPTY_TWIML;
    const attempts = r.attempts.map((a, i) =>
      i === r.attempts.length - 1 ? { ...a, result: 'answered' as const, at: now.toISOString() } : a,
    );
    await this.db
      .update(inboundCall)
      .set({
        status: 'connected',
        answeredAt: now,
        attempts,
        updatedAt: now,
        callerEnc: null, // görüşme bağlandı: geri arama gerekmez
        callerExpiresAt: keepForCandidates,
      })
      .where(eq(inboundCall.id, r.id));
    await this.audit(r, 'telephony.inbound.answered', { operatorId: r.operatorId, attempt: attempts.length });
    if (r.eventId && r.operatorId && r.operatorId !== DESK) await this.takeEvent(r.eventId, r.operatorId, now);
    await this.publish(r, 'connected');
    return EMPTY_TWIML;
  }

  /**
   * Telefonu açan operatör olayı da üstlenir. Başkasına teklif edilmiş ama kabul edilmemiş olay ona geçer; başka
   * operatörün yürüttüğü olay elinden alınmaz. Kuyruktaki olayı `chain.claim` üstlenir (yalnız `assignAuto` değil):
   * telefonu açmak kabuldür, 20 sn'lik teklif süresi işlemez ve ilk adım hemen hazırdır.
   */
  async takeEvent(eventId: string, operatorId: string, now = new Date()): Promise<boolean> {
    if (!this.events) return false;
    try {
      await this.events.withdrawOffer(eventId, operatorId, now);
      if (this.chain) await this.chain.claim(eventId, operatorId, now);
      else await this.events.claim(eventId, operatorId);
      return true;
    } catch (e) {
      // 409: başka operatör yürütüyor. Diğer hatada olay kuyrukta kalır; görüşme etkilenmez.
      if ((e as { status?: number }).status !== 409)
        this.log.error(`Olay arayanın operatörüne verilemedi (event=${eventId}): ${safeError(e)}`);
      return false;
    }
  }

  /** Numara düzeyi durum geri çağrısı: arayan kapattı → bağlıysa bitti, değilse vazgeçti. */
  private async onStatus(p: Record<string, string>, now: Date): Promise<string> {
    if (!p.CallSid || !this.provider) return EMPTY_TWIML;
    const r = await this.bySid(p.CallSid);
    if (!r || ENDED.includes(r.status as InboundStatus)) return EMPTY_TWIML;
    if (!['completed', 'busy', 'failed', 'no-answer', 'canceled'].includes(p.CallStatus ?? '')) return EMPTY_TWIML;
    await this.end(r, r.status === 'connected' ? 'completed' : 'abandoned', now);
    return EMPTY_TWIML;
  }

  private async markAttempt(r: Row, result: InboundAttempt['result'], now: Date) {
    if (!r.attempts.length) return;
    const last = r.attempts.length - 1;
    r.attempts = await this.db.transaction(async (tx) => {
      const [cur] = await tx.select().from(inboundCall).where(eq(inboundCall.id, r.id)).for('update');
      if (!cur) return r.attempts;
      // `r` kilitsiz okundu: bu arada sıradaki operatör çaldırılmış olabilir, onun denemesi ezilmez.
      if (cur.attempts[last]?.result !== 'ringing') return cur.attempts;
      const attempts = cur.attempts.map((a, i) => (i === last ? { ...a, result, at: now.toISOString() } : a));
      await tx.update(inboundCall).set({ attempts, updatedAt: now }).where(eq(inboundCall.id, r.id));
      return attempts;
    });
  }

  private async end(r: Row, status: 'completed' | 'abandoned', now: Date, durationSec: number | null = null) {
    const ended = await this.db.transaction(async (tx) => {
      const [cur] = await tx.select().from(inboundCall).where(eq(inboundCall.id, r.id)).for('update');
      if (!cur || ENDED.includes(cur.status as InboundStatus)) return false;
      const attempts = cur.attempts.map((a, i) =>
        i === cur.attempts.length - 1 && a.result === 'ringing'
          ? { ...a, result: status === 'completed' ? ('answered' as const) : ('canceled' as const) }
          : a,
      );
      await tx
        .update(inboundCall)
        .set({
          status,
          endedAt: now,
          attempts,
          durationSec: durationSec ?? cur.durationSec,
          ...(status === 'completed' && !cur.answeredAt ? { answeredAt: now } : {}),
          ...(status === 'completed' || cur.eventId
            ? { callerEnc: null, callerExpiresAt: null, candidateIds: null }
            : {}),
          updatedAt: now,
        })
        .where(eq(inboundCall.id, r.id));
      await this.audit(
        cur,
        status === 'completed' ? 'telephony.inbound.ended' : 'telephony.inbound.abandoned',
        { operatorId: cur.operatorId, durationSec: durationSec ?? cur.durationSec, attempts: attempts.length },
        tx,
      );
      return true;
    });
    if (!ended) return;
    if (status === 'abandoned') await this.onAbandoned(r.id, now);
    await this.publish(r, status);
  }

  /**
   * Bağlanamadan kapandı: kişinin kendisiyse olay kesin açık kalır; olaya not düşer (operatör geri arar). Korunan
   * birinin numarası ama hangisi olduğu bilinmiyorsa olay yok: amir uyarılır, numara cevapsızlar listesindedir.
   */
  private async onAbandoned(id: string, now: Date) {
    const cur = await this.row(id);
    if (!cur || !this.events) return;
    const r = await this.ensureEvent(cur, true);
    if (!r.eventId) {
      // Eşleşmeyen arayan yalnız cevapsız aramalar listesindedir.
      if (r.candidateIds) await this.alert(r, 'O-INBOUND-AMBIGUOUS-LOST', 'inbound-ambiguous', now);
      return;
    }
    const own = !r.callerRole || r.callerRole === 'ELDER'; // rolü boş ama olaya bağlı: kişinin kendi numarası (ortak hat)
    const code = own ? 'O-NOTE-INBOUND-LOST' : 'O-NOTE-CONTACT-LOST';
    await this.events
      .addNote(r.eventId, code)
      .catch((e) => this.log.error(`Olay notu yazılamadı (event=${r.eventId}): ${safeError(e)}`));
  }

  /** Kayıt: indir → depo → sağlayıcıdan sil (depo yoksa sağlayıcıda bırakılır). */
  private async storeRecording(r: Row, recordingId: string) {
    if (!this.provider || r.recordingProviderId === recordingId) return;
    if (!this.store) {
      this.log.warn(`Kayıt deposu yok (S3_*): gelen arama kaydı sağlayıcıda bırakıldı (inbound=${r.id})`);
      await this.db.update(inboundCall).set({ recordingProviderId: recordingId }).where(eq(inboundCall.id, r.id));
      return;
    }
    const country = (this.env.COUNTRY_CODE ?? 'TR').toLowerCase();
    const key = r.eventId
      ? `recordings/${country}/${r.eventId}/inbound-${r.id}.mp3`
      : `recordings/${country}/inbound/${r.id}.mp3`;
    const body = await this.provider.fetchRecording(recordingId);
    await this.store.put(key, body, 'audio/mpeg');
    await this.db
      .update(inboundCall)
      .set({ recordingRef: key, recordingProviderId: recordingId, updatedAt: new Date() })
      .where(eq(inboundCall.id, r.id));
    await this.audit(r, 'telephony.recording.stored', { key, bytes: body.length });
    await this.provider.deleteRecording(recordingId).catch((e) => {
      this.log.warn(`Sağlayıcıdan kayıt silinemedi (inbound=${r.id}): ${safeError(e)}`);
    });
  }

  private async audit(r: Row, action: string, data: Record<string, unknown>, q: Db | Tx = this.db) {
    await q.insert(auditLog).values({
      actorKind: 'SYSTEM',
      action,
      entityType: r.eventId ? 'event' : 'inbound_call',
      entityId: r.eventId ?? r.id,
      data: { inboundId: r.id, ...data },
    });
  }

  /** Olaya bağlı gelen aramanın durumu konsola (olay güncellendi). */
  private async publish(r: Row, status: InboundStatus) {
    if (!r.eventId) return;
    const eventId = r.eventId;
    await this.db.transaction((tx) =>
      this.outbox.publish(
        TOPICS.eventUpdated,
        {
          eventId: uuidv7(),
          type: TOPICS.eventUpdated,
          version: 1,
          occurredAt: new Date().toISOString(),
          countryCode: this.env.COUNTRY_CODE ?? 'TR',
          subjectUserId: eventId,
          payload: { eventId, inbound: { id: r.id, status, callerRole: r.callerRole } },
        },
        tx,
      ),
    );
  }
}
