import { randomInt } from 'node:crypto';

import {
  BadRequestException,
  ConflictException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
  type OnModuleInit,
  Optional,
} from '@nestjs/common';
import {
  type DeviceRole,
  type EventState,
  type EventType,
  type FalseAlarm,
  type FalseAlarmCause,
  type KafkaEnvelope,
  type NotifyRequest,
  type Signal,
  type SupervisorAlert,
  TOPICS,
  type WelfareReason,
} from '@yanimda/contracts';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';

import { alarmDlq, signalSideEffectErrors } from '../../common/alarm-metrics';
import { bus } from '../../common/bus';
import { fail } from '../../common/catalog-error';
import { OutboxBus } from '../../common/outbox';
import { safeError, safeErrorDetail } from '../../common/safe-error';
import { raiseSupervisorAlert } from '../../common/supervisor-alert';
import { type TimerJob, type TimerKind, TIMERS, type Timers } from '../../common/timers/timers';
import { DB, type Db, type Tx } from '../../db/client';
import { auditLog } from '../../db/schema';
import { subscriptionProtection } from '../billing/subscription-protection';
import { familyNoticeFor } from '../notify/policy';
import { type DeviceFact, isAlarmWearable, type LadderAction, onHold, profileOf } from './coverage';
import { decide, type Notice } from './decide';
import { type ActorKind, type EventRecord, EventRepository, type TransitionRecord } from './event.repository';
import { assertTransition } from './event-state-machine';
import {
  answerAllowed,
  betterLocation,
  corroborates,
  corroborationPair,
  type FusedLocation,
  sameMoment,
} from './fusion';
import { isInWindow } from './night';
import { type CoverageUpdate, type ProtectionChange, ProtectionService } from './protection.service';
import {
  fusionOf,
  isLongLifeBattery,
  loadRulePack,
  type Rule,
  ruleFor,
  type RulePack,
  RULES,
  type RulesProvider,
  staticRules,
} from './rules.loader';
import { NEVER_SCREEN, SCREENING_NOTE, type ScreeningResult, type VoiceScreener } from './voice-screening';

export type { EventRecord, QueueItem } from './event.repository';

/** Olay kaynağı: sinyal, zamanlayıcı (follow-up) veya cihaz taraması. */
interface EventSource {
  protectedPersonId: string;
  sourceId: string;
  location?: FusedLocation | null;
  /** CREATED geçişinin notu (ör. T-071 eşik görüşmesi). */
  note?: string;
  /** Açık olay varsa ekleme, açma (düzenli arama: süren olaya karışmasın). */
  exclusive?: boolean;
  /** T-088: sinyali gönderen cihaz ve rolü, sunucunun aldığı an (doğrulama penceresi). */
  deviceId?: string;
  deviceRole?: DeviceRole;
  at?: string;
  /** T-088 + T-086: kişinin şu an şarjdaki cihazları (kapsama olguları) — şarjdaki cihazın düşmesi doğrulamaz. */
  chargingDeviceIds?: string[];
  /** T-087: YERİNDE KONTROL nedeni (denetim `event.welfare_raised`; konsol gösterir). */
  welfareReason?: WelfareReason;
  /** T-092 (S6.4): kuralın önceliği yerine (değer kuralı P2 / P3). */
  priority?: 1 | 2 | 3 | 4;
  /** T-092: P2 değer kombinasyonu aynı öncelikte kuyruğun başına. */
  headOfQueue?: boolean;
  /** T-102: alarmın cihazda verildiği an (alım anından ileri değilse). */
  signalAt?: string;
  /**
   * T-102: ham olay (işlenemeyen alarm, gelen arama, elle açma). Kapsama, ayar ve cihaz sorusu okunmaz; P1 ve
   * doğrudan kuyruk. Kişinin sorudaki olayına eklenirse soru kesilir.
   */
  direct?: boolean;
  /** T-102: cihaz soruyu kendisi sordu, cevap alamadı; sunucu ikinci kez beklemez. */
  asked?: boolean;
  /** T-102: pasif hizmetin olayı (düzenli arama); koruma kapalıyken açılmaz. */
  passive?: boolean;
  /** Cevapsız kalan ilk alarmın anahtarı (`payload.sourceSignalId`): kaynağı olduğu olayda yeni alarm sayılmaz. */
  continues?: string;
  /** Operatöre gösterilecek notlar (katalog kodu): olay açılırken ya da açık olaya eklenirken bir kez yazılır. */
  notes?: string[];
  /** `signalAt` gecikmiş görünüyor ama cihaz saatinin doğruluğu bilinmiyor (O-NOTE-CLOCK-UNSURE). */
  clockUnsure?: boolean;
}

/** Yan iş adı: sayaç etiketi, denetim ve yeniden hesap satırı. */
type SideStep =
  'applySignal' | 'settings' | 'recordPromptAnswer' | 'cancelledCheck' | 'fuseLocation' | 'onCoverageUpdate';

/** Kapsama değerlendirmesinin olay motorunu ilgilendiren kısmı (outbox'a yazılabilir). */
interface CoverageEffects {
  protectedPersonId: string;
  at: Date;
  hold: boolean;
  offBody: boolean;
  protection: Pick<ProtectionChange, 'protectedPersonId' | 'from' | 'to' | 'at'> | null;
  events: Exclude<LadderAction, { kind: 'notify' }>[];
}

/** `coverage.recompute` yükü: alarm işlenirken hata veren yan işler, alarmdan bağımsız yeniden denenir. */
interface CoverageRecompute {
  steps: SideStep[];
  signal?: Signal;
  coverage?: CoverageEffects;
}

const effectsOf = (u: CoverageUpdate): CoverageEffects => ({
  protectedPersonId: u.protectedPersonId,
  at: u.at,
  hold: u.hold,
  offBody: u.coverage.offBody,
  protection: u.protection && {
    protectedPersonId: u.protection.protectedPersonId,
    from: u.protection.from,
    to: u.protection.to,
    at: u.protection.at,
  },
  events: u.events,
});
/** JSON'dan dönen kayıtta tarihler metindir. */
const reviveEffects = (e: CoverageEffects): CoverageEffects => ({
  ...e,
  at: new Date(e.at),
  protection: e.protection && { ...e.protection, at: new Date(e.protection.at) },
  events: e.events.map((a) => (a.kind === 'welfare-event' ? { ...a, since: new Date(a.since) } : a)),
});

/** Ham olayın sonucu: yeni açıldıysa `created`, yoksa aynı kaynağın / kişinin var olan olayı. */
export interface RaisedEvent {
  eventId: string;
  created: boolean;
}

/** Bir transaction içindeki olay değişiklikleri; flush ile tek seferde yazılır. */
interface Uow {
  tx: Tx;
  ev: EventRecord;
  isNew: boolean;
  dirty: boolean;
  transitions: TransitionRecord[];
  publishes: { topic: string; payload: unknown }[];
  /** Commit'ten SONRA çalışacak işler (ör. zamanlayıcı iptali). */
  after: (() => Promise<void>)[];
}

/** Bekleme olayları: cihaz sorusu yok, kişinin bir şey yapması (saati takması) beklenir; süre dolunca operatör. */
const WAITING_TYPES = new Set<EventType>(['WATCH_OFF']);
/** Cihazdan "iyiyim" ile kapanmayan olaylar (soru cihaza değil, sesli ön elemeyle kişiye sorulur). */
const NOT_DEVICE_ANSWERABLE = new Set<EventType>([
  'WATCH_OFF',
  'COVERAGE_GAP',
  'WELFARE_CHECK',
  'HEART_ANOMALY',
  'SPO2_LOW',
]);
/**
 * T-092 (S6.4, S8.5): P3 değer olayında önce sesli ön eleme (V-VITAL-ASK), sonra merdiven. P2 kombinasyonları (düşük
 * nabız + hareketsiz, oksijen + yüksek nabız) ve kuyruğun başına alınanlar ön elemeyi atlar.
 */
const VITAL_SCREENED = new Set<EventType>(['HEART_ANOMALY', 'SPO2_LOW']);
/**
 * S4.10 "hastanede / seyahatte" modunda açılmayan olaylar: kapsama uyarıları (KAPSAMA BOŞLUĞU, YERİNDE KONTROL ve
 * eski nedenleri). SOS, düşme ve hareketsizlik her zaman çalışır.
 */
const HOLD_SUPPRESSED = new Set<EventType>([
  'WATCH_OFF',
  'BATTERY_LOW',
  'BATTERY_DEAD',
  'CONNECTION_LOST',
  'COVERAGE_GAP',
  'WELFARE_CHECK',
]);
/** T-087 (S5.4): YERİNDE KONTROL bu (alarm olmayan) açık olaylara gelirse olayı ona yükseltir (P2). */
const WELFARE_UPGRADABLE = new Set<EventType>([
  'COVERAGE_GAP',
  'WATCH_OFF',
  'BATTERY_DEAD',
  'CONNECTION_LOST',
  'CALLBACK',
  'FOLLOW_UP',
]);
/** Erken iptalden sonra saatin cevapsız FALL'u bu süre içinde yeni olay açmaz (alreadyCancelledFall). */
const CANCELLED_FALL_WINDOW_MS = 5 * 60_000;
/** Operatör sorusuna cevapta cihaz ile sunucu saati arasında kabul edilen fark. */
const ANSWER_CLOCK_SLACK_MS = 2 * 60_000;
/** Bundan büyük sabit sapma cihaz saatinin kaymasıdır (ağ gecikmesi değil). */
const CLOCK_SKEW_MS = 2 * 60_000;
/** Alarm, saat sapması sorgusunu en çok bu kadar bekler; sonra cihazın bildirdiği anla açılır. */
const CLOCK_LAG_TIMEOUT_MS = 500;
/** Gerçek alarm türleri: alarm olmayan açık olaya gelirse olayı yükseltir (attachToOpen). */
const ALARM_TYPES = new Set<EventType>(['SOS', 'FALL', 'INACTIVITY']);
/** T-102: yan iş hatası bu sinyalleri düşürmez (alarm ve alarmın cevabı). */
const CRITICAL_SIGNALS = new Set<Signal['kind']>(['SOS', 'FALL', 'INACTIVITY', 'CANCEL', 'OK']);
/**
 * T-102 (docs/decisions/2026-12-25-koruma-cizgisi.md): pasif izlemenin olayları; koruma kapalıyken (askı, iptal)
 * açılmaz. SOS, düşme, gelen arama, test ve kişinin istediği geri arama bu kapıdan geçmez.
 */
const PASSIVE_TYPES = new Set<EventType>([
  'WATCH_OFF',
  'BATTERY_LOW',
  'BATTERY_DEAD',
  'CONNECTION_LOST',
  'COVERAGE_GAP',
  'WELFARE_CHECK',
  'INACTIVITY',
  'HEART_ANOMALY',
  'SPO2_LOW',
  'ROUTINE_DEVIATION',
]);
/** Saat hatırlatması gönderildi (denetim eylemi): iş ya da tarama ikinci kez göndermez. */
const WATCH_REMINDED = 'event.watch_off_reminded';
/** Tarama, zamanlayıcının kendi yedeğine (15 sn) bu kadar öncelik tanır. */
const TIMER_GRACE_MS = 2 * 60_000;
/** Olay başına tutulan en çok sistem notu. */
const MAX_NOTES = 20;
/** Sahipsiz "iyi" teyitli olayda amir uyarısı aralığı (30 dk; tarama sapması payıyla). */
const OK_LOST_REPEAT_MS = 30 * 60_000 - 5_000;
/** T-102: sahipsiz 112 olayında amir uyarısı aralığı (60 sn; tarama sapması payıyla). */
const LOCK_LOST_REPEAT_MS = 55_000;
/** Karar verilmiş, yalnız kapatılmayı bekleyen durumlar: yeni tespit bunlara eklenmez, yeni olay açar. */
const SUPERSEDABLE = new Set<EventState>(['CONFIRMED_OK', 'CANCELLED_BY_USER']);
const WAIT_TIMERS: TimerKind[] = [
  'prompt-expire',
  'silent-ask-expire',
  'learning-ask-expire',
  'watch-off-remind',
  'watch-off-operator',
  'voice-screen-expire',
];

/** Kapsama geri gelince sistemin KAPSAMA BOŞLUĞU'nu kapatma gerekçesi ("kişiye ulaşıldı" sayılmaz). */
const COVERAGE_BACK = 'kapsama geri geldi';
/** S4.10 kronik boşluk takibinin (FOLLOW_UP) açılış notu; konsol O-UI-FOLLOWUP-COVERAGE_CHRONIC. */
const CHRONIC_NOTE = 'COVERAGE_CHRONIC';
/** S4.10 hold açılınca kapanan kapsama olaylarının gerekçesi. */
const HOLD_NOTE = 'hastanede / seyahatte modu';

/** Operatörün elindeki durumlar (kilit, kapatma, zincir). */
export const OPERATOR_STATES = new Set<EventState>([
  'OPERATOR_ASSIGNED',
  'CONTACT_CHAIN',
  'CONFIRMED_OK',
  'CONFIRMED_EMERGENCY',
  'DISPATCH',
]);
export const DEFAULT_FOLLOW_UP_HOURS = 24;
/** T-063: aynı kişi için iki test arası en az. */
export const TEST_COOLDOWN_MS = 10 * 60_000;
export const MAX_FOLLOW_UP_HOURS = 168;
const CLOSE_OUTCOMES = new Set(['OK', 'EMERGENCY', 'FALSE_ALARM', 'TEST', 'UNREACHABLE']);
/** "Kişi iyi" anlamına gelen kapanışlar: gerçek P1/P2'de kişiyle konuşulmadıysa gerekçe ister (T-102). */
const GOOD_OUTCOMES = new Set(['OK', 'FALSE_ALARM']);
/**
 * Acil teyidi verilmiş olay: kuyruğa dönüp yeniden üstlenilse de teyit geçerlidir (112 adımı kaybolmaz) ve sistem
 * olayı kendiliğinden kapatmaz (saat takıldı, kapsama döndü, hastane modu, pencere doldu).
 */
export const emergencyConfirmed = (ev: EventRecord) => ev.transitions.some((t) => t.to === 'CONFIRMED_EMERGENCY');
/** Kişi otomatik aramada yardım istedi (T-102): türü ne olursa olsun olay SOS gibi ele alınır. */
const HELP_NOTE = 'O-NOTE-HELP-ASKED';
const CLOCK_UNSURE_NOTE = 'O-NOTE-CLOCK-UNSURE';
const helpAsked = (ev: EventRecord) => ev.notes.some((n) => n.code === HELP_NOTE);
/** Sistemin kendiliğinden kapatamayacağı olay: karar operatörün. */
const operatorOnly = (ev: EventRecord) => emergencyConfirmed(ev) || helpAsked(ev);
/**
 * D-04 operatör kilidi süresi; her operatör isteği ve konsolun kalp atışı (15 sn) uzatır. P1/P2'de kısa (90 sn):
 * bilgisayarı çöken operatörün SOS'u, 112 son sınırından (180 sn) önce kuyruğa dönmeli (T-101). Diğerleri 300 sn.
 */
export const operatorLockMs = (priority: number) =>
  Number(priority <= 2 ? (process.env.OPERATOR_LOCK_URGENT_SEC ?? 90) : (process.env.OPERATOR_LOCK_SEC ?? 300)) * 1000;

/** EventService.operate içinde zincir modülüne verilen işlem bağlamı (aynı transaction). */
export interface OperatorCtx {
  ev: EventRecord;
  tx: Tx;
  now: Date;
  rule: Rule | undefined;
  rulesVersion: number;
  transition(to: EventState, note?: string): void;
  publish(topic: string, payload: unknown): void;
  /** Kapat; followUpAfterHours: takip araması (EMERGENCY'de zorunlu, verilmezse kural varsayılanı). */
  finish(outcome: string, note?: string, followUpAfterHours?: number, notified112?: boolean): Promise<void>;
}

/**
 * Cihazdaki basış anı (sunucu saatiyle). `lagMs`: cihazın önceki gönderimlerindeki en kısa gecikme; belirginse gecikme
 * değil saat kaymasıdır (geri kalmışta artı, ileride eksi) ve düşülür. Kayma bilinmiyorsa alım anından ileri olan
 * an bilinmiyor sayılır (yanlış "x dk önce" göstermesin).
 */
function signalAtOf(s: Signal, lagMs: number | null = null): string | undefined {
  const received = s.receivedAt ? Date.parse(s.receivedAt) : Date.now();
  const at = Date.parse(s.occurredAt);
  if (!Number.isFinite(at)) return undefined;
  if (lagMs !== null && Math.abs(lagMs) > CLOCK_SKEW_MS) return new Date(Math.min(at + lagMs, received)).toISOString();
  return at > received ? undefined : new Date(at).toISOString();
}

/**
 * Cihaz soruyu kendisi sordu ve cevap alamadı. Düşmede `payload.unconfirmed` (saat ilk FALL'u hemen, cevapsız kalınca
 * bunu gönderir), hareketsizlikte `payload.unanswered`. Alan yoksa sunucu kendisi sorar.
 */
const askedOnDevice = (s: Signal): boolean =>
  (s.kind === 'FALL' && s.payload?.unconfirmed === true) || (s.kind === 'INACTIVITY' && s.payload?.unanswered === true);

/** Sinyalin sunucuya ulaştığı an. */
const receivedMs = (s: Signal): number => Date.parse(s.receivedAt ?? '') || Date.now();
/** Son cihaz sorusunun açıldığı an. */
const promptedAt = (ev: EventRecord): string | undefined =>
  [...ev.transitions].reverse().find((t) => t.to === 'DEVICE_PROMPT')?.at;
const payloadText = (s: Signal, key: string): string | undefined =>
  typeof s.payload?.[key] === 'string' ? s.payload[key] : undefined;
/** Sinyalin konumu, ölçüm anıyla (betterLocation tazeliği buna bakar). */
const locationOf = (s: Signal): FusedLocation | undefined =>
  s.location ? { ...s.location, at: s.occurredAt } : undefined;

const pgCode = (e: unknown) =>
  (e as { code?: string; cause?: { code?: string } })?.cause?.code ?? (e as { code?: string })?.code;

/**
 * D-02 olay üretimi (T-012: kural paketi + karar tablosu), D-03/D-04 kuyruk, D-09 zamanlayıcılar,
 * D-10 geçiş kaydı (T-011b).
 *
 * Kalıcılık: olay event.event'te, geçişler event.transition'da. Her işlem tek transaction'da:
 * olay satırı FOR UPDATE kilitlenir → durum değişir → geçiş + audit.log + outbox (event.*) yazılır → commit.
 * Zamanlayıcılar commit'ten SONRA kurulur ve iptal edilir: Redis yavaşsa olay satırının kilidi beklemez. Commit ile
 * kurulum arasında çöken süreci periyodik tarama telafi eder (soru/bekleme: device_prompt_until; takip araması ve saat
 * hatırlatması: recoverFollowUps, recoverWatchReminders).
 * Periyodik tarama: süresi geçmiş cihaz sorusu/bekleme → operatör; kapsama (T-085/T-086): gece, susan cihaz, şarj
 * boşluğu ve "kapsama yok" zamanlayıcıları → KAPSAMA BOŞLUĞU (eski BATTERY_DEAD / CONNECTION_LOST taraması yerine).
 */
@Injectable()
export class EventService implements OnModuleInit, OnApplicationBootstrap, OnModuleDestroy {
  private readonly log = new Logger('EventService');
  private readonly rules: RulesProvider;
  private readonly repo: EventRepository;
  private readonly protection: ProtectionService;
  private sweepTimer?: NodeJS.Timeout;
  private unsubscribe: (() => void)[] = [];

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(OutboxBus) private readonly outbox: OutboxBus,
    @Inject(TIMERS) private readonly timers: Timers,
    @Optional() @Inject(RULES) rules?: RulesProvider | RulePack,
  ) {
    this.rules = rules && 'current' in rules ? rules : staticRules((rules as RulePack | undefined) ?? loadRulePack());
    this.repo = new EventRepository(db);
    this.protection = new ProtectionService(db, outbox, this.rules);
  }

  private get pack(): RulePack {
    return this.rules.current();
  }

  onModuleInit() {
    this.unsubscribe = [
      bus.subscribe<Signal>(TOPICS.signalReceived, (e) => this.onSignal(e)),
      bus.subscribe<Signal>(TOPICS.signalDead, (e) => this.onDeadAlarm(e.payload)),
      bus.subscribe<CoverageRecompute>(TOPICS.coverageRecompute, (e) => this.onRecompute(e.payload)),
    ];
    this.registerTimerHandlers();
  }

  onApplicationBootstrap() {
    const every = Number(process.env.EVENT_SWEEP_MS ?? 30_000);
    if (every > 0) {
      const tick = () =>
        Promise.all([
          this.recoverOverdue(),
          this.sweepProtection(),
          this.releaseExpiredLocks(),
          this.recoverFollowUps(),
          this.recoverWatchReminders(),
        ])
          .catch((e) => this.log.error(`Tarama başarısız: ${safeError(e)}`))
          .finally(() => (this.sweepTimer = setTimeout(tick, every)));
      void tick();
    }
  }

  onModuleDestroy() {
    clearTimeout(this.sweepTimer);
    this.unsubscribe.forEach((u) => u());
  }

  // ---- Okuma ----
  /** Kişiyle görüşüldü mü (kapanış denetimiyle aynı sorgu). */
  personReached(id: string, q: Db | Tx = this.db): Promise<boolean> {
    return this.repo.reachedPerson(q, id);
  }

  async get(id: string): Promise<EventRecord> {
    const ev = await this.repo.get(id);
    if (!ev) throw fail(NotFoundException, 'O-ERR-EVENT-NOT-FOUND');
    return ev;
  }
  queue(): Promise<EventRecord[]> {
    return this.repo.queue();
  }
  all(): Promise<EventRecord[]> {
    return this.repo.all();
  }
  queuePage(page: { limit: number; offset: number }) {
    return this.repo.queuePage(page);
  }
  queueItem(id: string) {
    return this.repo.queueItem(id);
  }

  /**
   * E-02 amir: üstlenmeyi geri al (olay kuyruğa döner, zincir kaldığı yerden sürer). 112 aranmadan bırakılan acil
   * teyitli olay kuyruğun başına döner (T-102). CONFIRMED_OK ve DISPATCH kuyruğa dönemez: operatörsüz bırakılır, başka
   * operatör üstlenince devralır.
   */
  async unclaim(id: string, supervisorId: string, reason?: string): Promise<EventRecord> {
    const ev = await this.withEvent(id, async (u) => {
      if (!OPERATOR_STATES.has(u.ev.state)) throw fail(ConflictException, 'O-ERR-UNDO-STATE');
      const previous = u.ev.operatorId ?? null;
      u.ev.operatorId = undefined;
      u.ev.lockUntil = undefined;
      u.dirty = true;
      if (!(await this.requeue(u, 'OPERATOR', supervisorId, reason ?? 'amir geri aldı'))) {
        // Teyitli olay kuyruğa dönemez (durum makinesi); operatörsüz bırakılır, ilk üstlenen devralır.
        await this.repo.insertAudit(u.tx, {
          actorKind: 'OPERATOR',
          actorId: supervisorId,
          action: 'event.released',
          entityId: u.ev.id,
          data: { from: previous, state: u.ev.state },
        });
        u.publishes.push({
          topic: TOPICS.eventUpdated,
          payload: { eventId: u.ev.id, operatorId: null, previousOperatorId: previous, reason: 'RELEASED' },
        });
      }
      return u.ev;
    });
    if (!ev) throw fail(NotFoundException, 'O-ERR-EVENT-NOT-FOUND');
    return ev;
  }

  // ---- D-09 zamanlayıcı işleyicileri: GÜNCEL durumu kilitli okur, beklenen durumda değilse no-op ----
  private registerTimerHandlers() {
    const expire = (note: string) => async (job: TimerJob) => {
      const found = await this.withEvent(job.eventId, async (u) => {
        if (this.waitOver(u.ev, job)) this.escalate(u, note);
      });
      if (found === null) this.log.warn(`Zamanlayıcı: olay bulunamadı ${job.eventId}`);
    };
    this.timers.on('prompt-expire', expire('cevap yok'));
    this.timers.on('silent-ask-expire', (job) => this.onSilentAskExpired(job));
    this.timers.on('learning-ask-expire', this.screenOrEscalate('2. sessiz soru cevapsız'));
    this.timers.on('watch-off-operator', this.screenOrEscalate('saat takılmadı'));
    this.timers.on('voice-screen-expire', async ({ eventId }) => {
      await this.resolveScreening(eventId, { status: 'NO_ANSWER', reason: 'TIMEOUT' }, { hangup: true });
    });
    this.timers.on('watch-off-remind', async ({ eventId }) => {
      await this.remindWatchOff(eventId);
    });
    this.timers.on('follow-up', async ({ eventId }) => {
      await this.openFollowUp(eventId);
    });
  }

  /**
   * Bekleme işi hâlâ geçerli mi: olay soruda / beklemede ve o sırada başka bir süre işlemiyor. Yerel yedek ya da BullMQ
   * aynı işi ikinci kez çalıştırabilir; bu arada yeni bir soru sorulmuş, ön eleme başlamış ya da bekleme uzamışsa eski
   * iş onu erken bitirmemeli (her sürenin kendi işi ve taraması vardır). Süresi dolmuş olayda ve bitiş anı taşımayan
   * işte (önceki sürüm) iş geçerlidir: şüphede alarm susmaz.
   */
  private waitOver(ev: EventRecord, job: TimerJob): boolean {
    if (ev.state !== 'DEVICE_PROMPT') return false;
    const until = job.data?.until;
    return (
      !until ||
      !ev.devicePromptUntil ||
      until === ev.devicePromptUntil ||
      Date.parse(ev.devicePromptUntil) <= Date.now()
    );
  }

  /** Bekleme işini commit'ten sonra kurar; `until`: işin ait olduğu süre (waitOver). */
  private waitTimer(u: Uow, kind: TimerKind, ms: number) {
    const { id, devicePromptUntil: until } = u.ev;
    u.after.push(() => this.timers.schedule(id, kind, ms, { until }));
  }

  /** Saat çıkarıldı hatırlatması; olay başına bir kez. Gönderildiyse true. */
  private async remindWatchOff(eventId: string): Promise<boolean> {
    const sent = await this.withEvent(eventId, async (u) => {
      if (u.ev.state !== 'DEVICE_PROMPT' || (await this.repo.audited(u.tx, u.ev.id, WATCH_REMINDED))) return false;
      await this.notify(u.tx, u.ev.protectedPersonId, [{ code: 'P-WATCH-OFF-2H', audience: 'ELDER' }], {
        dedupeBase: `watch-off-remind:${u.ev.id}`,
        eventId: u.ev.id,
      });
      await this.repo.insertAudit(u.tx, { actorKind: 'SYSTEM', action: WATCH_REMINDED, entityId: u.ev.id });
      return true;
    });
    return sent === true;
  }

  /** Planlı takip araması: kaynak olay başına bir FOLLOW_UP (`follow-up:<id>` kaynağı). Açıldıysa true. */
  private async openFollowUp(eventId: string): Promise<boolean> {
    const src = await this.repo.get(eventId);
    if (!src) {
      this.log.warn(`Takip: kaynak olay bulunamadı ${eventId}`);
      return false;
    }
    if (src.state !== 'CLOSED' || src.isTest) return false; // test olayı gerçek takip doğurmaz (T-063)
    return this.create('FOLLOW_UP', {
      protectedPersonId: src.protectedPersonId,
      sourceId: `follow-up:${eventId}`,
      location: src.location,
    });
  }

  /**
   * Tarama: planlanmış (event.follow_up_planned) ama vadesi geçtiği hâlde açılmamış takip aramaları. Redis verisi
   * silinmiş ya da süreç commit ile kurulum arasında çökmüşse iş kaybolur, plan denetim kaydında durur.
   */
  async recoverFollowUps(now = new Date()): Promise<number> {
    let n = 0;
    for (const id of await this.repo.overdueFollowUps(now)) if (await this.openFollowUp(id)) n++;
    if (n) this.log.warn(`Tarama: ${n} gecikmiş takip araması açıldı`);
    return n;
  }

  /** Tarama: hatırlatma vakti geçmiş, hatırlatılmamış "saat çıkarıldı" beklemeleri. */
  async recoverWatchReminders(now = new Date()): Promise<number> {
    const min = ruleFor(this.pack, 'WATCH_OFF')?.remindAfterMin;
    if (!min) return 0;
    let n = 0;
    for (const id of await this.repo.unremindedWatchOff(new Date(now.getTime() - min * 60_000 - TIMER_GRACE_MS)))
      if (await this.remindWatchOff(id)) n++;
    return n;
  }

  /**
   * Sessiz soru cevapsız. D-06 (T-070): kişi öğrenme modundaysa ve kural `learningMode.extraSilentAsks` veriyorsa
   * operatöre düşmeden önce bir kez daha sessizce sorulur (cihaza PROMPT, kuralın tts kodu; T-090); o da
   * cevapsızsa yükseltilir. SOS/FALL'da sessiz soru yoktur, değişmez. Yükseltmeden önce otomatik sesli ön eleme
   * (T-072, `screenOrEscalate`).
   */
  private async onSilentAskExpired(job: TimerJob) {
    const pack = this.pack;
    const found = await this.withEvent(job.eventId, async (u) => {
      if (!this.waitOver(u.ev, job)) return;
      const rule = ruleFor(pack, u.ev.type);
      const extra = rule?.learningMode?.extraSilentAsks ?? 0;
      const now = new Date();
      if (extra > 0 && rule?.devicePrompt?.silent && (await this.inLearningMode(u.tx, u.ev.protectedPersonId, now))) {
        const win = (rule.devicePrompt.windowSec ?? 60) * 1000;
        u.ev.devicePromptUntil = new Date(now.getTime() + win).toISOString();
        u.dirty = true;
        await this.repo.insertAudit(u.tx, {
          actorKind: 'SYSTEM',
          action: 'event.prompt_repeated',
          entityId: u.ev.id,
          data: { reason: 'LEARNING_MODE', ask: 2, windowSec: win / 1000 },
        });
        u.publishes.push({
          topic: TOPICS.eventUpdated,
          payload: { eventId: u.ev.id, devicePromptUntil: u.ev.devicePromptUntil, reason: 'LEARNING_MODE_REASK' },
        });
        // T-090: soru cihaza PROMPT olarak gider (DevicePromptService, LEARNING_MODE_REASK güncellemesiyle yeni bitiş).
        this.waitTimer(u, 'learning-ask-expire', win);
        return;
      }
      if (!(await this.startScreening(u))) this.escalate(u, 'cevap yok');
    });
    if (found === null) this.log.warn(`Zamanlayıcı: olay bulunamadı ${job.eventId}`);
  }

  // ---- T-072 (D-12) otomatik sesli ön eleme ----

  private screener: VoiceScreener | null = null;
  /** ScreeningModule bağlar (döngüsel bağımlılık yerine port). */
  useScreener(s: VoiceScreener) {
    this.screener = s;
  }

  /** Bekleme/soru cevapsız: ön eleme başlatılabiliyorsa başlat, yoksa yükselt. */
  private screenOrEscalate(note: string) {
    return async (job: TimerJob) => {
      const found = await this.withEvent(job.eventId, async (u) => {
        if (this.waitOver(u.ev, job) && !(await this.startScreening(u))) this.escalate(u, note);
      });
      if (found === null) this.log.warn(`Zamanlayıcı: olay bulunamadı ${job.eventId}`);
    };
  }

  /**
   * Kural `autoVoiceScreening` açıksa (asla SOS/FALL) ön eleme satırı aynı transaction'da yazılır, olay cihaz
   * sorusunda kalır ve süresi ön eleme süresine uzar (tarama güvenlik ağı), commit'ten sonra süre zamanlayıcısı
   * kurulur, ardından arama başlar. Başladıysa true.
   */
  private async startScreening(u: Uow): Promise<boolean> {
    const rule = ruleFor(this.pack, u.ev.type);
    if (!this.screener || !rule?.autoVoiceScreening?.enabled || NEVER_SCREEN.has(u.ev.type)) return false;
    const s = await this.screener.prepare(u.tx, {
      eventId: u.ev.id,
      protectedPersonId: u.ev.protectedPersonId,
      type: u.ev.type,
      rule,
    });
    if (!s) return false;
    if (!s.fresh) return true; // süren ön eleme (zamanlayıcının tekrar teslimi)
    const ms = s.timeoutSec * 1000;
    u.ev.devicePromptUntil = new Date(Date.now() + ms).toISOString();
    u.dirty = true;
    await this.repo.insertAudit(u.tx, {
      actorKind: 'SYSTEM',
      action: 'event.voice_screening_started',
      entityId: u.ev.id,
      data: { timeoutSec: s.timeoutSec },
    });
    u.publishes.push({
      topic: TOPICS.eventUpdated,
      payload: { eventId: u.ev.id, devicePromptUntil: u.ev.devicePromptUntil, reason: 'VOICE_SCREENING' },
    });
    this.waitTimer(u, 'voice-screen-expire', ms);
    const screener = this.screener;
    u.after.push(() => screener.dial(u.ev.id));
    return true;
  }

  /**
   * Ön eleme sonucu (webhook, süre, arama hatası). İlk sonuç kazanır ve her durumda kaydedilir; olay hâlâ cihaz
   * sorusundaysa OK → kullanıcı adına SYSTEM kapatır (sonuç OK; yanlış alarm sayılmaz), diğerleri → kuyruk.
   * OK sonucu öğrenme modunda (ilk ay) kural oranıyla operatör örneklemine (CALLBACK P4) alınır. Uygulandıysa true.
   */
  async resolveScreening(eventId: string, r: ScreeningResult, opts: { hangup?: boolean } = {}): Promise<boolean> {
    const screener = this.screener;
    if (!screener) return false;
    const pack = this.pack;
    const applied = await this.withEvent(eventId, async (u) => {
      const live = u.ev.state === 'DEVICE_PROMPT';
      const rate = ruleFor(pack, u.ev.type)?.autoVoiceScreening?.operatorSampleRate ?? 0;
      const sampled =
        live &&
        r.status === 'OK' &&
        rate > 0 &&
        randomInt(1_000_000) < rate * 1_000_000 && // örnekleme (güvenlik değil); proje kuralı Math.random'ı yasaklar
        (await this.inLearningMode(u.tx, u.ev.protectedPersonId, new Date()));
      const first = await screener.finish(u.tx, eventId, r, sampled);
      // Süre dolduktan ya da olay başka yoldan ilerledikten sonra gelse de "yardım" kaybolmaz.
      if (r.status === 'HELP' && (first || !live)) await this.markHelpAsked(u);
      if (!first) return false;
      u.after.push(() => this.timers.cancel(eventId, 'voice-screen-expire'));
      if (opts.hangup) u.after.push(() => screener.hangup(eventId));
      if (!live) return true; // olay başka yoldan ilerledi; sonuç yalnız kayıtlı
      if (r.status === 'OK' && WAITING_TYPES.has(u.ev.type)) {
        // İnceleme bulgusu 7: "iyiyim" saatin takıldığı anlamına gelmez. Olay kapanmaz: kişiye hatırlatma gider,
        // bekleme bir kez uzar (remindAfterMin); saat takılınca (ON_BODY) kendiliğinden kapanır, yoksa ikinci ön
        // eleme yapılmaz (olay başına bir) → operatör.
        const rule = ruleFor(pack, u.ev.type);
        const ms = (rule?.remindAfterMin ?? 120) * 60_000;
        u.ev.devicePromptUntil = new Date(Date.now() + ms).toISOString();
        u.dirty = true;
        await this.repo.insertAudit(u.tx, {
          actorKind: 'SYSTEM',
          action: 'event.wait_extended',
          entityId: u.ev.id,
          data: { reason: 'VOICE_SCREENING_OK', minutes: ms / 60_000 },
        });
        u.publishes.push({
          topic: TOPICS.eventUpdated,
          payload: { eventId: u.ev.id, devicePromptUntil: u.ev.devicePromptUntil, reason: 'SCREENING_OK_WAIT' },
        });
        await this.notify(u.tx, u.ev.protectedPersonId, [{ code: 'P-WATCH-OFF-2H', audience: 'ELDER' }], {
          dedupeBase: `watch-off-screen-ok:${u.ev.id}`,
          eventId: u.ev.id,
        });
        this.waitTimer(u, 'watch-off-operator', ms);
      } else if (r.status === 'OK') {
        this.transition(u, 'CANCELLED_BY_USER', 'SYSTEM', undefined, `${SCREENING_NOTE.OK} (${r.input ?? '-'})`);
        this.close(u, 'OK', 'sesli ön eleme', 'SYSTEM');
        u.after.push(() => this.cancelWaitTimers(eventId));
        if (sampled)
          u.after.push(async () => {
            await this.raiseCallback(
              u.ev.protectedPersonId,
              `voice-screen-sample:${eventId}`,
              'sesli ön eleme örneklemesi',
            );
          });
      } else this.escalate(u, SCREENING_NOTE[r.status]);
      return true;
    });
    if (applied === null) this.log.warn(`Ön eleme: olay bulunamadı ${eventId}`);
    return !!applied;
  }

  /**
   * T-102: kişi otomatik aramada yardım istedi. Tür değişmez (aramanın nedeni görünür kalsın), öncelik P1 olur, olay
   * kuyruğun başına geçer ve 112 süresi SOS'unki gibi işler (rules.loader call112DeadlineSecOf). Olay cihaz
   * sorusundaysa çağıran yükseltir ve saat o an başlar; kuyruktaysa ya da operatördeyse saat şimdi başlar ve aileye acil
   * bildirim burada planlanır (kuyruğa girişteki bildirim yardım istendiğini bilmiyordu).
   */
  private async markHelpAsked(u: Uow) {
    if (u.ev.isTest || helpAsked(u.ev) || u.ev.state === 'CLOSED') return;
    this.note(u, HELP_NOTE);
    u.ev.headOfQueue = true;
    if (u.ev.priority <= 1) {
      // SOS / düşme saati zaten işliyor, aile haberdar; yalnız konsol uyarılır (öncelik değişmediği için ayrıca).
      u.publishes.push({
        topic: TOPICS.eventUpdated,
        payload: { eventId: u.ev.id, priority: u.ev.priority, reason: 'HELP_ASKED' },
      });
      return;
    }
    await this.raisePriority(u, 1, 'HELP_ASKED');
    if (u.ev.state === 'DEVICE_PROMPT') return;
    u.ev.escalatedAt = new Date().toISOString();
    const code = familyNoticeFor(
      { id: u.ev.id, type: u.ev.type, isTest: false, confirmedOutcome: null, helpAsked: true },
      { to: 'OPERATOR_QUEUE' },
    );
    if (code)
      await this.notify(u.tx, u.ev.protectedPersonId, [{ code, audience: 'FAMILY' }], {
        dedupeBase: `event:${u.ev.id}`,
        eventId: u.ev.id,
      });
  }

  private async inLearningMode(tx: Tx, protectedPersonId: string, now: Date): Promise<boolean> {
    const until = (await this.protection.settingsOf(protectedPersonId, tx)).learningModeUntil;
    return !!until && until > now;
  }

  /**
   * Sistem geri çekmesi (denetim bulgu 7a): henüz operatöre geçmemiş (CREATED / DEVICE_PROMPT / OPERATOR_QUEUE) ALARM
   * OLMAYAN olayı kapatır — ör. penceresi dolan düzenli arama geri araması kuyrukta kalıp sonraki tespitleri yutmasın.
   * Gerçek alarma yükseltilmiş, operatördeki, acil teyidi verilmiş ya da kişinin yardım istediği olaya dokunmaz (false).
   */
  async closeBySystem(id: string, outcome: string, reason: string): Promise<boolean> {
    const r = await this.withEvent(id, async (u) => {
      if (ALARM_TYPES.has(u.ev.type) || operatorOnly(u.ev)) return false;
      if (u.ev.state === 'DEVICE_PROMPT') this.transition(u, 'CANCELLED_BY_USER', 'SYSTEM', undefined, reason);
      else if (u.ev.state !== 'CREATED' && u.ev.state !== 'OPERATOR_QUEUE') return false;
      this.close(u, outcome, reason, 'SYSTEM');
      u.after.push(() => this.cancelWaitTimers(u.ev.id));
      return true;
    });
    return r === true;
  }

  // ---- T-102 ham olaylar: kapsama ve ayar okunmaz, P1, doğrudan kuyruk ----

  /** İşlenemeyen alarm (outbox DLQ). Aynı sinyal ikinci kez gelirse yeni olay açılmaz. */
  raiseRaw(personId: string, type: 'SOS' | 'FALL', sourceId: string, note: string): Promise<RaisedEvent> {
    return this.raiseDirect(type, { protectedPersonId: personId, sourceId, note });
  }

  /**
   * Kişinin kendisi (telefonu ya da saati) aradı: SOS olayı. Arama düşse de olay kuyrukta kalır. Kişinin kuyruktaki /
   * sorudaki olayı varsa arama ona eklenir ve olay SOS önceliğine çıkar.
   */
  raiseInbound(personId: string, sourceId: string, note: string): Promise<RaisedEvent> {
    return this.raiseDirect('SOS', { protectedPersonId: personId, sourceId, note });
  }

  /**
   * Operatör, telefonda konuştuğu kişi için olayı elle açar (P1, doğrudan kuyruk). Kişinin açık olayı varsa ona eklenir.
   * `note` operatörün gerekçesidir (olay geçişinde kalır; denetime yazılmaz).
   */
  raiseManual(personId: string, type: 'SOS' | 'FALL', sourceId: string, note: string): Promise<RaisedEvent> {
    return this.raiseDirect(type, { protectedPersonId: personId, sourceId, note });
  }

  /**
   * Kişiyle telefonda konuşan operatör olayı alabilsin: olay başka operatöre teklif edilmiş ve henüz kabul edilmemişse
   * teklif geri çekilir, olay kuyruğa döner (amir uyarısı ve mola yok; teklif edilen operatörün kusuru değil). Kabul
   * edilmiş olaya dokunulmaz.
   */
  async withdrawOffer(id: string, operatorId: string, now = new Date()): Promise<boolean> {
    const r = await this.withEvent(id, async (u) => {
      if (u.ev.state !== 'OPERATOR_ASSIGNED' || u.ev.operatorId === operatorId) return false;
      if (!(await this.repo.withdrawAssignment(u.tx, id, now))) return false;
      u.ev.operatorId = undefined;
      u.ev.lockUntil = undefined;
      u.dirty = true;
      await this.requeue(u, 'SYSTEM', undefined, 'kişi başka operatörle telefonda');
      return true;
    });
    return r === true;
  }

  private async raiseDirect(type: 'SOS' | 'FALL', s: EventSource): Promise<RaisedEvent> {
    const created = await this.create(type, { ...s, direct: true });
    const eventId = await this.repo.idBySource(s.sourceId, s.protectedPersonId);
    if (!eventId) throw new Error('Ham olay açılamadı');
    return { eventId, created };
  }

  /** Outbox işçisi SOS / düşme sinyalini işleyemedi: ham olay. Hata fırlatırsa işçi satırı elinde tutar. */
  private async onDeadAlarm(s: Signal) {
    if (s.kind !== 'SOS' && s.kind !== 'FALL') return;
    await this.raiseDirect(s.kind, {
      protectedPersonId: s.protectedPersonId,
      sourceId: s.idempotencyKey,
      note: 'işlenemeyen alarm',
      location: locationOf(s),
      deviceId: s.deviceId,
      ...(await this.pressedAt(s)),
    });
    alarmDlq.inc({ kind: s.kind }); // açılamayan ham olay 30 sn'de bir denenir: her denemede sayılmaz
  }

  /**
   * Basış anı, cihaz saatinin kayması düşülerek. Kayma bilinmiyorsa ya da okunamazsa cihazın bildirdiği an kullanılır
   * (alarm beklemez); bu an belirgin eskiyse saat mi yanlış, alarm mı gecikti bilinmez (`clockUnsure`).
   */
  private async pressedAt(s: Signal): Promise<Pick<EventSource, 'signalAt' | 'clockUnsure'>> {
    let timer: NodeJS.Timeout | undefined;
    const lagMs = await Promise.race([
      this.repo.clockLagMs(s),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('clock-lag timeout')), CLOCK_LAG_TIMEOUT_MS);
      }),
    ])
      .catch((e) => {
        this.log.warn(`Cihaz saati sapması okunamadı: ${safeError(e)}`);
        return null;
      })
      .finally(() => clearTimeout(timer));
    const signalAt = signalAtOf(s, lagMs);
    const late = signalAt !== undefined && receivedMs(s) - Date.parse(signalAt) > CLOCK_SKEW_MS;
    return { signalAt, clockUnsure: lagMs === null && late };
  }

  /** Olaya sistem notu (katalog kodu): operatör olay ekranında görür. Kapalı / olmayan olayda etkisizdir. */
  async addNote(eventId: string, code: string): Promise<boolean> {
    const r = await this.withEvent(eventId, async (u) => {
      if (u.ev.state === 'CLOSED') return false;
      this.note(u, code);
      return true;
    });
    return r === true;
  }

  private note(u: Uow, code: string, once = false) {
    if (once && u.ev.notes.some((n) => n.code === code)) return;
    const at = new Date().toISOString();
    u.ev.notes = [...u.ev.notes, { code, at }].slice(-MAX_NOTES);
    u.dirty = true;
    u.publishes.push({ topic: TOPICS.eventUpdated, payload: { eventId: u.ev.id, reason: 'NOTE', note: code, at } });
  }

  /**
   * T-071: kişiye "eşik görüşmesi" CALLBACK olayı (P4) açar. Aynı kaynak için bir kez; kişinin açık olayı varsa ona
   * eklenir. Yeni olay açıldıysa true. `exclusive`: açık olaya eklenmez, kaynak da yazılmaz. `passive`: düzenli arama
   * (pasif hizmet), koruma kapalıyken açılmaz.
   */
  raiseCallback(
    protectedPersonId: string,
    sourceId: string,
    note: string,
    opts: { exclusive?: boolean; passive?: boolean } = {},
  ): Promise<boolean> {
    return this.create('CALLBACK', { protectedPersonId, sourceId, note, ...opts });
  }

  /**
   * T-092 (docs/07 S6.4) değer olayı: HEART_ANOMALY / SPO2_LOW, öncelik kuraldan (P2 kombinasyon kuyruğun başına, P3).
   * Cihaz sorusu ve sesli ön eleme yok (doğrudan kuyruk). Kişinin açık olayı varsa ona eklenir (öncelik yükselir;
   * düşme P1 kalır). Not = kural kodu. Olayın kimliğini döner (yeni veya eklenen); bulunamazsa null.
   */
  async raiseVital(
    type: 'HEART_ANOMALY' | 'SPO2_LOW' | 'INACTIVITY',
    s: {
      protectedPersonId: string;
      sourceId: string;
      note: string;
      priority?: 1 | 2 | 3 | 4;
      headOfQueue?: boolean;
      deviceId?: string;
    },
  ): Promise<string | null> {
    await this.create(type, { ...s });
    return this.repo.idBySource(s.sourceId, s.protectedPersonId);
  }

  // ---- Taramalar ----

  /** Süresi (+ pay) geçmiş DEVICE_PROMPT olaylarını (cihaz sorusu, saat bekleme) yükseltir. */
  async recoverOverdue(graceMs = Number(process.env.EVENT_SWEEP_GRACE_MS ?? 20_000)): Promise<number> {
    let n = 0;
    for (const id of await this.repo.overduePromptIds(new Date(Date.now() - graceMs))) {
      await this.withEvent(id, async (u) => {
        if (u.ev.state !== 'DEVICE_PROMPT') return;
        this.escalate(u, 'süre doldu (tarama)');
        n++;
      });
    }
    if (n) this.log.warn(`Tarama: ${n} gecikmiş soru/bekleme yükseltildi`);
    return n;
  }

  private promptKind(rule: Rule): TimerKind {
    return rule.devicePrompt?.silent ? 'silent-ask-expire' : 'prompt-expire';
  }

  // ---- Sinyal işleme (outbox → bus) ----
  private async onSignal(e: KafkaEnvelope<Signal>) {
    const s = e.payload;
    // T-085 OEM (S2.1, S10.1 aşama 4): C sınıfı (eğilim) sinyal kapsamayı değiştirmez ve olay açmaz; yalnız kayıttır
    // (signal.signal → günlük özet / eğilim). Olay açacak türdeyse yok sayma denetime yazılır.
    const tier = profileOf(s.source).tier;
    if (tier === 'C') {
      const d = decide(s, { pack: this.pack, night: false, tier });
      if (d.action === 'ignore') await this.auditIgnored(s, d.reason);
      return;
    }
    // T-102: alarm (ve cevabı) yan iş hatasıyla düşmez. Hata veren yan iş sayaca ve denetime yazılır, `coverage.recompute`
    // satırıyla ayrıca yeniden denenir; alarm eldeki bilgiyle karara bağlanır. Rutin sinyalde hata eskisi gibi
    // fırlatılır (işçi yeniden dener).
    const critical = CRITICAL_SIGNALS.has(s.kind);
    const failed: SideStep[] = [];
    const side = async <T>(step: SideStep, fn: () => Promise<T>, fallback: T): Promise<T> => {
      try {
        return await fn();
      } catch (err) {
        if (!critical) throw err;
        failed.push(step);
        await this.sideEffectFailed(s, step, err);
        return fallback;
      }
    };
    // D-05 / T-085: her sinyal kapsama olgularını günceller.
    const upd = await side<CoverageUpdate | null>('applySignal', () => this.protection.applySignal(s), null);
    const facts = upd?.facts.devices ?? (await this.repo.lastDeviceFacts(s.protectedPersonId).catch(() => ({})));
    let night = false;
    if (s.kind === 'OFF_BODY') {
      const w = await this.protection.sleepWindowOf(s.protectedPersonId);
      night = isInWindow(new Date(s.occurredAt), w.timezone, w.start, w.end);
    }
    // T-070: kişiye özel hareketsizlik eşiği (öğrenilmiş veya aile ayarı).
    const inactivityMin =
      s.kind === 'INACTIVITY'
        ? await side(
            'settings',
            async () => (await this.protection.settingsOf(s.protectedPersonId)).inactivityMin,
            null,
          )
        : null;
    // Olgu hiç yoksa karar güvenli varsayılanla verilir (şarjda değil, takılı, alarm cihazı). `fact` ise boş kalır:
    // bilinmeyen cihazın "İyiyim"i başka cihazın alarmını kapatamaz (answerAllowed).
    const fact = (facts as Record<string, DeviceFact | undefined>)[s.deviceId];
    // T-089: operatörün "Soru gönder"ine cihazın cevabı (İyiyim / yardım) — olay akışından bağımsız kaydedilir.
    const answered =
      s.kind === 'OK' || s.kind === 'CANCEL' || s.kind === 'SOS'
        ? await side('recordPromptAnswer', () => this.recordPromptAnswer(s), false)
        : false;
    const d = decide(s, {
      pack: this.pack,
      night,
      inactivityMin,
      charging: fact?.charging ?? false,
      onBody: fact?.onBody,
      alarmWorn: (upd?.coverage.worn.length ?? 0) > 0,
      alarmWearable: fact ? isAlarmWearable(fact) : true,
      tier,
      longLifeBattery: isLongLifeBattery(this.pack, s.source?.batteryLifeH),
    });
    switch (d.action) {
      case 'answer':
        await this.onUserAnswer(s, fact, answered);
        break;
      case 'on-body':
        await this.autoCloseWatchOff(s.protectedPersonId, 'saat takıldı');
        break;
      case 'charge-start':
        await this.autoCloseWatchOff(s.protectedPersonId, 'şarja takıldı');
        break;
      case 'notify':
        await this.db.transaction((tx) =>
          // H13: anahtar cihaza göredir; iki kişiye bakan yakın ikinci kişinin pil uyarısını da alır. Önceki sürümün
          // (cihazsız) anahtarıyla planlanmış uyarı, dağıtım anında yeniden teslim edilirse tekrarlanmaz.
          this.notify(tx, s.protectedPersonId, d.notices, {
            dedupeBase: `signal:${s.idempotencyKey}:${s.deviceId}`,
            legacyDedupeBase: `signal:${s.idempotencyKey}`,
          }),
        );
        break;
      case 'ignore':
        // S3.4: şarjındaki saatten düşme en sık yanlış düşmedir; S2.1: B sınıfı P1 açamaz. Yok sayılır, denetimde.
        await this.auditIgnored(s, d.reason);
        break;
      case 'create':
        if (d.type === 'FALL' && (await side('cancelledCheck', () => this.alreadyCancelledFall(s), false))) break;
        await this.create(d.type, {
          protectedPersonId: s.protectedPersonId,
          sourceId: s.idempotencyKey,
          note: d.note,
          notes: d.notes,
          location: locationOf(s),
          deviceId: s.deviceId,
          deviceRole: s.source?.role,
          at: s.receivedAt ?? s.occurredAt,
          ...(await this.pressedAt(s)),
          asked: askedOnDevice(s),
          continues: askedOnDevice(s) ? payloadText(s, 'sourceSignalId') : undefined,
          chargingDeviceIds: Object.values(facts as Record<string, DeviceFact>)
            .filter((x) => x.charging)
            .map((x) => x.id),
        });
        break;
      case 'none':
        break;
    }
    if (s.location) await side('fuseLocation', () => this.fuseLocation(s), undefined);
    // Kapsama merdiveni adımı applySignal'de "yapıldı" yazıldı: burada düşen iş sinyalin yeniden denenmesiyle geri
    // gelmez. Bu yüzden her sinyal türünde değişikliğin kendisi yeniden hesap satırına konur.
    let coverage: CoverageEffects | undefined;
    if (upd)
      try {
        await this.onCoverageUpdate(effectsOf(upd));
      } catch (err) {
        await this.sideEffectFailed(s, 'onCoverageUpdate', err);
        failed.push('onCoverageUpdate');
        coverage = effectsOf(upd);
      }
    if (failed.length)
      await this.planRecompute(s.protectedPersonId, { steps: failed, signal: s, coverage }).catch((err) => {
        if (!critical) throw err;
        this.log.error(`Yeniden hesap satırı yazılamadı (${s.kind}): ${safeError(err)}`);
      });
  }

  /** Yan iş hatası: sayaç + denetim (kişisel veri yok). Denetim yazılamasa da alarm işi sürer. */
  private async sideEffectFailed(s: Signal, step: SideStep, err: unknown) {
    signalSideEffectErrors.inc({ step });
    this.log.error(`${s.kind} yan işi başarısız (${step}): ${safeError(err)}`);
    await this.db
      .insert(auditLog)
      .values({
        actorKind: 'SYSTEM',
        action: 'signal.side_effect_failed',
        entityType: 'signal',
        entityId: s.idempotencyKey,
        data: { step, kind: s.kind, error: safeErrorDetail(err) },
      })
      .catch(() => undefined);
  }

  /**
   * Hata veren yan işler için outbox satırı. Kendi sıra anahtarıyla yazılır (zarf konusu `recompute:<kişi>`): başarısız
   * kalsa da kişinin sinyallerini ve olay yayınlarını bekletmez.
   */
  private async planRecompute(protectedPersonId: string, p: CoverageRecompute) {
    await this.outbox.publish(
      TOPICS.coverageRecompute,
      this.envelope(TOPICS.coverageRecompute, `recompute:${protectedPersonId}`, p),
    );
    this.outbox.notifyCommitted();
  }

  private async onRecompute(p: CoverageRecompute) {
    const has = (step: SideStep) => p.steps.includes(step);
    if (p.coverage) await this.onCoverageUpdate(reviveEffects(p.coverage));
    const s = p.signal;
    if (!s) return;
    if (has('recordPromptAnswer')) await this.recordPromptAnswer(s);
    if (has('fuseLocation')) await this.fuseLocation(s);
    if (has('applySignal')) {
      const e = effectsOf(await this.protection.applySignal(s));
      await this.onCoverageUpdate(e).catch((err) => {
        // applySignal ikinci kez aynı merdiven işini vermez: yalnız etkiler ayrı satırda yeniden denenir.
        this.log.error(`Kapsama etkileri uygulanamadı: ${safeError(err)}`);
        return this.planRecompute(s.protectedPersonId, { steps: ['onCoverageUpdate'], coverage: e });
      });
    }
  }

  /**
   * Erken iptalden sonra yinelenen düşme: saat soruyu kendi sayar ve süre dolunca FALL `payload.unconfirmed=true`
   * (ilk FALL'un anahtarı `payload.sourceSignalId`) gönderir; kişi bu arada telefondan "İyiyim" dediyse olay
   * kapanmıştır. Aynı kişinin son 5 dk içinde kullanıcı iptali / yanlış alarm ile kapanmış olayı varsa ve
   * `sourceSignalId` o olayın kaynağıysa (yoksa: unconfirmed FALL ve kapanan olay FALL) yeni olay açılmaz; denetime
   * `event.answer_ignored` (ALREADY_CANCELLED). Kaynağı eşleşmeyen FALL (ilk FALL sunucuya ulaşmamış olabilir) açılır.
   */
  private async alreadyCancelledFall(s: Signal): Promise<boolean> {
    const src = typeof s.payload?.sourceSignalId === 'string' ? s.payload.sourceSignalId : undefined;
    if (!src && s.payload?.unconfirmed !== true) return false;
    const since = new Date(Date.now() - CANCELLED_FALL_WINDOW_MS).toISOString();
    const r = (await this.db.execute(sql`
      SELECT e.id::text AS id FROM event.event e
      WHERE e.protected_person_id = ${s.protectedPersonId} AND e.state = 'CLOSED'
        AND e.closed_at >= ${since}::timestamptz
        AND (e.confirmed_outcome = 'FALSE_ALARM'
             OR EXISTS (SELECT 1 FROM event.transition t WHERE t.event_id = e.id AND t.to_state = 'CANCELLED_BY_USER'))
        AND ${src ? sql`${src} = ANY(e.source_signal_ids)` : sql`e.type = 'FALL'`}
      ORDER BY e.closed_at DESC LIMIT 1`)) as unknown as { rows: { id: string }[] };
    const id = r.rows[0]?.id;
    if (!id) return false;
    await this.db.insert(auditLog).values({
      actorKind: 'SYSTEM',
      action: 'event.answer_ignored',
      entityType: 'event',
      entityId: id,
      data: { reason: 'ALREADY_CANCELLED', kind: s.kind, idempotencyKey: s.idempotencyKey },
    });
    this.log.warn(`Yinelenen düşme yok sayıldı (iptal edilmiş olay=${id})`);
    return true;
  }

  /** Yok sayılan sinyal denetime (PII yok: yalnız tür ve sabit kod). */
  private async auditIgnored(s: Signal, reason: string) {
    await this.db.insert(auditLog).values({
      actorKind: 'SYSTEM',
      action: 'signal.ignored',
      entityType: 'signal',
      entityId: s.idempotencyKey,
      data: { kind: s.kind, reason },
    });
    this.log.log(`${s.kind} yok sayıldı (${reason})`);
  }

  /**
   * D-05 / T-085 kapsama taraması: gece başlangıcı/bitişi, susan cihazlar, şarj boşluğu ve "kapsama yok"
   * zamanlayıcıları. Değişen (veya iş üreten) kişi sayısını döner.
   */
  async sweepProtection(now = new Date()): Promise<number> {
    const updates = await this.protection.sweep(now);
    for (const u of updates) {
      const e = effectsOf(u);
      // Bir kişinin hatası taramadaki diğer kişileri durdurmaz; işi kaybolmaz (yeniden hesap satırı).
      await this.onCoverageUpdate(e).catch(async (err) => {
        signalSideEffectErrors.inc({ step: 'onCoverageUpdate' });
        this.log.error(`Kapsama taraması: bir kişi işlenemedi: ${safeError(err)}`);
        await this.planRecompute(u.protectedPersonId, { steps: ['onCoverageUpdate'], coverage: e });
      });
    }
    return updates.length;
  }

  /** Kapsama değerlendirmesinin olay sonuçları (commit'ten sonra). */
  private async onCoverageUpdate(u: CoverageEffects) {
    if (u.protection) await this.onProtectionChange(u.protection, u);
    // S4.10: hastanede / seyahatte modunda kapsama olayı üretilmez; bekleyen / üstlenilmemiş olanlar kapanır.
    if (u.hold) return void (await this.closeHeldEvents(u.protectedPersonId));
    for (const a of u.events) {
      if (a.kind === 'gap-event') await this.coverageGap(u.protectedPersonId, a.sourceId, a.reason, u.at);
      else if (a.kind === 'welfare-event') await this.raiseWelfare(u.protectedPersonId, a.reason, a.sourceId, a.since);
      else await this.closeCoverageGap(u.protectedPersonId);
    }
  }

  /**
   * KAPSAMA BOŞLUĞU (P3). S4.10 kronik boşluk: boşluk önce kaydedilir; kişi 7 günde 5. boşluğa ulaştıysa P3 açılmaz —
   * aileye bir kez F-COVERAGE-CHRONIC (kapsama servisi, aynı transaction) ve operasyona bir FOLLOW_UP (P4, not
   * COVERAGE_CHRONIC: aileyle plan — kişiye özel tolerans, kolyeye geçiş, bakıcı hatırlatması). Kronik dönemdeki
   * sonraki boşluklar P3 açmaz; YERİNDE KONTROL, SOS ve düşme etkilenmez.
   */
  private async coverageGap(protectedPersonId: string, sourceId: string, reason: string, at: Date) {
    // Koruma kapalıyken boşluk ne olaya ne kronik takibe sayılır (FOLLOW_UP da pasif izlemenin sonucudur).
    if (!(await this.passiveAllowed(protectedPersonId))) return this.auditPassiveSkipped('COVERAGE_GAP', sourceId);
    const d = await this.protection.coverage.recordGap(protectedPersonId, sourceId, reason, at);
    if (d.open)
      // Not = neden kodu (CHARGING / WATCH_OFF / BATTERY_DEAD / CONNECTION_LOST); konsol O-UI-GAP-<neden>.
      await this.create('COVERAGE_GAP', { protectedPersonId, sourceId, note: reason });
    else if (d.chronicSince)
      await this.create('FOLLOW_UP', {
        protectedPersonId,
        sourceId: `coverage-chronic:${protectedPersonId}:${d.chronicSince.toISOString()}`,
        note: CHRONIC_NOTE,
      });
  }

  /**
   * T-087 (S4.7, S5.4) YERİNDE KONTROL (P2). "Kimse cevap vermiyorsa": `since`'ten (boşluğun / kaçırılan aramanın
   * başı) beri kişiye ulaşılıp "iyi" denmişse (operatör OK teyidi, sesli ön eleme "iyiyim") açılmaz. Teyit anı sayılır,
   * kapanış anı değil: sistemin sonradan kapattığı bırakılmış olay yeni bir "iyi" değildir. Teyidi `since`'ten sonra
   * verilmiş, operatörün henüz kapatmadığı olay da aynı "iyi"dir (yerinde kontrol onu kapatıp yenisini açmaz). Aynı kaynak bir
   * kez; kişinin açık olayı varsa ona eklenir (kapsama boşluğu / bekleme olayı YERİNDE KONTROL'e yükseltilir).
   * Yeni olay açıldıysa true.
   */
  async raiseWelfare(protectedPersonId: string, reason: WelfareReason, sourceId: string, since: Date) {
    const r = (await this.db.execute(sql`
      SELECT 1 FROM event.event e
      WHERE e.protected_person_id = ${protectedPersonId}
        AND ((e.state = 'CLOSED' AND e.confirmed_outcome = 'OK'
              AND e.closed_at >= ${since.toISOString()}::timestamptz
              AND e.close_reason IS DISTINCT FROM ${COVERAGE_BACK}
              AND coalesce((SELECT max(t.at) FROM event.transition t WHERE t.event_id = e.id
                            AND t.to_state IN ('CONFIRMED_OK', 'CANCELLED_BY_USER')), e.closed_at)
                  >= ${since.toISOString()}::timestamptz)
          OR (e.state = 'CONFIRMED_OK'
              AND (SELECT max(t.at) FROM event.transition t WHERE t.event_id = e.id AND t.to_state = 'CONFIRMED_OK')
                  >= ${since.toISOString()}::timestamptz))
      LIMIT 1`)) as unknown as { rows: unknown[] };
    if (r.rows.length) return false;
    return this.create('WELFARE_CHECK', { protectedPersonId, sourceId, note: reason, welfareReason: reason });
  }

  /** S4.10: hold açılınca bekleyen / kuyrukta üstlenilmemiş kapsama olayları (saat çıkarıldı, boşluk) kapanır. */
  private async closeHeldEvents(protectedPersonId: string) {
    const types = sql.join(
      [...HOLD_SUPPRESSED].map((t) => sql`${t}`),
      sql`, `,
    );
    const r = (await this.db.execute(sql`
      SELECT id FROM event.event
      WHERE protected_person_id = ${protectedPersonId} AND type IN (${types})
        AND state IN ('CREATED', 'DEVICE_PROMPT', 'OPERATOR_QUEUE')`)) as unknown as { rows: { id: string }[] };
    for (const { id } of r.rows) await this.closeBySystem(id, 'SUPPRESSED', HOLD_NOTE);
  }

  /** S4.10: kişi şu an "hastanede / seyahatte" modunda mı (bitişi geçmişse değil). */
  private async heldNow(protectedPersonId: string): Promise<boolean> {
    return onHold(await this.protection.settingsOf(protectedPersonId), new Date());
  }

  /**
   * T-089 (S7.1): operatörün "Soru gönder" komutuna (event.device_prompt) cihazın cevabı. OK / CANCEL → "İyiyim",
   * SOS → yardım. Cevap sorunun penceresinde (gönderim ≤ an ≤ until; sunucu saati) ve kişinin açık olayında olmalı;
   * önce aynı cihaza sorulan, yoksa `payload.eventId` aynı olayı gösteriyorsa olayın son sorusu. Olay akışını
   * değiştirmez (OK olayı kapatmaz: operatör karar verir; SOS ayrıca alarm olarak işlenir). Konsol `PROMPT_ANSWERED`
   * güncellemesiyle yeniler.
   */
  private async recordPromptAnswer(s: Signal): Promise<boolean> {
    const at = new Date(s.receivedAt ?? s.occurredAt).toISOString();
    const forEvent = typeof s.payload?.eventId === 'string' ? s.payload.eventId : '';
    // Tamponda kalmış eski "iyiyim", operatörün az önce sorduğu soruya cevap sayılmaz (saat farkı payı 2 dk).
    const pressedAt = new Date(Date.parse(s.occurredAt) + ANSWER_CLOCK_SLACK_MS).toISOString();
    const answer = s.kind === 'SOS' ? 'HELP' : 'OK';
    const done = await this.withOpenEvent(s.protectedPersonId, async (u) => {
      const r = (await u.tx.execute(sql`
        UPDATE event.device_prompt SET answer = ${answer}, answered_at = ${at}::timestamptz, answered_by = ${s.deviceId}
        WHERE id = (
          SELECT id FROM event.device_prompt
          WHERE event_id = ${u.ev.id}::uuid AND answer IS NULL
            AND sent_at <= ${at}::timestamptz AND until >= ${at}::timestamptz
            AND (device_id = ${s.deviceId} OR ${forEvent} = ${u.ev.id})
            AND (sent_at <= ${pressedAt}::timestamptz OR ${forEvent} = ${u.ev.id})
          ORDER BY (device_id = ${s.deviceId}) DESC, sent_at DESC
          LIMIT 1)
        RETURNING device_id`)) as unknown as { rows: { device_id: string }[] };
      const row = r.rows[0];
      if (!row) return false;
      await this.repo.insertAudit(u.tx, {
        actorKind: 'USER',
        actorId: s.deviceId,
        action: 'device.prompt_answered',
        entityId: u.ev.id,
        data: { answer, deviceId: row.device_id, by: s.deviceId },
      });
      u.publishes.push({
        topic: TOPICS.eventUpdated,
        payload: { eventId: u.ev.id, reason: 'PROMPT_ANSWERED', answer, deviceId: row.device_id, by: s.deviceId },
      });
      return true;
    });
    return done === true;
  }

  /** Kapsama geri geldi: operatörün henüz üstlenmediği KAPSAMA BOŞLUĞU olayı sistemce kapanır. */
  private async closeCoverageGap(protectedPersonId: string) {
    const r = (await this.db.execute(sql`
      SELECT id FROM event.event
      WHERE protected_person_id = ${protectedPersonId} AND type = 'COVERAGE_GAP' AND state <> 'CLOSED'`)) as unknown as {
      rows: { id: string }[];
    };
    for (const { id } of r.rows) await this.closeBySystem(id, 'OK', COVERAGE_BACK);
  }

  /**
   * Koruma değişikliğinin olay sonuçları:
   * - NIGHT'a geçiş: bekleyen WATCH_OFF gece operatöre düşmesin diye kapanır.
   * - NIGHT'tan çıkış ve hiçbir A sınıfı cihaz takılı değil, biri bilerek çıkarılmış (şarj dışı): sabah WATCH_OFF
   *   beklemesi açılır (gün başına bir kez).
   */
  private async onProtectionChange(c: NonNullable<CoverageEffects['protection']>, u: CoverageEffects) {
    if (c.to === 'NIGHT') {
      await this.withOpenEvent(c.protectedPersonId, async (w) => {
        if (w.ev.type !== 'WATCH_OFF' || w.ev.state !== 'DEVICE_PROMPT') return;
        this.transition(w, 'CANCELLED_BY_USER', 'SYSTEM', undefined, 'gece penceresi');
        this.close(w, 'SUPPRESSED', 'gece penceresi', 'SYSTEM');
        w.after.push(() => this.cancelWaitTimers(w.ev.id));
      });
    } else if (c.from === 'NIGHT' && u.offBody) {
      await this.create('WATCH_OFF', {
        protectedPersonId: c.protectedPersonId,
        sourceId: `watch-off-morning:${c.protectedPersonId}:${c.at.toISOString().slice(0, 10)}`,
      });
    }
  }

  /**
   * T-063 (C-05) test çağrısı: aile/yönetici isteğiyle TEST olayı (P4, isTest, 112'siz; operatör kurulum metniyle
   * arar). Aynı istek anahtarı aynı olayı döner. Açık olay varsa 409; 10 dk içinde ikinci test 429.
   */
  async requestTest(protectedPersonId: string, requestKey: string, now = new Date()): Promise<{ eventId: string }> {
    const sourceId = `test-sos:${requestKey}`;
    const find = async () => {
      const r = (await this.db.execute(sql`
        SELECT id FROM event.event WHERE ${sourceId} = ANY(source_signal_ids) LIMIT 1`)) as unknown as {
        rows: { id: string }[];
      };
      return r.rows[0]?.id;
    };
    const same = await find();
    if (same) return { eventId: same };
    const r = (await this.db.execute(sql`
      SELECT count(*) FILTER (WHERE state <> 'CLOSED')::int AS open,
             count(*) FILTER (WHERE type = 'TEST' AND created_at > ${new Date(now.getTime() - TEST_COOLDOWN_MS)})::int AS recent
      FROM event.event WHERE protected_person_id = ${protectedPersonId}`)) as unknown as {
      rows: { open: number; recent: number }[];
    };
    const { open, recent } = r.rows[0] ?? { open: 0, recent: 0 };
    if (open) throw fail(ConflictException, 'F-ERR-TEST-OPEN-EVENT');
    if (recent) throw fail(HttpStatus.TOO_MANY_REQUESTS, 'F-ERR-TEST-RECENT');
    await this.create('TEST', { protectedPersonId, sourceId });
    const id = await find();
    if (!id) throw fail(ConflictException, 'F-ERR-TEST-FAILED');
    return { eventId: id };
  }

  /**
   * T-102 abonelik çizgisi: pasif izleme olayları yalnız koruma açıkken (abonelik askıda / iptal değilken) açılır.
   * Okuma hata verirse açılır: yanlış yere susmaktansa fazladan olay iyidir.
   */
  private async passiveAllowed(protectedPersonId: string): Promise<boolean> {
    try {
      return (await subscriptionProtection(this.db, protectedPersonId)).protectionActive;
    } catch (e) {
      this.log.error(`Abonelik okunamadı, pasif olay açık sayıldı: ${safeError(e)}`);
      return true;
    }
  }

  /** Koruma kapalı diye açılmayan pasif olay: kaynak başına bir denetim satırı (taramalar yineler). */
  private async auditPassiveSkipped(type: EventType, sourceId: string): Promise<void> {
    await this.db.execute(sql`
      INSERT INTO audit.log (actor_kind, action, entity_type, entity_id, data)
      SELECT 'SYSTEM', 'event.passive_skipped', 'signal', ${sourceId}, ${JSON.stringify({ type, reason: 'PROTECTION_OFF' })}::jsonb
      WHERE NOT EXISTS (SELECT 1 FROM audit.log
                        WHERE entity_type = 'signal' AND entity_id = ${sourceId} AND action = 'event.passive_skipped')`);
  }

  /** T-061 (C-09) düşme sorusunun kişiye özel süresi; okunamazsa kural varsayılanı (alarm bunun için beklemez). */
  private async fallPromptSec(protectedPersonId: string): Promise<number | null> {
    try {
      return (await this.protection.settingsOf(protectedPersonId)).fallPromptSec;
    } catch (e) {
      signalSideEffectErrors.inc({ step: 'settings' });
      this.log.error(`Düşme sorusu süresi okunamadı, varsayılan kullanıldı: ${safeError(e)}`);
      return null;
    }
  }

  /** Olay açar veya kişinin açık olayına ekler. Yeni olay açıldıysa true. */
  private async create(type: EventType, s: EventSource, retry = true): Promise<boolean> {
    // Ham olay kural paketinde tür eksik olsa bile açılır.
    const rule = ruleFor(this.pack, type) ?? (s.direct ? ({ type, priority: 1, chain: [] } as Rule) : undefined);
    if (!rule) {
      this.log.warn(`Kural yok: ${type}`);
      return false;
    }
    if ((PASSIVE_TYPES.has(type) || s.passive) && !(await this.passiveAllowed(s.protectedPersonId))) {
      await this.auditPassiveSkipped(type, s.sourceId);
      return false;
    }
    if (HOLD_SUPPRESSED.has(type) && (await this.heldNow(s.protectedPersonId))) {
      // S4.10: hastanede / seyahatte modu — kapsama uyarısı açılmaz (denetimde; PII yok).
      await this.db.insert(auditLog).values({
        actorKind: 'SYSTEM',
        action: 'event.suppressed',
        entityType: 'signal',
        entityId: s.sourceId,
        data: { type, reason: 'ON_HOLD' },
      });
      return false;
    }
    // Transaction dışında okunur: hata alarmın transaction'ını bozmasın. Soru sorulmayacaksa okunmaz.
    const personalPromptSec =
      type === 'FALL' && !s.direct && !s.asked ? await this.fallPromptSec(s.protectedPersonId) : null;
    const after: Uow['after'] = [];
    let created = false;
    try {
      await this.db.transaction(async (tx) => {
        // Outbox en az bir kez teslim eder: aynı kaynak ikinci kez olay açmasın.
        if (await this.repo.hasSource(tx, s.sourceId, s.protectedPersonId)) return;
        const open = await this.repo.findOpenForUpdate(tx, s.protectedPersonId);
        if (open && s.exclusive) return;
        // Denetim bulgu 1: "iyi" teyit edilmiş (kapatılmayı bekleyen) olay yeni tespiti yutmaz — sistem eski olayı
        // kapatır, tespit yeni olay olarak kendi akışına girer (SOS kuyruğa P1, 112 yolu açık). Türü ne olursa olsun:
        // bırakılmış olaya kaynak diye eklenen yerinde kontrolü ya da kapsama boşluğunu kimse görmez.
        let superseded: Uow | undefined;
        if (open && SUPERSEDABLE.has(open.state)) {
          superseded = this.uow(tx, open, after);
          superseded.ev.lockUntil = undefined;
          this.close(superseded, 'OK', `yeni ${type} geldi; yeni olay açıldı`, 'SYSTEM');
          await this.flush(superseded);
          const id = superseded.ev.id;
          superseded.after.push(() => this.cancelWaitTimers(id));
        } else if (open) return this.attachToOpen(this.uow(tx, open, after), type, s.sourceId, s);

        const now = new Date();
        const u = this.uow(tx, this.newRecord(type, rule, s, now), after, true);
        u.publishes.push({ topic: TOPICS.eventCreated, payload: u.ev });
        if (superseded)
          await this.repo.insertAudit(tx, {
            actorKind: 'SYSTEM',
            action: 'event.superseded',
            entityId: superseded.ev.id,
            data: { by: u.ev.id, alarm: type, sourceId: s.sourceId },
          });
        this.transition(u, 'CREATED', 'SYSTEM', undefined, s.note);
        if (s.welfareReason) await this.welfareAudit(u, s.welfareReason, s.sourceId);
        if (s.direct) {
          this.escalate(u, 'doğrudan kuyruk');
          await this.flush(u);
        } else if (rule.devicePrompt?.enabled && !s.asked) {
          // T-061 (C-09): düşme sorusunun süresi aile ayarıyla (30–90 sn) değişebilir.
          const win = (personalPromptSec ?? rule.devicePrompt.windowSec ?? 60) * 1000;
          u.ev.devicePromptUntil = new Date(now.getTime() + win).toISOString();
          this.transition(
            u,
            'DEVICE_PROMPT',
            'SYSTEM',
            undefined,
            `prompt ${rule.devicePrompt.tts ?? ''} ${win / 1000}s`,
          );
          await this.flush(u);
          this.waitTimer(u, this.promptKind(rule), win);
        } else if (WAITING_TYPES.has(type) && rule.operatorAfterMin) {
          const wait = rule.operatorAfterMin * 60_000;
          u.ev.devicePromptUntil = new Date(now.getTime() + wait).toISOString();
          this.transition(u, 'DEVICE_PROMPT', 'SYSTEM', undefined, `bekleniyor ${rule.operatorAfterMin} dk`);
          await this.flush(u);
          this.waitTimer(u, 'watch-off-operator', wait);
          if (rule.remindAfterMin) this.waitTimer(u, 'watch-off-remind', rule.remindAfterMin * 60_000);
        } else if (
          (type === 'COVERAGE_GAP' ||
            (s.asked && !NEVER_SCREEN.has(type)) ||
            (VITAL_SCREENED.has(type) && u.ev.priority >= 3 && !u.ev.headOfQueue)) &&
          rule.autoVoiceScreening?.enabled &&
          this.screener
        ) {
          // T-086 (S5.4): kapsama boşluğunda önce sesli ön eleme (kişiye), sonuç yoksa / olumsuzsa operatör.
          // T-092 (S6.4): P3 değer olayı da aynı yoldan (V-VITAL-ASK). T-102: cihazda sorulup cevapsız kalan
          // hareketsizlik de (sunucu ikinci kez 120 sn sormaz).
          u.ev.devicePromptUntil = now.toISOString();
          this.transition(u, 'DEVICE_PROMPT', 'SYSTEM', undefined, 'sesli ön eleme');
          await this.flush(u);
          if (!(await this.startScreening(u))) this.escalate(u, 'ön eleme yapılamadı');
          await this.flush(u);
        } else {
          this.escalate(u, s.asked ? 'cihaz sordu, cevap yok' : 'cihaz sorusu yok');
          await this.flush(u);
        }
        created = true;
      });
    } catch (e) {
      // Eş zamanlı ikinci açık olay tekil indekse takıldı → bir kez daha dene (bu kez açık olaya eklenir).
      if (retry && pgCode(e) === '23505') return this.create(type, s, false);
      throw e;
    }
    await this.runAfter(after);
    return created;
  }

  /**
   * D-02 adım 3: açık olay varken yeni kaynak eklenir; SOS ise öncelik 1'e çekilir ve bekleme varsa hemen yükseltilir.
   * Gerçek alarm (SOS/FALL/INACTIVITY) alarm olmayan bir olaya (TEST, CALLBACK, FOLLOW_UP, WATCH_OFF, pil, bağlantı)
   * gelirse olay o alarma YÜKSELTİLİR: tür, öncelik ve test bayrağı değişir (112 adımı zincire girer), bekleme varsa
   * hemen operatöre gider, kuyruğa daha önce girmişse aileye alarm bildirimi ayrıca planlanır.
   */
  private async attachToOpen(u: Uow, type: EventType, sourceId: string, src?: EventSource) {
    const continued = src?.continues !== undefined && u.ev.sourceSignalIds.includes(src.continues);
    u.ev.sourceSignalIds.push(sourceId);
    u.dirty = true;
    if (ALARM_TYPES.has(type)) {
      u.ev.lastAlarmSource = u.ev.sourceSignalIds.length;
      // En az 1: 0050 öncesinde ya da eski sürümün açtığı alarm olayında sayaç 0'dır.
      if (!continued) u.ev.alarmCount = Math.max(u.ev.alarmCount, ALARM_TYPES.has(u.ev.type) ? 1 : 0) + 1;
    }
    for (const code of src?.notes ?? []) this.note(u, code, true);
    // T-088 (S3.3): ikinci sinyal olaya kaynak olarak eklenir; farklı cihazdan pencere içinde düşme → doğrulanmış.
    if (src?.deviceId && !u.ev.sourceDeviceIds.includes(src.deviceId)) {
      u.ev.sourceDeviceIds.push(src.deviceId);
      const charging = new Set(src.chargingDeviceIds ?? []);
      if (
        type === 'FALL' &&
        u.ev.type === 'FALL' &&
        !u.ev.corroboratedAt &&
        corroborationPair(u.ev.sourceDeviceIds, src.deviceId, charging)
      )
        await this.corroborate(u, src);
    }
    // Alarm olmayan olay her gerçek alarma; hareketsizlik (en hafif alarm) düşme / SOS'a yükseltilir (denetim bulgu 2:
    // düşme hareketsizlik sorusunda P2 kalıp ses ön elemesine gitmesin).
    // T-087 (S5.4): kapsama boşluğu (veya başka bekleme / geri arama olayı) S4.7 koşullarında YERİNDE KONTROL olur.
    const welfare = type === 'WELFARE_CHECK' && WELFARE_UPGRADABLE.has(u.ev.type);
    const upgrade =
      welfare ||
      (ALARM_TYPES.has(type) && (!ALARM_TYPES.has(u.ev.type) || (u.ev.type === 'INACTIVITY' && type !== 'INACTIVITY')));
    const rule = ruleFor(this.pack, type);
    // Eklenen tespitin kendi önceliği daha acilse olay ona çekilir (bulgu 7b: P4 geri aramaya pil bitti → P3).
    const to = upgrade
      ? Math.min(u.ev.priority, src?.priority ?? rule?.priority ?? 1)
      : type === 'SOS'
        ? 1
        : Math.min(u.ev.priority, src?.priority ?? rule?.priority ?? u.ev.priority);
    if (to < u.ev.priority) await this.raisePriority(u, to, type, sourceId);
    // Alarm olmayan olay alarma döndü: operatöre gösterilecek basış anı artık alarmınkidir.
    if (ALARM_TYPES.has(type) && (upgrade || !u.ev.signalAt)) {
      u.ev.signalAt = src?.signalAt ?? null;
      if (src?.clockUnsure) this.note(u, CLOCK_UNSURE_NOTE, true);
    }
    if (upgrade) await this.upgradeType(u, type, sourceId);
    if (welfare && src?.welfareReason) await this.welfareAudit(u, src.welfareReason, sourceId);
    if ((type === 'SOS' || upgrade || src?.direct) && u.ev.state === 'DEVICE_PROMPT') {
      this.escalate(u, `${type} geldi`);
      u.after.push(() => this.cancelWaitTimers(u.ev.id));
    } else if (src?.asked && type === u.ev.type && u.ev.state === 'DEVICE_PROMPT' && this.askedInFull(u.ev, src)) {
      // T-102: aynı alarmı cihaz tam süre sordu, cevap yok. Sunucunun kendi sorusu yeniden beklenmez.
      if (NEVER_SCREEN.has(type) || !(await this.startScreening(u))) {
        this.escalate(u, 'cihaz sordu, cevap yok');
        u.after.push(() => this.cancelWaitTimers(u.ev.id));
      }
    } else if (upgrade && u.ev.state === 'CREATED') this.escalate(u, `${type} geldi`);
    else if (type === 'COVERAGE_GAP' && WAITING_TYPES.has(u.ev.type) && u.ev.state === 'DEVICE_PROMPT') {
      // T-086: bekleyen "saat çıkarıldı" sürerken kapsama boşluğu süresi doldu → beklemeden operatöre.
      this.escalate(u, 'kapsama boşluğu');
      u.after.push(() => this.cancelWaitTimers(u.ev.id));
    } else if (
      ALARM_TYPES.has(type) &&
      !upgrade &&
      (OPERATOR_STATES.has(u.ev.state) || (u.ev.state === 'OPERATOR_QUEUE' && !continued))
    )
      // Denetim bulgu 9: operatördeki ya da kuyrukta bekleyen olaya yeni alarm — olay aynı, konsol uyarır (ses + vurgu).
      // Kuyrukta, cihazın cevapsız sorusu (aynı alarmın devamı) yeniden çalmaz.
      u.publishes.push({
        topic: TOPICS.eventUpdated,
        payload: { eventId: u.ev.id, priority: u.ev.priority, reason: 'NEW_ALARM', alarm: type, sourceId },
      });
    this.log.log(`Açık olaya ${type} kaynağı eklendi (olay=${u.ev.id}${upgrade ? ', yükseltildi' : ''})`);
    await this.flush(u);
  }

  private async raisePriority(u: Uow, to: number, reason: string, sourceId?: string) {
    const from = u.ev.priority;
    await this.repo.insertAudit(u.tx, {
      actorKind: 'SYSTEM',
      action: 'event.priority_raised',
      entityId: u.ev.id,
      data: { from, to, reason, ...(sourceId ? { sourceId } : {}) },
    });
    u.publishes.push({
      topic: TOPICS.eventUpdated,
      payload: { eventId: u.ev.id, priority: to, previousPriority: from, reason },
    });
    u.ev.priority = to;
    u.dirty = true;
  }

  /**
   * Cihazın cevapsız sorusu, açık olayın sorusu kadar sürmüş mü? İki an da mümkünse cihaz saatiyle ölçülür (alarm anı →
   * cevapsız sinyalin anı); cihaz çevrimdışı beklediyse sunucu saati de yeter.
   */
  private askedInFull(ev: EventRecord, src: EventSource): boolean {
    const askedAt = promptedAt(ev) ?? ev.createdAt;
    const windowMs = ev.devicePromptUntil ? Date.parse(ev.devicePromptUntil) - Date.parse(askedAt) : 0;
    const from = Date.parse(ev.signalAt ?? ev.createdAt);
    const to = Math.max(src.signalAt ? Date.parse(src.signalAt) : 0, Date.now());
    return to - from >= windowMs;
  }

  /**
   * T-088 (S3.3): iki farklı cihaz `fusion.corroborateSec` içinde düşme bildirdi → olay doğrulanmış. Cihaz sorusu
   * sürüyorsa süresi soru açılışından `corroboratedPromptSec`'e iner (daha kısa değil; aile ayarı zaten kısaysa
   * değişmez); süre geçtiyse hemen kuyruğa. Konsol "2 cihaz" görür; zincir doğrulayan cihazı önce arar (T-087).
   */
  private async corroborate(u: Uow, src: EventSource) {
    const f = fusionOf(this.pack);
    const now = new Date();
    const received = src.at ?? now.toISOString();
    if (!corroborates(u.ev.createdAt, received, f.corroborateSec)) return;
    // Cihazdaki anlar da yakın olmalı: tamponda saatlerce beklemiş ilgisiz düşme "2 cihaz doğruladı" dedirtmesin.
    if (!sameMoment(u.ev.signalAt ?? u.ev.createdAt, src.signalAt ?? received, f.corroborateSec)) return;
    u.ev.corroboratedAt = now.toISOString();
    await this.repo.insertAudit(u.tx, {
      actorKind: 'SYSTEM',
      action: 'event.corroborated',
      entityId: u.ev.id,
      data: { devices: u.ev.sourceDeviceIds.length, by: src.deviceId, role: src.deviceRole ?? null },
    });
    u.publishes.push({
      topic: TOPICS.eventUpdated,
      payload: {
        eventId: u.ev.id,
        corroborated: true,
        sourceDeviceCount: u.ev.sourceDeviceIds.length,
        reason: 'CORROBORATED',
      },
    });
    if (u.ev.state !== 'DEVICE_PROMPT' || !u.ev.devicePromptUntil) return;
    const askedAt = promptedAt(u.ev) ?? u.ev.createdAt;
    const until = Date.parse(askedAt) + f.corroboratedPromptSec * 1000;
    if (until >= Date.parse(u.ev.devicePromptUntil)) return;
    const id = u.ev.id;
    if (until <= now.getTime()) {
      this.escalate(u, 'doğrulanmış düşme');
      u.after.push(() => this.cancelWaitTimers(id));
      return;
    }
    u.ev.devicePromptUntil = new Date(until).toISOString();
    const rule = ruleFor(this.pack, u.ev.type);
    const kind = rule ? this.promptKind(rule) : 'prompt-expire';
    // Kısa süre: eski iş iptal, yenisi kurulur (commit sonrası; arada çökme olursa tarama devicePromptUntil'i görür).
    u.after.push(async () => {
      await this.timers.cancel(id, kind);
      await this.timers.schedule(id, kind, Math.max(0, until - Date.now()), { until: new Date(until).toISOString() });
    });
  }

  /**
   * T-088 (S3.7): açık P1/P2 olayda konum en taze ve en doğru kaynaktan yeniden birleştirilir (yeni GPS > cihaz >
   * telefon ağı). Konsola yalnız kaynak ve an gider (koordinat olay kaydında; log'a yazılmaz).
   */
  private async fuseLocation(s: Signal) {
    const f = fusionOf(this.pack);
    await this.withOpenEvent(s.protectedPersonId, async (u) => {
      if (!s.location) return;
      const incoming = locationOf(s)!;
      const current = u.ev.location as FusedLocation | undefined;
      // T-089: operatörün "Konum iste" komutunun cevabı (LOCATION, payload {trigger: LOCATE, eventId}) bu olayın
      // konumunu her öncelikte günceller (istenen taze konum; daha eski değilse). Diğer konumlar yalnız açık P1/P2'de.
      const requested = s.payload?.trigger === 'LOCATE' && s.payload.eventId === u.ev.id;
      if (requested) {
        if (current?.at && Date.parse(incoming.at!) < Date.parse(current.at)) return;
      } else if (u.ev.priority > 2 || !betterLocation(current, incoming, new Date(), f.gpsFreshSec)) return;
      u.ev.location = incoming;
      u.dirty = true;
      u.publishes.push({
        topic: TOPICS.eventUpdated,
        payload: {
          eventId: u.ev.id,
          reason: 'LOCATION_FUSED',
          requested,
          locationSource: incoming.source ?? null,
          at: incoming.at,
        },
      });
    });
  }

  /** T-087: YERİNDE KONTROL nedeni denetime (konsol `ladder.welfareReason`). */
  private async welfareAudit(u: Uow, reason: WelfareReason, sourceId: string) {
    await this.repo.insertAudit(u.tx, {
      actorKind: 'SYSTEM',
      action: 'event.welfare_raised',
      entityId: u.ev.id,
      data: { reason, sourceId },
    });
  }

  private async upgradeType(u: Uow, type: EventType, sourceId: string) {
    const from = { type: u.ev.type, isTest: u.ev.isTest };
    // M-20 (sahip kararı): alarm olmayan olay (TEST, geri arama …) gerçek alarma döndüyse SLA saatleri (üstlenme,
    // 112 son sınırı, karar süresi metriği) alarm anından başlar; eski zaman denetimde kalır. Henüz kuyruğa
    // girmemiş olayda escalate() zaten şimdiyi yazar. Alarm → alarm (hareketsizlik → düşme) ve alarm olmayan türe
    // yükseltme (KAPSAMA BOŞLUĞU → YERİNDE KONTROL) saati değiştirmez; kişi yardım istediyse saat o an başlamıştır.
    // Kuyruk taramaları (O-QUEUE-UNCLAIMED, O-P1-UNCLAIMED) max(kuyruğa giriş, escalated_at) kullanır.
    const restart =
      ALARM_TYPES.has(type) &&
      !ALARM_TYPES.has(from.type) &&
      !helpAsked(u.ev) &&
      u.ev.state !== 'CREATED' &&
      u.ev.state !== 'DEVICE_PROMPT';
    const previousEscalatedAt = u.ev.escalatedAt ?? null;
    await this.repo.insertAudit(u.tx, {
      actorKind: 'SYSTEM',
      action: 'event.type_upgraded',
      entityId: u.ev.id,
      data: { from: from.type, to: type, wasTest: from.isTest, sourceId, ...(restart ? { previousEscalatedAt } : {}) },
    });
    u.ev.type = type;
    u.ev.isTest = false;
    if (restart) u.ev.escalatedAt = new Date().toISOString();
    u.publishes.push({
      topic: TOPICS.eventUpdated,
      payload: { eventId: u.ev.id, type, previousType: from.type, priority: u.ev.priority, reason: 'UPGRADED' },
    });
    // Kuyruğa girişte aile bildirimi (ESCALATED → OPERATOR_QUEUE) eski türle gitti/gitmedi; alarm bildirimi şimdi.
    if (u.ev.state !== 'CREATED' && u.ev.state !== 'DEVICE_PROMPT') {
      const code = familyNoticeFor(
        { id: u.ev.id, type, isTest: false, confirmedOutcome: null },
        { to: 'OPERATOR_QUEUE' },
      );
      if (code)
        await this.notify(u.tx, u.ev.protectedPersonId, [{ code, audience: 'FAMILY' }], {
          dedupeBase: `event:${u.ev.id}`,
          eventId: u.ev.id,
        });
    }
  }

  private escalate(u: Uow, note: string) {
    if (u.ev.state !== 'CREATED' && u.ev.state !== 'DEVICE_PROMPT') return;
    u.ev.escalatedAt = new Date().toISOString();
    this.transition(u, 'ESCALATED', 'SYSTEM', undefined, note);
    this.transition(u, 'OPERATOR_QUEUE', 'SYSTEM');
    this.log.warn(`KUYRUK: ${u.ev.type} P${u.ev.priority} olay=${u.ev.id}`);
  }

  /**
   * Cihaz sorusuna cevap (CANCEL / OK). İnceleme bulgusu 9: cevap soruya bağlanır —
   *  - sunucuya soru açıldıktan SONRA ulaşmış olmalı (receivedAt ≥ DEVICE_PROMPT geçişi; sunucu saati). Geciken veya
   *    outbox'tan yeniden teslim edilen eski bir cevap sonradan açılan yeni olayı iptal etmez;
   *  - cihaz `payload.eventId` gönderiyorsa açık olayla aynı olmalı;
   *  - cihazda sorudan önce verilmiş olmamalı (answerOutdated).
   * Uymayan cevap yok sayılır (audit `event.answer_ignored`). Tek istisna, çevrimdışı saatin kendi düşmesine verdiği
   * iptaldir (offlineCancel): düşmeyle aynı partide, yani sorudan önce ulaşır.
   */
  private async onUserAnswer(s: Signal, fact?: DeviceFact, answeredPrompt = false) {
    // Transaction dışında okunur: hata cevabı da olayı da bozmasın.
    const answeredOnDevice = Date.parse((await this.pressedAt(s)).signalAt ?? '') || receivedMs(s);
    await this.withOpenEvent(s.protectedPersonId, async (u) => {
      // Operatörün kendi sorusunun cevabı ayrıca kaydedildi (PROMPT_ANSWERED): "geç cevap" sayılmaz.
      if (!answeredPrompt && ALARM_TYPES.has(u.ev.type) && (await this.lateAnswer(u, s, answeredOnDevice))) return;
      // Yalnız cihaz sorusu cevaplanır; WATCH_OFF beklemesi saat takılınca (ON_BODY), KAPSAMA BOŞLUĞU kapsama
      // geri gelince kapanır.
      if (u.ev.state !== 'DEVICE_PROMPT' || NOT_DEVICE_ANSWERABLE.has(u.ev.type)) return;
      const askedAt = promptedAt(u.ev);
      const answeredAt = s.receivedAt ?? s.occurredAt;
      const forEvent = payloadText(s, 'eventId');
      // T-088 (S3.6): soru penceresi içinde ve yalnız izinli cihazdan (alarmı açan, takılı A sınıfı, telefon "İyiyim").
      // Takılı / şarj / sınıf T-085 kapsama olgusundan (sinyal uygulandıktan sonra: sinyaldeki bilgi, yoksa son bilinen).
      const allowed = answerAllowed(u.ev.sourceDeviceIds, {
        deviceId: s.deviceId,
        device: fact,
        role: s.source?.role,
        screen: s.payload?.screen,
      });
      // Cevap hangi düşmeye ait: saat iptalinde ilk FALL'un anahtarını (`sourceSignalId`) taşır. Tamponda kalmış eski
      // bir düşmenin iptali, yeni düşmenin sorusu açıkken ulaşırsa yeni olayı kapatmamalı.
      const forSignal = payloadText(s, 'sourceSignalId');
      const early = !!askedAt && Date.parse(answeredAt) < Date.parse(askedAt);
      const outdated = await this.answerOutdated(u, s, answeredOnDevice, askedAt ?? u.ev.createdAt);
      const offline = early && !outdated && (await this.offlineCancel(u, s, askedAt!));
      const reason =
        (forEvent !== undefined && forEvent !== u.ev.id) ||
        (forEvent === undefined && forSignal !== undefined && !u.ev.sourceSignalIds.includes(forSignal))
          ? 'OTHER_EVENT'
          : outdated || (early && !offline)
            ? 'BEFORE_PROMPT'
            : u.ev.devicePromptUntil && Date.parse(answeredAt) > Date.parse(u.ev.devicePromptUntil)
              ? 'AFTER_PROMPT'
              : !allowed
                ? 'DEVICE_NOT_ALLOWED'
                : null;
      if (reason) {
        await this.repo.insertAudit(u.tx, {
          actorKind: 'SYSTEM',
          action: 'event.answer_ignored',
          entityId: u.ev.id,
          data: { reason, kind: s.kind, idempotencyKey: s.idempotencyKey },
        });
        this.log.warn(`Cevap yok sayıldı (${reason}) olay=${u.ev.id}`);
        return;
      }
      if (offline)
        await this.repo.insertAudit(u.tx, {
          actorKind: 'SYSTEM',
          action: 'event.answer_accepted',
          entityId: u.ev.id,
          data: { reason: 'OFFLINE_CANCEL', kind: s.kind, idempotencyKey: s.idempotencyKey },
        });
      u.ev.cancelledByDeviceId = s.deviceId;
      this.transition(u, 'CANCELLED_BY_USER', 'USER', s.deviceId, 'kullanıcı iyiyim dedi');
      this.close(u, 'FALSE_ALARM', 'kullanıcı iptali', 'SYSTEM', undefined, 'USER_CANCEL');
      u.after.push(() => this.cancelWaitTimers(u.ev.id));
      // T-088 (S3.6): doğrulanmış düşme başka bir cihazdan iptal edildi (bir cihazın alarmını öteki kapattı) → olay
      // kapanır ama aynı gün P4 takip araması planlanır (ucuz sigorta; kural paketi bayrağı).
      const f = fusionOf(this.pack);
      if (
        f.crossCancelFollowUp &&
        u.ev.corroboratedAt &&
        u.ev.type === 'FALL' &&
        u.ev.sourceDeviceIds.some((d) => d !== s.deviceId)
      ) {
        await this.repo.insertAudit(u.tx, {
          actorKind: 'SYSTEM',
          action: 'event.follow_up_planned',
          entityId: u.ev.id,
          data: { minutes: f.crossCancelFollowUpMin, reason: 'CROSS_DEVICE_CANCEL', by: s.deviceId },
        });
        const id = u.ev.id;
        u.after.push(() => this.timers.schedule(id, 'follow-up', f.crossCancelFollowUpMin * 60_000));
      }
    });
  }

  /**
   * T-102: olay kuyruğa düştükten (ya da operatör üstlendikten) sonra gelen "İyiyim". Olayı kapatmaz (karar
   * operatörün); denetime yazılır ve olaya not düşer. Başka alarmın cevabı ve alarmdan önce basılmış eski cevap not
   * düşürmez. Olay operatör yolundaysa true.
   */
  private async lateAnswer(u: Uow, s: Signal, answeredOnDevice: number): Promise<boolean> {
    if (u.ev.state !== 'OPERATOR_QUEUE' && !OPERATOR_STATES.has(u.ev.state)) return false;
    const forEvent = payloadText(s, 'eventId');
    const forSignal = payloadText(s, 'sourceSignalId');
    const other = forEvent ? forEvent !== u.ev.id : !!forSignal && !u.ev.sourceSignalIds.includes(forSignal);
    if (other || (await this.answerOutdated(u, s, answeredOnDevice, u.ev.signalAt ?? u.ev.createdAt))) {
      await this.repo.insertAudit(u.tx, {
        actorKind: 'SYSTEM',
        action: 'event.answer_ignored',
        entityId: u.ev.id,
        data: { reason: other ? 'OTHER_EVENT' : 'BEFORE_PROMPT', kind: s.kind, idempotencyKey: s.idempotencyKey },
      });
      return true;
    }
    await this.repo.insertAudit(u.tx, {
      actorKind: 'USER',
      actorId: s.deviceId,
      action: 'event.late_answer',
      entityId: u.ev.id,
      data: { kind: s.kind, state: u.ev.state, idempotencyKey: s.idempotencyKey },
    });
    this.note(u, 'O-NOTE-LATE-OK', true);
    return true;
  }

  /**
   * Tamponda kalıp geç ulaşan eski "iyiyim" yeni alarmı kapatmasın:
   *  - aynı cihazda bu olayın alarmından önce verilmiş (iki an da aynı cihaz saatiyle ölçülür, saat farkı etkilemez);
   *  - alarmı başka cihaz da verdiyse ve cevap olayı açan alarma ya da olayın kendisine bağlı değilse (`sourceSignalId`,
   *    `eventId`): saat kayması düşülmüş anı `since`'ten 2 dk'dan fazla önce.
   */
  private async answerOutdated(u: Uow, s: Signal, answeredOnDevice: number, since: string): Promise<boolean> {
    const mine = await this.repo.alarmsOfDevice(u.tx, u.ev.sourceSignalIds, s.deviceId);
    if (mine.some((a) => a.at > Date.parse(s.occurredAt))) return true;
    if (payloadText(s, 'eventId') === u.ev.id || payloadText(s, 'sourceSignalId') === u.ev.sourceSignalIds[0])
      return false;
    if (this.onlySource(u.ev, s.deviceId)) return false;
    return answeredOnDevice < Date.parse(since) - ANSWER_CLOCK_SLACK_MS;
  }

  /** Olayı bildiren tek cihaz bu mu (0031 öncesi listesiz olayda hayır). */
  private onlySource(ev: EventRecord, deviceId: string): boolean {
    return ev.sourceDeviceIds.length > 0 && ev.sourceDeviceIds.every((d) => d === deviceId);
  }

  /**
   * Karar H12 (docs/07 S3.6): çevrimdışı saat düşmeyi ve kendi iptalini birlikte getirdi; iptal sorudan önce ulaşmış
   * görünür. Olayı bildiren tek cihaz oysa, iptal bu olayın düşmesini gösteriyorsa ve cihaz saatiyle düşmeden sonraki
   * soru süresi + 2 dk içindeyse geçerlidir. T-113: hareketsizlik de öyle, yalnız cevap olayı açan alarmınsa. SOS'ta
   * hiç geçerli değildir.
   */
  private async offlineCancel(u: Uow, s: Signal, askedAt: string): Promise<boolean> {
    const forSignal = payloadText(s, 'sourceSignalId');
    if (!forSignal || !u.ev.devicePromptUntil || !this.onlySource(u.ev, s.deviceId)) return false;
    const alarm = (await this.repo.alarmsOfDevice(u.tx, u.ev.sourceSignalIds, s.deviceId)).find(
      (a) =>
        a.key === forSignal &&
        (a.kind === 'FALL' ||
          (a.kind === 'INACTIVITY' && u.ev.type === 'INACTIVITY' && forSignal === u.ev.sourceSignalIds[0])),
    );
    if (!alarm) return false;
    const after = Date.parse(s.occurredAt) - alarm.at;
    const windowMs = Date.parse(u.ev.devicePromptUntil) - Date.parse(askedAt);
    return after > 0 && after <= windowMs + ANSWER_CLOCK_SLACK_MS;
  }

  /**
   * Saat takıldı (ON_BODY) veya şarja takıldı (CHARGE_START, T-086): bekleyen / kuyruktaki WATCH_OFF kapanır. Acil
   * teyidinden sonra kuyruğa dönmüş ya da kişinin yardım istediği olay kapanmaz: karar operatörün (T-102).
   */
  private async autoCloseWatchOff(subject: string, note: string) {
    await this.withOpenEvent(subject, async (u) => {
      if (u.ev.type !== 'WATCH_OFF' || operatorOnly(u.ev)) return;
      if (u.ev.state !== 'DEVICE_PROMPT' && u.ev.state !== 'OPERATOR_QUEUE') return;
      if (u.ev.state === 'DEVICE_PROMPT') this.transition(u, 'CANCELLED_BY_USER', 'USER', undefined, note);
      else {
        this.transition(u, 'OPERATOR_ASSIGNED', 'SYSTEM');
        this.transition(u, 'CONFIRMED_OK', 'SYSTEM', undefined, note);
      }
      this.close(u, 'OK', note, 'SYSTEM');
      u.after.push(() => this.cancelWaitTimers(u.ev.id));
    });
  }

  private async cancelWaitTimers(eventId: string) {
    await Promise.all(WAIT_TIMERS.map((k) => this.timers.cancel(eventId, k)));
    await this.screener?.abort(eventId); // T-072: bekleyen ön eleme iptal, süren arama kapanır
  }

  // ---- Konsol tarafı (E-02, E-07; T-021 zincir bunun üstünde) ----

  /**
   * Operatör işlemi: olay kilitlenir, sahiplik denetlenir, operatör kilidi (lock_until) uzatılır, fn aynı
   * transaction'da çalışır (zincir adımları + olay geçişleri + outbox birlikte yazılır). claim: kuyruktaki olayı
   * üstlenir (aynı operatöre tekrar → aynı sonuç; başkasında → 409).
   */
  async operate<T>(
    id: string,
    operatorId: string,
    fn: (c: OperatorCtx) => Promise<T>,
    /**
     * `accept: false`: okuma veya sistem işlemi (kişi kartı, 112 metni, kalp atışı, yeniden planlama) otomatik atama
     * teklifini kabul etmez; kabul operatörün eylemidir (üstlen, ara, sonuç, metni okudum, kapat).
     * `resume`: teklif değil, olayın önceki operatörüne geri verilmesi (devir yarıda kaldı): acil teyidi hemen sürer.
     */
    opts: { claim?: boolean; now?: Date; accept?: boolean; resume?: boolean } = {},
  ): Promise<T> {
    const now = opts.now ?? new Date();
    const found = await this.withEvent(id, async (u) => {
      if (opts.claim) {
        if (u.ev.state === 'OPERATOR_QUEUE') {
          u.ev.operatorId = operatorId;
          this.transition(u, 'OPERATOR_ASSIGNED', 'OPERATOR', operatorId);
        } else if (
          OPERATOR_STATES.has(u.ev.state) &&
          u.ev.operatorId !== operatorId &&
          (!u.ev.lockUntil ||
            new Date(u.ev.lockUntil) <= now ||
            (await this.repo.offerIgnored(u.tx, u.ev.id, u.ev.operatorId, now)))
        ) {
          // Kilidi dolmuş (veya amirce bırakılmış) olay devralınır; teyitli olay (CONFIRMED_*, DISPATCH) dahil —
          // durum değişmez, zincir yeni operatörle sürer. Kabul edilmeyen teklifi yinelenen olay da sahipsizdir:
          // üstlenen alır, teklif geri çekilir.
          await this.repo.withdrawAssignment(u.tx, u.ev.id, now);
          const previous = u.ev.operatorId ?? null;
          await this.repo.insertAudit(u.tx, {
            actorKind: 'OPERATOR',
            actorId: operatorId,
            action: 'event.taken_over',
            entityId: u.ev.id,
            data: { from: previous, state: u.ev.state },
          });
          u.ev.operatorId = operatorId;
          u.publishes.push({
            topic: TOPICS.eventUpdated,
            payload: { eventId: u.ev.id, operatorId, previousOperatorId: previous, reason: 'TAKEN_OVER' },
          });
        } else if (u.ev.operatorId !== operatorId || !OPERATOR_STATES.has(u.ev.state)) {
          throw fail(ConflictException, u.ev.operatorId ? 'O-ERR-TAKEN' : 'O-ERR-NOT-QUEUED');
        }
      } else if (u.ev.operatorId !== operatorId || !OPERATOR_STATES.has(u.ev.state)) {
        throw fail(ConflictException, 'O-ERR-NOT-YOURS');
      }
      u.ev.lockUntil = new Date(now.getTime() + operatorLockMs(u.ev.priority)).toISOString();
      u.dirty = true;
      // Otomatik atama: operatör olayı açtı (üstlen / kalp atışı / adım) → teklif kabul edildi.
      if (opts.accept !== false && (await this.repo.acceptAssignment(u.tx, u.ev.id, operatorId, now)))
        u.publishes.push({
          topic: TOPICS.eventUpdated,
          payload: { eventId: u.ev.id, operatorId, reason: 'ASSIGNMENT_ACCEPTED' },
        });
      // T-102: acil teyidinden sonra kuyruğa dönmüş olay yeniden sahiplenildi: teyit sürer, 112 adımı sıradadır ve olay
      // "iyi" diye kapatılamaz.
      if ((opts.accept !== false || opts.resume) && u.ev.state === 'OPERATOR_ASSIGNED' && emergencyConfirmed(u.ev))
        this.transition(u, 'CONFIRMED_EMERGENCY', 'OPERATOR', operatorId, 'acil teyidi sürüyor');
      const ctx: OperatorCtx = {
        ev: u.ev,
        tx: u.tx,
        now,
        rule: ruleFor(this.pack, u.ev.type),
        rulesVersion: this.pack.version,
        transition: (to, note) => this.transition(u, to, 'OPERATOR', operatorId, note),
        publish: (topic, payload) => u.publishes.push({ topic, payload }),
        finish: (outcome, note, hours, notified112) => this.finish(u, operatorId, outcome, note, hours, notified112),
      };
      return { value: await fn(ctx) };
    });
    if (!found) throw fail(NotFoundException, 'O-ERR-EVENT-NOT-FOUND');
    return found.value;
  }

  /**
   * Otomatik atama (0039): kuyruktaki olayı operatöre verir. `guard` aynı transaction'da operatörü kilitleyip uygun
   * olduğunu doğrular ve teklifi yazar (iki API sunucusu aynı operatöre iki olay veremez). Olay artık kuyrukta değilse
   * veya operatör uygun değilse false.
   */
  async assignAuto(id: string, operatorId: string, guard: (tx: Tx) => Promise<boolean>, now = new Date()) {
    const r = await this.withEvent(id, async (u) => {
      if (u.ev.state !== 'OPERATOR_QUEUE' || !(await guard(u.tx))) return false;
      u.ev.operatorId = operatorId;
      u.ev.lockUntil = new Date(now.getTime() + operatorLockMs(u.ev.priority)).toISOString();
      u.dirty = true;
      this.transition(u, 'OPERATOR_ASSIGNED', 'SYSTEM', undefined, 'otomatik atama');
      await this.repo.insertAudit(u.tx, {
        actorKind: 'SYSTEM',
        action: 'event.auto_assigned',
        entityId: u.ev.id,
        data: { operatorId },
      });
      return true;
    });
    return r === true;
  }

  /**
   * Cevapsız atama: olay hâlâ bu operatörde ve OPERATOR_ASSIGNED ise kuyruğa döner (amire O-ASSIGN-MISSED). `decide`
   * (otomatik atama) aynı transaction'da teklif satırını sonuçlandırır; false dönerse (teklif bu arada kabul edildi)
   * olaya dokunulmaz. Olay bu
   * arada el değiştirdiyse veya ilerlediyse dokunulmaz, false.
   */
  async revokeAssignment(
    id: string,
    operatorId: string,
    now = new Date(),
    decide?: (tx: Tx, mine: boolean) => Promise<boolean>,
  ) {
    const r = await this.withEvent(id, async (u) => {
      const mine = u.ev.state === 'OPERATOR_ASSIGNED' && u.ev.operatorId === operatorId;
      // Teklif satırı olay kilidi altında sonuçlanır (kabul de bu kilitle yazılır): araya giren kabul varsa iade yok.
      if (decide && !(await decide(u.tx, mine))) return false;
      if (!mine) return false;
      u.ev.operatorId = undefined;
      u.ev.lockUntil = undefined;
      u.dirty = true;
      this.transition(u, 'OPERATOR_QUEUE', 'SYSTEM', undefined, 'atama cevapsız');
      const alert: SupervisorAlert = {
        code: 'O-ASSIGN-MISSED',
        eventId: u.ev.id,
        eventType: u.ev.type,
        operatorId,
        at: now.toISOString(),
      };
      u.publishes.push({ topic: TOPICS.supervisorAlert, payload: alert });
      return true;
    });
    return r === true;
  }

  async claim(id: string, operatorId: string): Promise<EventRecord> {
    return this.operate(id, operatorId, async (c) => c.ev, { claim: true });
  }

  async closeByOperator(id: string, operatorId: string, outcome: string, note?: string): Promise<EventRecord> {
    return this.operate(id, operatorId, async (c) => {
      await c.finish(outcome, note);
      return c.ev;
    });
  }

  /**
   * E-07 kapatma: bulunulan duruma göre CONFIRMED_* / DISPATCH üzerinden CLOSED. Takip araması (T-024): EMERGENCY'de
   * zorunlu (verilmezse kuralın followUpAfterHours'u, o da yoksa 24 saat); diğer sonuçlarda istenirse.
   */
  /**
   * Kapanış. Acil teyitli olay yalnız 112 gerçekten arandıysa DISPATCH üzerinden kapanır (zincirde 112 adımı ulaşıldı
   * → zaten DISPATCH; zincir dışında arandıysa `notified112`). 112 aranmadan acil kapanış (aile kendi götürdü vb.)
   * DISPATCH'siz: sahte 112 süreci ve aileye "ambulans yolda" gitmez; audit `event.closed_without_112` + amir uyarısı.
   */
  private async finish(
    u: Uow,
    operatorId: string,
    outcome: string,
    note?: string,
    followUpAfterHours?: number,
    notified112 = false,
  ) {
    if (!CLOSE_OUTCOMES.has(outcome)) throw fail(BadRequestException, 'O-ERR-RESULT-INVALID');
    // T-102: gerçek olay "test" diye kapatılırsa ne yanlış alarm sayılır ne takip doğar; alarm izsiz kaybolur.
    if (outcome === 'TEST' && !u.ev.isTest) throw fail(BadRequestException, 'O-ERR-CLOSE-NOT-TEST');
    if (
      followUpAfterHours !== undefined &&
      (!Number.isInteger(followUpAfterHours) || followUpAfterHours < 1 || followUpAfterHours > MAX_FOLLOW_UP_HOURS)
    )
      throw fail(BadRequestException, 'O-ERR-FOLLOW-UP-RANGE', { max: MAX_FOLLOW_UP_HOURS });
    const op = (to: EventState, n?: string) => this.transition(u, to, 'OPERATOR', operatorId, n);
    const emergency = outcome === 'EMERGENCY';
    // Denetim bulgu 4: ulaşılamayan gerçek olay. 112 arandıysa türü ne olursa olsun acil yolu (DISPATCH, ambulans
    // takibi). Aranmadıysa P1/P2 olay (türü ne olursa olsun) kapanır ama audit + amir uyarısı: sessiz kapanış olmasın.
    const unreachable = outcome === 'UNREACHABLE' && !u.ev.isTest;
    const unreachableAlarm = unreachable && (u.ev.priority <= 2 || ALARM_TYPES.has(u.ev.type) || helpAsked(u.ev));
    switch (u.ev.state) {
      case 'OPERATOR_ASSIGNED':
      case 'CONTACT_CHAIN':
        if (emergency) op('CONFIRMED_EMERGENCY', note);
        else if (unreachable && notified112) op('CONFIRMED_EMERGENCY', 'ulaşılamadı; 112 arandı');
        else if (outcome === 'UNREACHABLE') {
          if (u.ev.state === 'OPERATOR_ASSIGNED') op('CONTACT_CHAIN');
        } else op('CONFIRMED_OK', note);
        break;
      case 'CONFIRMED_OK':
        if (emergency) throw fail(ConflictException, 'O-ERR-CLOSE-CONFIRMED-OK');
        break;
      case 'CONFIRMED_EMERGENCY':
      case 'DISPATCH':
        if (!emergency) throw fail(ConflictException, 'O-ERR-CLOSE-EMERGENCY-ONLY');
        break;
      default:
        throw fail(ConflictException, 'O-ERR-CLOSE-STATE');
    }
    // T-102: gerçek P1/P2 "iyi" kapanıyor ama kişinin kendisiyle konuşulmamış (yakını "iyi" dedi, saat dinlendi vb.).
    // Engellenmez; operatör gerekçe yazar ve amire kayıt düşer.
    if (
      GOOD_OUTCOMES.has(outcome) &&
      !u.ev.isTest &&
      u.ev.priority <= 2 &&
      !(await this.repo.reachedPerson(u.tx, u.ev.id))
    ) {
      if (!note?.trim()) throw fail(BadRequestException, 'O-ERR-CLOSE-REASON');
      const at = new Date().toISOString();
      await this.repo.insertAudit(u.tx, {
        actorKind: 'OPERATOR',
        actorId: operatorId,
        action: 'event.closed_unverified',
        entityId: u.ev.id,
        data: { type: u.ev.type, outcome },
      });
      await raiseSupervisorAlert(u.tx, this.outbox, {
        code: 'O-CLOSE-UNVERIFIED',
        eventId: u.ev.id,
        eventType: u.ev.type,
        operatorId,
        at,
        dedupeKey: `close-unverified:${u.ev.id}`,
      });
    }
    if (u.ev.state === 'CONFIRMED_EMERGENCY') {
      if (notified112) op('DISPATCH', '112 arandı (zincir dışında)');
      else {
        await this.repo.insertAudit(u.tx, {
          actorKind: 'OPERATOR',
          actorId: operatorId,
          action: 'event.closed_without_112',
          entityId: u.ev.id,
          data: { type: u.ev.type },
        });
        if (!u.ev.isTest) {
          const alert: SupervisorAlert = {
            code: 'O-CLOSE-NO-112',
            eventId: u.ev.id,
            eventType: u.ev.type,
            operatorId,
            at: new Date().toISOString(),
          };
          u.publishes.push({ topic: TOPICS.supervisorAlert, payload: alert });
        }
      }
    }
    if (unreachableAlarm && !notified112) {
      await this.repo.insertAudit(u.tx, {
        actorKind: 'OPERATOR',
        actorId: operatorId,
        action: 'event.closed_without_112',
        entityId: u.ev.id,
        data: { type: u.ev.type, outcome },
      });
      const alert: SupervisorAlert = {
        code: 'O-CLOSE-UNREACHABLE-NO-112',
        eventId: u.ev.id,
        eventType: u.ev.type,
        operatorId,
        at: new Date().toISOString(),
      };
      u.publishes.push({ topic: TOPICS.supervisorAlert, payload: alert });
    }
    u.ev.lockUntil = undefined;
    this.close(u, outcome, note ?? '', 'OPERATOR', operatorId);
    const hours = emergency
      ? (followUpAfterHours ?? ruleFor(this.pack, u.ev.type)?.followUpAfterHours ?? DEFAULT_FOLLOW_UP_HOURS)
      : followUpAfterHours;
    // T-063: test olayı gerçek takip araması (FOLLOW_UP, gerçek metrik) doğurmaz.
    if (hours && !u.ev.isTest) {
      await this.repo.insertAudit(u.tx, {
        actorKind: 'OPERATOR',
        actorId: operatorId,
        action: 'event.follow_up_planned',
        entityId: u.ev.id,
        data: { hours },
      });
      const id = u.ev.id;
      u.after.push(() => this.timers.schedule(id, 'follow-up', hours * 3600 * 1000));
    }
  }

  /**
   * Operatördeki olayı kuyruğa döndürür. Acil teyidi verilmiş ama 112 aranmamış olay kuyruğun BAŞINA döner: türü ne
   * olursa olsun P1 (kuyruk önce önceliğe bakar; üstlenme hedefi ve kilit süresi de önceliktendir). CONFIRMED_OK ve
   * DISPATCH dönmez (false). Zincir ve teyit kaldığı yerden sürer.
   */
  private async requeue(u: Uow, actorKind: ActorKind, actorId: string | undefined, note: string): Promise<boolean> {
    if (u.ev.state !== 'OPERATOR_ASSIGNED' && u.ev.state !== 'CONTACT_CHAIN' && u.ev.state !== 'CONFIRMED_EMERGENCY')
      return false;
    if (emergencyConfirmed(u.ev)) {
      u.ev.headOfQueue = true;
      if (u.ev.priority > 1 && !u.ev.isTest) await this.raisePriority(u, 1, 'EMERGENCY_CONFIRMED');
    }
    u.ev.operatorId = undefined;
    u.ev.lockUntil = undefined;
    u.dirty = true;
    this.transition(u, 'OPERATOR_QUEUE', actorKind, actorId, note);
    return true;
  }

  private lockLost(u: Uow, operatorId: string | undefined, now: Date) {
    return raiseSupervisorAlert(u.tx, this.outbox, {
      code: 'O-LOCK-LOST',
      eventId: u.ev.id,
      eventType: u.ev.type,
      ...(operatorId ? { operatorId } : {}),
      at: now.toISOString(),
      dedupeKey: `lock-lost:${u.ev.id}:${now.toISOString()}`,
    });
  }

  /**
   * D-04 operatör kilidi: süresi dolan olay kuyruğa döner (OPERATOR_ASSIGNED / CONTACT_CHAIN; T-102: 112 aranmamış
   * CONFIRMED_EMERGENCY kuyruğun başına), CONFIRMED_OK ve DISPATCH operatörde kalır; her durumda amir uyarısı yazılır.
   * Sahipsiz kaldıkça (kilit dolmuş ya da amir bırakmış) uyarı üstlenilene kadar yinelenir: DISPATCH dakikada bir,
   * CONFIRMED_OK (yalnız kapatılmayı bekler; sistem kendisi kapatmaz) 30 dk'da bir.
   */
  async releaseExpiredLocks(now = new Date()): Promise<number> {
    let n = 0;
    const free = (ev: EventRecord) => !ev.lockUntil || new Date(ev.lockUntil) <= now;
    const lost = async (u: Uow) => {
      const operatorId = u.ev.operatorId;
      if (!(await this.requeue(u, 'SYSTEM', undefined, 'operatör kilidi doldu'))) {
        u.ev.lockUntil = undefined;
        u.dirty = true;
      }
      await this.lockLost(u, operatorId, now);
      n++;
    };
    for (const id of await this.repo.expiredLockIds(now))
      await this.withEvent(id, async (u) => {
        if (u.ev.lockUntil && free(u.ev) && OPERATOR_STATES.has(u.ev.state)) await lost(u);
      });
    // Kilidi hiç olmayan (amir bıraktı, eski sürümden kaldı) acil olay da kuyruğa döner.
    for (const id of await this.repo.unattendedIds('CONFIRMED_EMERGENCY', now))
      await this.withEvent(id, async (u) => {
        if (u.ev.state === 'CONFIRMED_EMERGENCY' && free(u.ev)) await lost(u);
      });
    const repeats = [
      ['DISPATCH', LOCK_LOST_REPEAT_MS],
      ['CONFIRMED_OK', OK_LOST_REPEAT_MS],
    ] as const;
    for (const [state, every] of repeats)
      for (const id of await this.repo.unattendedIds(state, now))
        await this.withEvent(id, async (u) => {
          if (u.ev.state !== state || !free(u.ev)) return;
          const since = new Date(now.getTime() - every);
          if (await this.repo.alertedSince(u.tx, u.ev.id, 'O-LOCK-LOST', since)) return;
          await this.lockLost(u, u.ev.operatorId, now);
          n++;
        });
    if (n) this.log.warn(`Kilit: ${n} olay sahipsiz (kilit doldu)`);
    return n;
  }

  // ---- Bildirim isteği (T-053 tüketir) ----
  private async notify(
    tx: Tx,
    protectedPersonId: string,
    notices: Notice[],
    opts: { dedupeBase: string; legacyDedupeBase?: string; eventId?: string },
  ) {
    for (const n of notices) {
      const payload: NotifyRequest = {
        code: n.code,
        audience: n.audience,
        protectedPersonId,
        dedupeKey: `${opts.dedupeBase}:${n.code}`,
        ...(opts.legacyDedupeBase ? { legacyDedupeKey: `${opts.legacyDedupeBase}:${n.code}` } : {}),
        ...(opts.eventId ? { eventId: opts.eventId } : {}),
      };
      await this.outbox.publish(
        TOPICS.notifyRequested,
        this.envelope(TOPICS.notifyRequested, protectedPersonId, payload),
        tx,
      );
    }
  }

  // ---- Birim iş (unit of work) ----

  private uow(tx: Tx, ev: EventRecord, after: Uow['after'], isNew = false): Uow {
    return { tx, ev, isNew, dirty: false, transitions: [], publishes: [], after };
  }

  private newRecord(type: EventType, rule: Rule, s: EventSource, now: Date): EventRecord {
    return {
      id: uuidv7(),
      protectedPersonId: s.protectedPersonId,
      type,
      priority: s.direct ? 1 : (s.priority ?? rule.priority),
      state: 'CREATED',
      createdAt: now.toISOString(),
      location: s.location ?? undefined,
      sourceSignalIds: [s.sourceId],
      sourceDeviceIds: s.deviceId ? [s.deviceId] : [],
      isTest: type === 'TEST',
      ...(s.headOfQueue ? { headOfQueue: true } : {}),
      signalAt: s.signalAt ?? null,
      notes: [...(s.notes ?? []), ...(s.clockUnsure && ALARM_TYPES.has(type) ? [CLOCK_UNSURE_NOTE] : [])].map(
        (code) => ({ code, at: now.toISOString() }),
      ),
      alarmCount: ALARM_TYPES.has(type) ? 1 : 0,
      lastAlarmSource: ALARM_TYPES.has(type) ? 1 : 0,
      transitions: [],
    };
  }

  /** Olayı kilitleyip fn'i çalıştırır, değişiklikleri tek transaction'da yazar. Olay yoksa null. */
  private async withEvent<T>(id: string, fn: (u: Uow) => Promise<T>): Promise<T | null | undefined> {
    return this.unitOfWork((tx) => this.repo.findForUpdate(tx, id), fn);
  }

  private async withOpenEvent<T>(protectedPersonId: string, fn: (u: Uow) => Promise<T>) {
    return this.unitOfWork((tx) => this.repo.findOpenForUpdate(tx, protectedPersonId), fn);
  }

  private async unitOfWork<T>(
    load: (tx: Tx) => Promise<EventRecord | null>,
    fn: (u: Uow) => Promise<T>,
  ): Promise<T | null | undefined> {
    const after: Uow['after'] = [];
    const result = await this.db.transaction(async (tx) => {
      const ev = await load(tx);
      if (!ev) return null;
      const u = this.uow(tx, ev, after);
      const r = await fn(u);
      await this.flush(u);
      return r;
    });
    await this.runAfter(after);
    return result;
  }

  private async runAfter(after: Uow['after']) {
    for (const a of after) await a().catch((e) => this.log.warn(`Commit sonrası iş başarısız: ${safeError(e)}`));
  }

  /**
   * Olayı kapatır. FALSE_ALARM (test olayı hariç) aynı transaction'da `event.false_alarm` yayınlar (T-071, D-07):
   * neden verilmezse operatör kapatması OPERATOR sayılır.
   */
  private close(
    u: Uow,
    outcome: string,
    reason: string,
    actorKind: 'SYSTEM' | 'OPERATOR',
    actorId?: string,
    cause?: FalseAlarmCause,
  ) {
    u.ev.confirmedOutcome = outcome;
    u.ev.closedAt = new Date().toISOString();
    u.ev.closeReason = reason;
    this.transition(u, 'CLOSED', actorKind, actorId, reason);
    u.publishes.push({ topic: TOPICS.eventClosed, payload: u.ev });
    const why = cause ?? (actorKind === 'OPERATOR' ? 'OPERATOR' : undefined);
    if (outcome === 'FALSE_ALARM' && why && !u.ev.isTest) {
      const fa: FalseAlarm = {
        protectedPersonId: u.ev.protectedPersonId,
        eventId: u.ev.id,
        eventType: u.ev.type,
        cause: why,
        at: u.ev.closedAt,
      };
      u.publishes.push({ topic: TOPICS.eventFalseAlarm, payload: fa });
    }
  }

  private transition(u: Uow, to: EventState, actorKind: ActorKind, actorId?: string, note?: string) {
    const from = u.transitions.length || !u.isNew || u.ev.transitions.length ? u.ev.state : undefined;
    if (from) assertTransition(from, to);
    u.ev.state = to;
    const t: TransitionRecord = { id: uuidv7(), from, to, actorKind, actorId, at: new Date().toISOString(), note };
    u.ev.transitions.push(t);
    u.transitions.push(t);
    u.publishes.push({
      topic: TOPICS.eventTransitioned,
      payload: { eventId: u.ev.id, from, to, note, actorKind, actorId, at: t.at },
    });
  }

  private envelope<T>(topic: string, subject: string, payload: T): KafkaEnvelope<T> {
    return {
      eventId: uuidv7(),
      type: topic,
      version: 1,
      occurredAt: new Date().toISOString(),
      countryCode: this.pack.country,
      subjectUserId: subject,
      payload,
    };
  }

  /** Olay satırı + geçişler + audit + outbox — çağıranın transaction'ında. */
  private async flush(u: Uow) {
    if (u.isNew) {
      await this.repo.insert(u.tx, u.ev);
      u.isNew = false;
    } else if (u.dirty || u.transitions.length || u.publishes.length) await this.repo.update(u.tx, u.ev);
    await this.repo.insertTransitions(u.tx, u.ev.id, u.transitions);
    for (const p of u.publishes) {
      const payload = p.payload === u.ev ? { ...u.ev, transitions: undefined } : p.payload;
      await this.outbox.publish(p.topic, this.envelope(p.topic, u.ev.protectedPersonId, payload), u.tx);
    }
    u.dirty = false;
    u.transitions = [];
    u.publishes = [];
  }
}
