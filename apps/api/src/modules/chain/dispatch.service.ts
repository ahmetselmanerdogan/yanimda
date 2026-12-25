import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  type OnModuleDestroy,
  type OnModuleInit,
  Optional,
} from '@nestjs/common';
import {
  type DispatchReason,
  type EventState,
  type EventType,
  type KafkaEnvelope,
  type NotifyRequest,
  type SupervisorAlert,
  TOPICS,
} from '@yanimda/contracts';
import { and, asc, desc, eq, isNull, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';

import { bus as globalBus, type LocalBus } from '../../common/bus';
import { fail } from '../../common/catalog-error';
import { OutboxBus } from '../../common/outbox';
import { safeError } from '../../common/safe-error';
import { raiseSupervisorAlert } from '../../common/supervisor-alert';
import { type TimerJob, TIMERS, type Timers } from '../../common/timers/timers';
import { DB, type Db, type Tx } from '../../db/client';
import { auditLog, chainRun, chainStep, dispatch, dispatchUpdate, event, supervisorAlert } from '../../db/schema';
import { ladderOf, loadRulePack, RULES, type RulesProvider, staticRules } from '../event/rules.loader';
import { ChainRepository } from './chain.repository';
import { locationFirst, locationView, type RawLocation, spokenPlace } from './location';
import { measuredAt, personFacts } from './person';

/**
 * 112 bildirim ve intikal takibi. Olay DISPATCH'e geçince (112 arandı; zincir 112 adımı ya da acil kapanış)
 * süreç açılır. Aşamalar ileri gider (geri dönüş yok); CANCELLED her an. Olay kapansa da süreç takipte kalır.
 * T-105: operatörden beklenen dört aşama arandı, olay yerinde, hastanede, kapandı; kabul, yolda ve nakil isteğe bağlı.
 *  - Takip zamanlayıcısı (`dispatch-check`): ekip `DISPATCH_ARRIVAL_SLA_MIN` (15) içinde olay yerine ulaşmadıysa
 *    amire `O-DISPATCH-REMIND` (önce yakını ara, sonra 112'yi; en çok iki kez), ardından kalıcı `O-DISPATCH-ESCALATE`
 *    (T-113: `DISPATCH_ESCALATE_REPEAT_MIN` (30) aralıkla yinelenir; varışta, iptalde ve süreç kapanınca susar;
 *    olay kapandıysa ilk uyarıdan 24 saat sonra).
 *    Ulaştıktan sonra süreç `DISPATCH_OPEN_REMIND_MIN` (60) aralıkla açık kalırsa `O-DISPATCH-OPEN`.
 *  - T-113: süreç iptal edilince amire hemen `O-DISPATCH-CANCELED` (olay acil teyitli, artık ekip gelmiyor).
 *  - Aile: ekip yola çıktı (F-112-EN-ROUTE), olay yerinde (F-112-ON-SCENE), nakil / hastanede (F-112-TRANSPORT,
 *    F-112-HOSPITAL; hastane adı bilinmiyorsa -UNNAMED metni, ad sonradan girilirse adlı bildirim), süreç iptal edildi
 *    (F-112-CANCELED). Hastanedeyken "Hastanede" modu önerilir (F-112-HOSPITAL-MODE); mod kendiliğinden açılmaz.
 * Notlar (PII olabilir) log'a yazılmaz; audit'e yalnız aşama ve kaynak.
 */
export const DISPATCH_STAGES = [
  'NOTIFIED',
  'ACCEPTED',
  'EN_ROUTE',
  'ON_SCENE',
  'TRANSPORTING',
  'AT_HOSPITAL',
  'COMPLETED',
] as const;
export type DispatchStage = (typeof DISPATCH_STAGES)[number] | 'CANCELLED';
export type DispatchSource = 'OPERATOR' | 'EMS' | 'FAMILY' | 'SYSTEM';
const TERMINAL = new Set<DispatchStage>(['COMPLETED', 'CANCELLED']);
const ARRIVED = new Set<DispatchStage>(['ON_SCENE', 'TRANSPORTING', 'AT_HOSPITAL', 'COMPLETED']);
const STAGE_COLUMN: Record<Exclude<DispatchStage, 'NOTIFIED'>, keyof typeof dispatch.$inferInsert> = {
  ACCEPTED: 'acceptedAt',
  EN_ROUTE: 'enRouteAt',
  ON_SCENE: 'onSceneAt',
  TRANSPORTING: 'transportingAt',
  AT_HOSPITAL: 'atHospitalAt',
  COMPLETED: 'completedAt',
  CANCELLED: 'cancelledAt',
};
const FAMILY_NOTICE: Partial<Record<DispatchStage, string>> = {
  EN_ROUTE: 'F-112-EN-ROUTE',
  ON_SCENE: 'F-112-ON-SCENE',
  TRANSPORTING: 'F-112-TRANSPORT',
  AT_HOSPITAL: 'F-112-HOSPITAL',
  CANCELLED: 'F-112-CANCELED',
};
/** Metni hastane adıyla kurulan bildirimlerin adsız karşılığı. Ayrı kod: ad sonradan girilince adlı bildirim de gider. */
const UNNAMED: Readonly<Record<string, string>> = {
  'F-112-TRANSPORT': 'F-112-TRANSPORT-UNNAMED',
  'F-112-HOSPITAL': 'F-112-HOSPITAL-UNNAMED',
};
/** Hastaneye ulaşan kişi için önerilen "Hastanede" modunun süresi (gün); aile bitişi kendisi seçer. */
export const HOSPITAL_MODE_DAYS = 3;
/** Ekip varmadan en çok bu kadar O-DISPATCH-REMIND; sonra yinelenen kalıcı O-DISPATCH-ESCALATE. */
export const NO_ARRIVAL_ALERTS = 2;
/** Ekip vardıktan sonra açık süreç hatırlatması üst sınırı. */
export const OPEN_REMINDERS = 6;

export const arrivalSlaMin = () => Number(process.env.DISPATCH_ARRIVAL_SLA_MIN ?? 15);
export const openRemindMin = () => Number(process.env.DISPATCH_OPEN_REMIND_MIN ?? 60);
/** O-DISPATCH-ESCALATE yineleme aralığı (dk); bozuk ya da 1'den küçük değer varsayılana döner. */
export const escalateRepeatMin = () => {
  const n = Number(process.env.DISPATCH_ESCALATE_REPEAT_MIN ?? 30);
  return n >= 1 ? n : 30;
};
/** Olay kapandıktan sonra açık unutulan süreçte yineleme, ilk O-DISPATCH-ESCALATE'ten bu kadar saat sonra durur. */
const FORGOTTEN_HOURS = 24;
/** Açılışta takibi yeniden kurulan süreçlerin yaşı; daha eskisi unutulmuş kayıttır, amir panosunda durur. */
const RECOVER_HOURS = 24;

export interface DispatchView {
  eventId: string;
  protectedPersonId: string;
  status: DispatchStage;
  notifiedAt: string;
  notifiedBy: string | null;
  caseRef: string | null;
  etaMin: number | null;
  hospital: string | null;
  /** T-105: 112'nin aranma nedeni (UNREACHABLE | EMERGENCY_CONFIRMED | CONTACT_REQUESTED). */
  reason: string | null;
  /**
   * T-105: 112'ye söylenen yer (kişi evden uzaktaysa konumu, değilse ev adresi). Kişisel veri: yalnız tek süreç
   * görünümünde, olayı yürüten operatöre ve amire (`viewFor`, denetimli); başkasında ve listede alan hiç yoktur.
   */
  spokenPlace?: string | null;
  /**
   * T-113: kişi hastanede ve "Hastanede" modu açık değil: operatöre öneri (`code` konsol metni, `until` önerilen
   * bitiş). Modu aile açar; yalnız tek süreç görünümünde, öneri yoksa null.
   */
  hospitalModeSuggestion?: { code: string; kind: 'HOSPITAL'; until: string } | null;
  stages: Partial<Record<DispatchStage, string>>;
  /** 112'nin aranmasından olay yerine varışa (dk); varılmadıysa null. */
  arrivalMin: number | null;
  /** Varış SLA'sı aşıldı mı (varılmadıysa şimdiye göre). */
  arrivalLate: boolean;
  open: boolean;
  checks: number;
  /** Operatörün 112'yi tekrar arayıp durumu sorduğu takip aramaları. */
  followUps: number;
  timeline: {
    status: DispatchStage;
    at: string;
    actorKind: string;
    actorId: string | null;
    source: DispatchSource;
    note: string | null;
    followUp: boolean;
  }[];
}

/** Aileye giden sade görünüm: aşama, zamanlar ve hastane (operatör, not, vaka numarası yok). */
export type FamilyDispatchView = Pick<DispatchView, 'status' | 'stages' | 'hospital'>;

export interface DispatchActor {
  kind: 'OPERATOR' | 'SUPERVISOR' | 'ADMIN';
  id: string;
}

type Row = typeof dispatch.$inferSelect;

/** Tekrar arası, varış öncesi hatırlatmada (dk). */
const remindGapMin = () => Math.max(5, Math.round(arrivalSlaMin() / 3));
/** Bir dakikadan az erken gelen iş (zamanlayıcı ve sunucu saati farkı) zamanında sayılır. */
const EARLY_MS = 60_000;

/**
 * Sıradaki denetimin anı (ms). Takip işi (kurulum), açılış taraması ve `check` aynı hesabı kullanır: erken ya da ikinci
 * kez gelen iş uyarı yazmaz, sayacı artırmaz. Varış öncesi: ilk denetim bildirim + SLA, sonra remindGapMin; ESCALATE'ten
 * sonra escalateRepeatMin. Ekip yolda ve tahmini varış girildiyse ondan 5 dk sonrasından önce değil. Varış sonrası:
 * varıştan ya da son denetimden openRemindMin sonra.
 */
function nextCheckAt(r: Row, escalated: boolean): number {
  const last = r.lastCheckAt?.getTime();
  if (ARRIVED.has(r.status as DispatchStage))
    return Math.max(last ?? 0, (r.onSceneAt ?? r.notifiedAt).getTime()) + openRemindMin() * 60_000;
  const due =
    last === undefined
      ? r.notifiedAt.getTime() + arrivalSlaMin() * 60_000
      : last + (escalated ? escalateRepeatMin() : remindGapMin()) * 60_000;
  return r.status === 'EN_ROUTE' && r.etaMin !== null && r.enRouteAt
    ? Math.max(due, r.enRouteAt.getTime() + (r.etaMin + 5) * 60_000)
    : due;
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

@Injectable()
export class DispatchService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('Dispatch');
  private readonly chain: ChainRepository;
  private unsub?: () => void;
  private sweepTimer?: NodeJS.Timeout;

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(OutboxBus) private readonly outbox: OutboxBus,
    @Optional() @Inject(TIMERS) private readonly timers?: Timers,
    @Optional() @Inject(RULES) private readonly rules?: RulesProvider,
  ) {
    this.chain = new ChainRepository(db);
    this.timers?.on('dispatch-check', (job) => this.check(job));
  }

  onModuleInit() {
    this.subscribe();
    void this.recover().catch((e) => this.log.error(`112 takibi yeniden kurulamadı: ${safeError(e)}`));
    const every = Number(process.env.DISPATCH_SWEEP_MS ?? 60_000);
    if (every > 0) {
      this.sweepTimer = setInterval(() => {
        void this.openMissing().catch((e) => this.log.error(`112 süreci taraması başarısız: ${safeError(e)}`));
      }, every);
      this.sweepTimer.unref();
    }
  }

  onModuleDestroy() {
    this.unsub?.();
    clearInterval(this.sweepTimer);
  }

  /** Olay geçişleri (core şerit): DISPATCH'e giriş süreci açar. Testler için ayrı bus. */
  subscribe(bus: LocalBus = globalBus) {
    this.unsub?.();
    this.unsub = bus.subscribe<{ eventId: string; to: EventState; actorId?: string; at?: string }>(
      TOPICS.eventTransitioned,
      async (e) => {
        if (e.payload.to !== 'DISPATCH') return;
        await this.open(
          e.payload.eventId,
          e.payload.actorId ?? null,
          e.payload.at ? new Date(e.payload.at) : new Date(),
        );
      },
    );
  }

  /**
   * 112 aranmış (DISPATCH) ama süreç satırı olmayan olaylar: olay yayını işlenemediyse (outbox DLQ) süreç hiç açılmaz,
   * ekibin varışı izlenmezdi. Açılan süreç sayısı.
   */
  async openMissing(): Promise<number> {
    const r = (await this.db.execute(sql`
      SELECT e.id::text AS id, t.at, t.actor_id FROM event.event e
      CROSS JOIN LATERAL (SELECT t.at, t.actor_id FROM event.transition t
                          WHERE t.event_id = e.id AND t.to_state = 'DISPATCH' ORDER BY t.seq DESC LIMIT 1) t
      WHERE e.state = 'DISPATCH' AND NOT e.is_test
        AND NOT EXISTS (SELECT 1 FROM event.dispatch d WHERE d.event_id = e.id)`)) as unknown as {
      rows: { id: string; at: Date | string; actor_id: string | null }[];
    };
    let n = 0;
    for (const x of r.rows) if (await this.open(x.id, x.actor_id, new Date(x.at))) n++;
    if (n) this.log.warn(`Tarama: süreç satırı eksik ${n} 112 olayı takibe alındı`);
    return n;
  }

  /**
   * Açılış: eksik süreçleri açar (`openMissing`) ve son bir günün açık süreçlerinde eksik takip zamanlayıcısını kurar
   * (T-113 öncesinde O-DISPATCH-ESCALATE sonrası takip duruyordu; Redis verisi de kaybolmuş olabilir). Bekleyen iş varsa
   * kurulum etkisizdir.
   */
  async recover(now = new Date()): Promise<number> {
    await this.openMissing();
    if (!this.timers) return 0;
    const rows = await this.db
      .select()
      .from(dispatch)
      .where(
        sql`${dispatch.status} NOT IN ('COMPLETED', 'CANCELLED')
            AND ${dispatch.notifiedAt} > ${new Date(now.getTime() - RECOVER_HOURS * 3_600_000).toISOString()}::timestamptz`,
      );
    for (const r of rows) {
      const due = nextCheckAt(r, r.checks > NO_ARRIVAL_ALERTS);
      await this.timers.schedule(r.eventId, 'dispatch-check', Math.max(0, due - now.getTime()));
    }
    return rows.length;
  }

  /** Süreci açar (idempotent: outbox tekrar teslim edebilir). Açıldıysa true. */
  async open(eventId: string, by: string | null, at = new Date()): Promise<boolean> {
    const [ev] = await this.db
      .select({
        protectedPersonId: event.protectedPersonId,
        isTest: event.isTest,
        location: event.location,
        createdAt: event.createdAt,
        sourceSignalIds: event.sourceSignalIds,
        sourceDeviceIds: event.sourceDeviceIds,
      })
      .from(event)
      .where(eq(event.id, eventId));
    if (!ev || ev.isTest) return false; // test olayında gerçek 112 aranmaz: süreç yok
    const opened = await this.db.transaction(async (tx) => {
      const shown = await this.chain.shownPlace(tx, eventId);
      const ins = await tx
        .insert(dispatch)
        .values({
          eventId,
          protectedPersonId: ev.protectedPersonId,
          notifiedAt: at,
          notifiedBy: by,
          reason: await this.reasonOf(tx, eventId),
          spokenPlace: shown === undefined ? await this.placeOf(tx, ev, at) : shown,
        })
        .onConflictDoNothing()
        .returning({ id: dispatch.eventId });
      if (!ins.length) {
        // Tekrar teslim: süreç açıksa takip zamanlayıcısı eksik olabilir (önceki teslim commit ile kurulum arasında
        // öldüyse) → yeniden kur. İş kimliği <olay>.dispatch-check: zaten bekliyorsa ikinci kez eklenmez.
        const [row] = await tx.select({ status: dispatch.status }).from(dispatch).where(eq(dispatch.eventId, eventId));
        return row && !TERMINAL.has(row.status as DispatchStage) ? 'exists' : 'closed';
      }
      await tx.insert(dispatchUpdate).values({
        id: uuidv7(),
        eventId,
        status: 'NOTIFIED',
        at,
        actorKind: by ? 'OPERATOR' : 'SYSTEM',
        actorId: by,
        source: by ? 'OPERATOR' : 'SYSTEM',
      });
      await this.audit(tx, by ? 'OPERATOR' : 'SYSTEM', by, 'dispatch.opened', eventId, { status: 'NOTIFIED' });
      return 'opened';
    });
    // Commit'ten sonra: Redis yavaşsa satır kilidi beklemez. Arada çökülürse outbox satırı işlenmemiştir, tekrar teslim
    // yukarıdaki 'exists' yolundan kurar; açılıştaki `recover` da eksik işi kurar.
    if (opened !== 'closed') await this.timers?.schedule(eventId, 'dispatch-check', arrivalSlaMin() * 60_000);
    if (opened === 'opened') this.log.log(`112 süreci açıldı (olay=${eventId})`);
    return opened === 'opened';
  }

  /**
   * POST /v1/events/{id}/dispatch — aşama ve ayrıntılar. Aşama yalnız ileri gider (aynı aşama yalnız ayrıntı
   * günceller); CANCELLED her an, son aşamadan sonra değişiklik yok (409).
   * Yetki: amir/yönetici her süreci; operatör yalnız olayı yürüttüğü (event.operator_id) sürecin — olay kapandıktan
   * sonra da (kapanış operatörü korur). Değilse 403 O-DISPATCH-NOT-OWNER.
   */
  async update(eventId: string, actor: DispatchActor, body: unknown, now = new Date()): Promise<DispatchView> {
    const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
    const status = b.status as DispatchStage | undefined;
    if (status !== undefined && status !== 'CANCELLED' && !DISPATCH_STAGES.includes(status as never))
      throw fail(BadRequestException, 'O-ERR-DISPATCH-STAGE');
    const source = (b.source ?? (b.followUp === true ? 'EMS' : 'OPERATOR')) as DispatchSource;
    if (!['OPERATOR', 'EMS', 'FAMILY'].includes(source)) throw fail(BadRequestException, 'O-ERR-DISPATCH-SOURCE');
    const text = (k: string, max: number) => {
      const v = b[k];
      if (v === undefined) return undefined;
      if (v === null) return null;
      if (typeof v !== 'string' || v.length > max)
        throw fail(BadRequestException, 'A-ERR-FIELD-MAX', { field: k, max });
      return v.trim() || null;
    };
    const caseRef = text('caseRef', 64);
    const hospital = text('hospital', 160);
    const note = text('note', 1000);
    if (b.followUp !== undefined && typeof b.followUp !== 'boolean')
      throw fail(BadRequestException, 'A-ERR-FIELD-BOOLEAN', { field: 'followUp' });
    const followUp = b.followUp === true;
    const eta = b.etaMin;
    if (eta !== undefined && eta !== null && (!Number.isInteger(eta) || (eta as number) < 0 || (eta as number) > 600))
      throw fail(BadRequestException, 'A-ERR-FIELD-RANGE', { field: 'etaMin', min: 0, max: 600 });
    if (!UUID.test(eventId)) throw fail(NotFoundException, 'O-ERR-DISPATCH-NOT-FOUND');

    const result = await this.db.transaction(async (tx) => {
      const [row] = await tx.select().from(dispatch).where(eq(dispatch.eventId, eventId)).for('update');
      if (!row) throw fail(NotFoundException, 'O-ERR-DISPATCH-NOT-FOUND');
      if (actor.kind === 'OPERATOR') {
        const [ev] = await tx.select({ operatorId: event.operatorId }).from(event).where(eq(event.id, eventId));
        if (!ev || ev.operatorId !== actor.id) throw fail(ForbiddenException, 'O-DISPATCH-NOT-OWNER');
      }
      const cur = row.status as DispatchStage;
      if (TERMINAL.has(cur)) throw fail(ConflictException, 'O-ERR-DISPATCH-CLOSED');
      const advance = status !== undefined && status !== cur;
      if (
        advance &&
        status !== 'CANCELLED' &&
        DISPATCH_STAGES.indexOf(status as never) < DISPATCH_STAGES.indexOf(cur as never)
      )
        throw fail(ConflictException, 'O-ERR-DISPATCH-NO-ROLLBACK');
      const set: Partial<typeof dispatch.$inferInsert> = { updatedAt: now };
      if (caseRef !== undefined) set.caseRef = caseRef;
      if (hospital !== undefined) set.hospital = hospital;
      if (eta !== undefined) set.etaMin = eta as number | null;
      if (advance) {
        set.status = status;
        if (status === 'ON_SCENE' || status === 'TRANSPORTING' || status === 'AT_HOSPITAL') set.checks = 0;
        const col = STAGE_COLUMN[status as Exclude<DispatchStage, 'NOTIFIED'>];
        (set as Record<string, unknown>)[col] = now;
        // Atlanan "olay yerinde" aşaması da zaman alır (varış süresi hesaplansın). İsteğe bağlı aşamalar (kabul, yolda,
        // nakil) ve hastane uydurulmaz: bilinmeyen zaman aileye gerçekmiş gibi gösterilmez (T-105).
        if (status !== 'CANCELLED')
          for (const s of DISPATCH_STAGES.slice(
            DISPATCH_STAGES.indexOf(cur as never) + 1,
            DISPATCH_STAGES.indexOf(status as never),
          ).filter((x) => x === 'ON_SCENE')) {
            const c = STAGE_COLUMN[s as Exclude<DispatchStage, 'NOTIFIED'>];
            if (!row[c as keyof Row]) (set as Record<string, unknown>)[c] = now;
          }
      }
      await tx.update(dispatch).set(set).where(eq(dispatch.eventId, eventId));
      await tx.insert(dispatchUpdate).values({
        id: uuidv7(),
        eventId,
        status: advance ? status! : cur,
        at: now,
        actorKind: actor.kind,
        actorId: actor.id,
        source,
        note: note ?? null,
        followUp,
      });
      await this.audit(tx, actor.kind, actor.id, 'dispatch.updated', eventId, {
        from: cur,
        to: advance ? status : cur,
        source,
        fields: Object.keys(set).filter((k) => k !== 'updatedAt'),
        ...(followUp ? { followUp: true } : {}),
      });
      const to = advance ? status! : cur;
      const h = hospital === undefined ? row.hospital : hospital;
      // Aşamadan sonra ilk kez girilen hastane adı da aileye gider (adsız bildirim ayrı kodla gitmişti).
      const named = !advance && !row.hospital && !!h && UNNAMED[FAMILY_NOTICE[cur] ?? ''] !== undefined;
      const notice = advance || named ? FAMILY_NOTICE[to] : undefined;
      if (notice)
        await this.notify(
          tx,
          row.protectedPersonId,
          eventId,
          h ? notice : (UNNAMED[notice] ?? notice),
          h ? { hospital: h } : undefined,
          now,
        );
      if (advance && (ARRIVED.has(to) || TERMINAL.has(to))) await this.settleEscalations(tx, eventId, now);
      if (advance && to === 'AT_HOSPITAL' && !(await personFacts(tx, row.protectedPersonId, now))?.hold)
        await this.notify(
          tx,
          row.protectedPersonId,
          eventId,
          'F-112-HOSPITAL-MODE',
          { days: String(HOSPITAL_MODE_DAYS) },
          now,
        );
      if (advance && to === 'CANCELLED')
        await raiseSupervisorAlert(
          tx,
          this.outbox,
          {
            code: 'O-DISPATCH-CANCELED',
            eventId,
            eventType: await this.typeOf(tx, eventId),
            at: now.toISOString(),
            dedupeKey: `dispatch-canceled:${eventId}`,
          },
          this.rules?.current().country,
        );
      await this.outbox.publish(
        TOPICS.eventUpdated,
        this.envelope(TOPICS.eventUpdated, row.protectedPersonId, {
          eventId,
          reason: 'DISPATCH',
          dispatchStatus: advance ? status : cur,
        }),
        tx,
      );
      return { advanced: advance, to: advance ? status! : cur };
    });
    if (result.advanced && TERMINAL.has(result.to)) await this.timers?.cancel(eventId, 'dispatch-check');
    else if (result.advanced && result.to === 'ON_SCENE') {
      await this.timers?.cancel(eventId, 'dispatch-check');
      await this.timers?.schedule(eventId, 'dispatch-check', openRemindMin() * 60_000);
    }
    this.outbox.notifyCommitted();
    return (await this.viewFor(eventId, actor))!;
  }

  /**
   * Zamanlayıcı: süreç hâlâ açıksa amir uyarısı + yeniden kur.
   *  - Vakti gelmemiş iş (ikinci çalışma, öbür API kopyasının yedeği, erken gelen iş) yalnız kalan süreye yeniden kurar
   *    (`nextCheckAt`): sayaç artmaz, uyarı yazılmaz.
   *  - Ekip yoldaysa ve tahmini varış girildiyse bekleme max(SLA, yola çıkış + ETA + 5 dk); dolmadan uyarı yok.
   *  - Varış öncesi en çok NO_ARRIVAL_ALERTS uyarı, sonra kalıcı O-DISPATCH-ESCALATE ("112'yi tekrar arayın"); ekip
   *    varana ya da süreç kapanana kadar escalateRepeatMin aralıkla yenilenir. Kalıcı uyarı "Gördüm" ile kapanmaz;
   *    yenisi yazılırken öncekiler çözülür, listede tek satır kalır. İşin tekrar teslimi aralığı kısaltmaz.
   *    Olay kapandıysa yineleme ilk uyarıdan FORGOTTEN_HOURS sonra durur; olay açıkken durmaz.
   *  - Varış sonrası açık süreç hatırlatması OPEN_REMINDERS ile sınırlı.
   */
  async check({ eventId }: TimerJob, now = new Date()): Promise<void> {
    const next = await this.db.transaction(async (tx) => {
      const [row] = await tx.select().from(dispatch).where(eq(dispatch.eventId, eventId)).for('update');
      if (!row || TERMINAL.has(row.status as DispatchStage)) return null;
      const arrived = ARRIVED.has(row.status as DispatchStage);
      const limit = arrived ? OPEN_REMINDERS : NO_ARRIVAL_ALERTS;
      // ESCALATE'in gittiği sayaçtan değil denetimden anlaşılır: sınır değişince yoldaki süreç sessizce takipsiz kalmasın.
      if (arrived && row.checks > limit) return null;
      const first = !arrived && row.lastCheckAt ? await this.firstEscalation(tx, eventId) : null;
      // Olay kapanmış, süreç unutulmuş: yineleme biter, son kalıcı uyarı süreç güncellenene kadar amirde açık kalır.
      if (
        first &&
        now.getTime() - first.getTime() >= FORGOTTEN_HOURS * 3_600_000 &&
        (await this.eventClosed(tx, eventId))
      )
        return null;
      const left = nextCheckAt(row, first !== null) - now.getTime();
      if (left >= EARLY_MS) return Math.ceil(left / 60_000);
      const code = arrived ? 'O-DISPATCH-OPEN' : row.checks >= limit ? 'O-DISPATCH-ESCALATE' : 'O-DISPATCH-REMIND';
      const alert: SupervisorAlert = {
        code,
        eventId,
        eventType: await this.typeOf(tx, eventId),
        at: now.toISOString(),
      };
      if (code === 'O-DISPATCH-ESCALATE') {
        await this.settleEscalations(tx, eventId, now);
        await raiseSupervisorAlert(
          tx,
          this.outbox,
          { ...alert, persistent: true, dedupeKey: `dispatch-escalate:${eventId}:${row.checks}` },
          this.rules?.current().country,
        );
      } else
        await this.outbox.publish(
          TOPICS.supervisorAlert,
          this.envelope(TOPICS.supervisorAlert, row.protectedPersonId, alert),
          tx,
        );
      await tx
        .update(dispatch)
        .set({ checks: sql`${dispatch.checks} + 1`, lastCheckAt: now })
        .where(eq(dispatch.eventId, eventId));
      await this.audit(tx, 'SYSTEM', null, 'dispatch.check', eventId, { status: row.status, alert: code });
      if (code === 'O-DISPATCH-ESCALATE') return escalateRepeatMin();
      if (arrived && row.checks + 1 >= OPEN_REMINDERS) return null;
      return arrived ? openRemindMin() : remindGapMin();
    });
    if (next !== null) await this.timers?.schedule(eventId, 'dispatch-check', next * 60_000);
    this.outbox.notifyCommitted();
  }

  /**
   * GET /v1/events/{id}/dispatch: süreç; 112'ye söylenen yer yalnız olayı yürüten operatöre ve amire / yöneticiye
   * eklenir ve her görüntüleme denetime yazılır (yerin kendisi yazılmaz).
   */
  async viewFor(eventId: string, actor: DispatchActor, now = new Date()): Promise<DispatchView | null> {
    const v = await this.get(eventId, now);
    if (!v) return null;
    v.hospitalModeSuggestion = await this.hospitalMode(v, now);
    const [row] = await this.db
      .select({ place: dispatch.spokenPlace, operatorId: event.operatorId })
      .from(dispatch)
      .innerJoin(event, eq(event.id, dispatch.eventId))
      .where(eq(dispatch.eventId, eventId));
    if (!row || (actor.kind === 'OPERATOR' && row.operatorId !== actor.id)) return v;
    if (row.place) await this.audit(this.db, actor.kind, actor.id, 'dispatch.place_viewed', eventId, {});
    return { ...v, spokenPlace: row.place };
  }

  /** Süreç ve zaman çizelgesi, 112'ye söylenen yer olmadan. */
  async get(eventId: string, now = new Date()): Promise<DispatchView | null> {
    if (!UUID.test(eventId)) return null;
    const [row] = await this.db.select().from(dispatch).where(eq(dispatch.eventId, eventId));
    if (!row) return null;
    const timeline = await this.db
      .select()
      .from(dispatchUpdate)
      .where(eq(dispatchUpdate.eventId, eventId))
      .orderBy(asc(dispatchUpdate.at), asc(dispatchUpdate.id));
    return this.view(row, timeline, now);
  }

  /** Süren (ve isteğe bağlı son 24 saatte kapanan) süreçler; amir panosu ve yönetim. */
  async list(opts: { open?: boolean; limit?: number } = {}, now = new Date()): Promise<DispatchView[]> {
    const rows = await this.db
      .select()
      .from(dispatch)
      .where(
        opts.open
          ? sql`${dispatch.status} NOT IN ('COMPLETED', 'CANCELLED')`
          : sql`${dispatch.notifiedAt} > ${new Date(now.getTime() - 30 * 86_400_000)}`,
      )
      .orderBy(desc(dispatch.notifiedAt))
      .limit(Math.min(opts.limit ?? 100, 500));
    return rows.map((r) => this.view(r, [], now));
  }

  family(v: DispatchView | null): FamilyDispatchView | null {
    return v ? { status: v.status, stages: v.stages, hospital: v.hospital } : null;
  }

  // ---- iç ----

  /**
   * 112'nin aranma nedeni: operatörün 112 kısayolunda seçtiği kod; yoksa bir adımda acil teyit edildiyse
   * EMERGENCY_CONFIRMED, zincir 112'ye kimseye ulaşılamadan geldiyse UNREACHABLE.
   */
  private async reasonOf(tx: Tx, eventId: string): Promise<DispatchReason> {
    const chosen = await this.chain.escalateReason(tx, eventId);
    if (chosen) return chosen;
    const [s] = await tx
      .select({ n: chainStep.n })
      .from(chainStep)
      .innerJoin(chainRun, eq(chainRun.id, chainStep.runId))
      .where(and(eq(chainRun.eventId, eventId), eq(chainStep.assessment, 'EMERGENCY')))
      .limit(1);
    return s ? 'EMERGENCY_CONFIRMED' : 'UNREACHABLE';
  }

  /** Betik hiç açılmadan 112 arandıysa söylenen yer: betikle aynı kural (location.ts). */
  private async placeOf(
    tx: Tx,
    ev: {
      protectedPersonId: string;
      location: unknown;
      createdAt: Date;
      sourceSignalIds: string[];
      sourceDeviceIds: string[];
    },
    at: Date,
  ): Promise<string | null> {
    const person = await personFacts(tx, ev.protectedPersonId, at);
    const { awayFromHomeM } = ladderOf((this.rules ?? staticRules(loadRulePack())).current());
    const loc = ev.location
      ? locationView(
          ev.location as RawLocation,
          await measuredAt(tx, { ...ev, createdAt: ev.createdAt.toISOString() }),
          person?.home ?? null,
          awayFromHomeM,
          at,
        )
      : null;
    return spokenPlace(loc, locationFirst(loc, awayFromHomeM), person);
  }

  private async typeOf(tx: Tx, eventId: string): Promise<EventType> {
    const [ev] = await tx.select({ type: event.type }).from(event).where(eq(event.id, eventId));
    return (ev?.type ?? 'SOS') as EventType;
  }

  /** "Hastanede" modu önerisi: hastaneye ulaşıldı, mod kapalı, önerilen süre dolmadı. */
  private async hospitalMode(v: DispatchView, now: Date): Promise<DispatchView['hospitalModeSuggestion']> {
    const at = v.status === 'CANCELLED' ? undefined : v.stages.AT_HOSPITAL;
    if (!at) return null;
    const until = new Date(Date.parse(at) + HOSPITAL_MODE_DAYS * 86_400_000);
    if (until <= now || (await personFacts(this.db, v.protectedPersonId, now))?.hold) return null;
    return { code: 'O-DISPATCH-HOSPITAL-MODE', kind: 'HOSPITAL', until: until.toISOString() };
  }

  /** Ekip vardı / süreç kapandı ya da yenisi yazılıyor: açık kalıcı O-DISPATCH-ESCALATE uyarıları çözülür. */
  private async settleEscalations(tx: Tx, eventId: string, now: Date): Promise<void> {
    await tx
      .update(supervisorAlert)
      .set({ resolvedAt: now })
      .where(
        and(
          eq(supervisorAlert.eventId, eventId),
          eq(supervisorAlert.code, 'O-DISPATCH-ESCALATE'),
          eq(supervisorAlert.persistent, true),
          isNull(supervisorAlert.resolvedAt),
        ),
      );
  }

  private async eventClosed(tx: Tx, eventId: string): Promise<boolean> {
    const [ev] = await tx.select({ state: event.state }).from(event).where(eq(event.id, eventId));
    return ev?.state === 'CLOSED';
  }

  /** Bu süreçte O-DISPATCH-ESCALATE'in ilk yayıldığı an; hiç yayılmadıysa null. */
  private async firstEscalation(tx: Tx, eventId: string): Promise<Date | null> {
    const [a] = await tx
      .select({ at: auditLog.at })
      .from(auditLog)
      .where(
        and(
          eq(auditLog.entityType, 'event'),
          eq(auditLog.entityId, eventId),
          eq(auditLog.action, 'dispatch.check'),
          sql`${auditLog.data} ->> 'alert' = 'O-DISPATCH-ESCALATE'`,
        ),
      )
      .orderBy(asc(auditLog.id))
      .limit(1);
    return a?.at ?? null;
  }

  private view(row: Row, timeline: (typeof dispatchUpdate.$inferSelect)[], now: Date): DispatchView {
    const stages: Partial<Record<DispatchStage, string>> = { NOTIFIED: row.notifiedAt.toISOString() };
    for (const [s, col] of Object.entries(STAGE_COLUMN)) {
      const v = row[col as keyof Row] as Date | null;
      if (v) stages[s as DispatchStage] = v.toISOString();
    }
    const arrival = row.onSceneAt ?? null;
    const arrivalMin = arrival ? Math.round((arrival.getTime() - row.notifiedAt.getTime()) / 6000) / 10 : null;
    const elapsedMin = ((arrival ?? now).getTime() - row.notifiedAt.getTime()) / 60_000;
    const status = row.status as DispatchStage;
    return {
      eventId: row.eventId,
      protectedPersonId: row.protectedPersonId,
      status,
      notifiedAt: row.notifiedAt.toISOString(),
      notifiedBy: row.notifiedBy,
      caseRef: row.caseRef,
      etaMin: row.etaMin,
      hospital: row.hospital,
      reason: row.reason,
      stages,
      arrivalMin,
      arrivalLate: status !== 'CANCELLED' && elapsedMin > arrivalSlaMin(),
      open: !TERMINAL.has(status),
      checks: row.checks,
      followUps: timeline.filter((t) => t.followUp).length,
      timeline: timeline.map((t) => ({
        status: t.status as DispatchStage,
        at: t.at.toISOString(),
        actorKind: t.actorKind,
        actorId: t.actorId,
        source: t.source as DispatchSource,
        note: t.note,
        followUp: t.followUp,
      })),
    };
  }

  private async notify(
    tx: Tx,
    protectedPersonId: string,
    eventId: string,
    code: string,
    vars: Record<string, string> | undefined,
    now: Date,
  ) {
    const payload: NotifyRequest = {
      code,
      audience: 'FAMILY',
      protectedPersonId,
      eventId,
      dedupeKey: `event:${eventId}:${code}`,
      ...(vars ? { vars } : {}),
    };
    await this.outbox.publish(
      TOPICS.notifyRequested,
      this.envelope(TOPICS.notifyRequested, protectedPersonId, payload, now),
      tx,
    );
  }

  private envelope<T>(topic: string, subject: string, payload: T, now = new Date()): KafkaEnvelope<T> {
    return {
      eventId: uuidv7(),
      type: topic,
      version: 1,
      occurredAt: now.toISOString(),
      countryCode: this.rules?.current().country ?? 'TR',
      subjectUserId: subject,
      payload,
    };
  }

  private async audit(
    tx: Db | Tx,
    actorKind: string,
    actorId: string | null,
    action: string,
    id: string,
    data: unknown,
  ) {
    await tx.insert(auditLog).values({ actorKind, actorId, action, entityType: 'event', entityId: id, data });
  }
}
