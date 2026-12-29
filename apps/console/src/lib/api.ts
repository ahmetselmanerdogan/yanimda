import type {
  AdminCoverageMetrics,
  ChainStep,
  ChainView,
  CoverageView,
  EventState,
  EventType,
  EventVitalsView,
  LadderView,
  PartnerHealth,
  StepAssessment,
  StepResult,
  SupervisorCoverage,
  SupervisorCoverageBoard,
  VitalReview,
  WorkOrder,
} from '@yanimda/contracts';

import { runtimeConfig } from './config';
import { has, hasVars, t } from './i18n';

export interface AutoAssignState {
  enabled: boolean;
  changedAt: string | null;
  changedBy: string | null;
  last24h: { offered: number; accepted: number; missed: number; acceptP50Sec: number | null };
}

export interface QueueItem {
  eventId: string;
  type: EventType;
  priority: number;
  state: EventState;
  createdAt: string;
  escalatedAt: string | null;
  lockedBy: string | null;
  lockUntil: string | null;
  isTest: boolean;
  /** T-092: P2 değer kombinasyonu aynı öncelikte önce (sunucu sırasıyla aynı). */
  headOfQueue?: boolean;
  /** T-102: acil teyidi verildi; olay kuyruğa dönse de true kalır. */
  emergencyConfirmed?: boolean;
  /** T-106: aileye acil bildirim ulaşmadı; değişince satır canlı yenilenir. */
  familyUnreachableAt?: string | null;
  /** 0039 otomatik atama: `lockedBy` bu ana kadar kabul etmezse olay kuyruğa döner. */
  offerUntil?: string | null;
  /** T-108: 112 son sınırı (kuyruk satırında geri sayım); kişiye ulaşıldıysa null, eski API'de yok. */
  call112DeadlineAt?: string | null;
  /** T-108: alarmın cihazdaki anı; alım (createdAt) gecikmişse satırda gösterilir. */
  signalAt?: string | null;
  /** T-113: açık olaya sonradan eklenen alarm sayısı (yardım düğmesine yeniden basış); eski API'de yok. */
  repeatCount?: number;
  person: { displayName: string; age: number | null } | null;
}

export interface Transition {
  from?: EventState;
  to: EventState;
  actorKind: string;
  actorId?: string;
  at: string;
  note?: string;
}

export interface EventRecord {
  id: string;
  protectedPersonId: string;
  type: EventType;
  priority: number;
  state: EventState;
  createdAt: string;
  escalatedAt?: string;
  operatorId?: string;
  lockUntil?: string;
  isTest: boolean;
  /** T-088/T-089 (S3.7, S7.1): birleştirilmiş konum; `at` konumun anı, `source` GPS / ağ / telefon. */
  location?: {
    lat: number;
    lng: number;
    accuracyM?: number;
    source?: 'GPS' | 'NETWORK' | 'PHONE';
    at?: string;
  } | null;
  /** Kaynak sinyal / zamanlayıcı kimlikleri (ör. `wellness:<id>` düzenli arama). */
  sourceSignalIds?: string[];
  /** T-088: olayı bildiren cihazlar ve iptal eden cihaz (cihaz şeridinde rozet). */
  sourceDeviceIds?: string[];
  cancelledByDeviceId?: string;
  transitions: Transition[];
  /** T-108: alarmın cihazdaki anı. */
  signalAt?: string | null;
  /** T-108: sunucunun olaya düştüğü notlar (katalog kodu, ör. geç gelen "İyiyim"). */
  notes?: { code: string; at: string }[] | null;
  /** T-106: aileye acil bildirim ulaşmadı; geç teslimde yeniden null. */
  familyUnreachableAt?: string | null;
}

/** T-040 olay anında kişi kartı: yalnız olayı yürüten operatöre; tıbbi özet burada çözülür (sunucu audit'e yazar). */
export interface PersonCard {
  displayName: string;
  age: number | null;
  address: string | null;
  location: { lat: number; lng: number } | null;
  doorAccessNote: string | null;
  /** T-089 (S7.7): aynı adreste etkin başka korunan kişi (yalnız ad ve açık olayı; sağlık verisi yok). */
  sameAddress?: { protectedPersonId: string; displayName: string; openEventId: string | null }[];
  medical: {
    conditions: string[];
    medications: string[];
    allergies: string[];
    bloodType: string | null;
    notes: string | null;
  } | null;
}

export type CallStatus =
  'queued' | 'ringing' | 'in-progress' | 'completed' | 'busy' | 'no-answer' | 'failed' | 'canceled';
/** T-050 CPaaS araması (numarasız). */
export interface CallView {
  id: string;
  stepN: number;
  status: CallStatus;
  answered: boolean;
  suggestedResult: 'REACHED' | 'NO_ANSWER' | 'BUSY' | 'WRONG_NUMBER' | null;
  durationSec: number | null;
  recorded: boolean;
  /** T-051: görüşme konferansta, aranan beklemede, konferansa eklenen yakın sayısı. */
  conference?: boolean;
  held?: boolean;
  parties?: number;
  error: string | null;
  createdAt: string;
}
/** T-051 `GET /v1/telephony/token`: yazılım telefonu (Twilio Voice) token'ı; sahte sağlayıcıda sahte. */
export interface VoiceToken {
  provider: 'twilio' | 'fake';
  identity: string;
  token: string;
  ttlSec: number;
  expiresAt: string;
}
export const CALL_ACTIVE: CallStatus[] = ['queued', 'ringing', 'in-progress'];

/** T-108: dört soru ("beni duyuyor musunuz" …) cevabı. */
export type TriageAnswer = 'YES' | 'NO' | 'UNKNOWN';
export const TRIAGE_KEYS = ['conscious', 'breathing', 'bleedingOrPain', 'fell'] as const;
export type StepTriage = Record<(typeof TRIAGE_KEYS)[number], TriageAnswer>;
/** T-108: adımda aranacak kişi (numarasız); yalnız olayı yürüten operatöre. */
export interface StepParty {
  name: string | null;
  relation: string | null;
  hasKey: boolean;
  arrivalMin: number | null;
}
/** Sözleşmedeki adım + T-108 alanları (hepsi isteğe bağlı: eski API vermez). */
interface StepExtra {
  party?: StepParty | null;
  withPerson?: boolean;
  reopenedAt?: string;
  triage?: StepTriage;
}
export type StepView = Omit<ChainStep, keyof StepExtra> & StepExtra;
export type ChainViewX = Omit<ChainView, 'steps'> & { steps: StepView[] };

export interface EventLocation {
  state: 'HOME' | 'AWAY' | 'UNKNOWN';
  distanceM: number | null;
  accuracyM: number | null;
  ageMin: number | null;
  lat: number;
  lon: number;
}
export interface PersonFlags {
  noAddress: boolean;
  noContacts: boolean;
  /** Komşu var, yakın yok (eski API'de alan yok). */
  neighborOnly?: boolean;
  outOfProvince: boolean;
  city: string | null;
  directNumber: string | null;
}
export interface TimelineItem {
  at: string;
  from: EventState | null;
  to: EventState;
  /** SYSTEM, USER, FAMILY ya da operatör kimliği. */
  actor: string;
  note: string | null;
}

export interface EventWithChain {
  event: EventRecord;
  chain: ChainViewX | null;
  calls?: CallView[];
  /** T-087/T-088: 112 son sınırı, "2 cihaz", olası acil durum, Apple akışı. */
  ladder?: LadderView;
  // T-108 operatör kartı; eski API'de yok, ekran o bölümü çizmez.
  location?: EventLocation | null;
  personFlags?: PersonFlags;
  hold?: { reason: 'TRAVEL' | 'HOSPITAL'; until: string } | null;
  subscription?: { status: string | null; protectionActive: boolean } | null;
  timeline?: TimelineItem[];
  /** T-102: kişiyle görüşüldü (kapanış denetiminin kuralı); false iken P1/P2 "iyi" kapanışı gerekçe ister. */
  personReached?: boolean;
}

export type CloseOutcome = 'OK' | 'EMERGENCY' | 'FALSE_ALARM' | 'TEST' | 'UNREACHABLE';
export interface StepResultBody {
  result: StepResult;
  assessment?: StepAssessment;
  note?: string;
  reason?: string;
  /** T-108: yakın / komşu / anahtar sahibi kişinin yanında; "iyi" ancak o zaman teyittir. */
  withPerson?: boolean;
  triage?: StepTriage;
}

/** T-108: 112'ye doğrudan aktarma gerekçesi (zorunlu). */
export const ESCALATE_REASONS = ['UNREACHABLE', 'EMERGENCY_CONFIRMED', 'CONTACT_REQUESTED'] as const;
export type EscalateReason = (typeof ESCALATE_REASONS)[number];
/** T-108: numara gösterme gerekçesi (denetlenir). */
export const REVEAL_REASONS = ['CPAAS_DOWN', 'ASKED_BY_112', 'CALL_FAILED', 'OTHER'] as const;
export type RevealReason = (typeof REVEAL_REASONS)[number];
/** T-108: kapanışta aileye bırakılan özet. */
export const SUMMARY_CODES = ['F-SUM-OK', 'F-SUM-112', 'F-SUM-FALSE', 'F-SUM-UNREACHABLE'] as const;
export type SummaryCode = (typeof SUMMARY_CODES)[number];
export interface FamilySummary {
  code: SummaryCode;
  note?: string;
}

export interface DispatchScript {
  kind: 'dispatch112';
  code: string;
  fields: Record<string, string>;
  text: string;
  /** T-108: söylenecek sırayla satırlar; eski API'de yok (`text` gösterilir). */
  lines?: { key: string; text: string }[];
}

/** T-108 `GET /v1/ops/status`: kalıcı bantlar (5 sn'de bir). */
export interface OpsStatus {
  operatorsAvailable: number;
  waitingP1: number;
  cpaas: 'up' | 'down' | 'unknown';
  auth: 'ok' | 'grace';
}
export const BREAK_REASONS = ['MEAL', 'TRAINING', 'TECH'] as const;
export type BreakReason = (typeof BREAK_REASONS)[number];
/** T-108: gelen aramanın sahibi (rehberde eşleştiyse). */
export type CallerRole = 'ELDER' | 'CONTACT' | 'NEIGHBOR' | 'KEY_HOLDER';
export interface PersonHit {
  personId: string;
  name: string;
  district: string | null;
  phoneMasked: string | null;
}
export interface AvailableOperator {
  subject: string;
  name: string | null;
  openEvents: number;
}
export interface MissedCall {
  id: string;
  at: string;
  waitedSec: number;
}

/** T-074 amir panosu (`GET /v1/supervisor/dashboard`; canlıda WS `dashboard` mesajı, 5 sn). */
export type OperatorStatus = 'AVAILABLE' | 'BREAK' | 'OFFLINE';
/** Operatörün kendi seçebildiği durumlar (konsol üst barı); OFFLINE amir işidir. */
export type SelfStatus = 'AVAILABLE' | 'BREAK';
export const SELF_STATUSES: SelfStatus[] = ['AVAILABLE', 'BREAK'];
export interface MyStatus {
  subject: string;
  status: OperatorStatus;
  statusAt: string | null;
  /** İki teklifi kaçırdı: Müsait görünür ama müsait sayılmaz. Durum seçince ya da bir olayda işlem yapınca kalkar. */
  notResponding?: boolean;
}
/** T-052: masa sabit hattı (ulusal gösterim) ve 112; yazılım telefonu ve gelen arama açık mı. */
export interface TelephonyConfig {
  softphone: boolean;
  inbound: boolean;
  deskLine: string | null;
  emergencyNumber: string;
}
export const OPERATOR_STATUSES: OperatorStatus[] = ['AVAILABLE', 'BREAK', 'OFFLINE'];
export interface OperatorCard {
  subject: string;
  name: string | null;
  status: OperatorStatus;
  /** Müsait ve bağlı ama iki teklifi kaçırdı: müsait sayılmaz. */
  notResponding?: boolean;
  online: boolean;
  lastSeenAt: string | null;
  open: {
    eventId: string;
    type: EventType;
    priority: number;
    state: EventState;
    since: string;
    /** 0039: kabul bekleyen teklifin bitişi; kabul edildiyse null. */
    offerUntil?: string | null;
  }[];
  claims24h: number;
  avgClaimSec: number | null;
  closed24h: number;
}
export interface SlaBreach {
  eventId: string;
  type: EventType;
  priority: number;
  kind: 'CLAIM' | 'FIRST_CALL';
  live: boolean;
  waitedSec: number;
  at: string;
  operatorId: string | null;
}
export interface SupervisorDashboard {
  at: string;
  queue: { priority: number; waiting: number; oldestWaitSec: number | null }[];
  inProgress: number;
  activeOperators: number;
  last24h: {
    closed: number;
    byOutcome: Record<string, number>;
    falseAlarmRatio: number;
    claim: { count: number; p50Sec: number | null; p95Sec: number | null; overSlaCount: number };
  };
  falseAlarms: {
    windowDays: number;
    closedEvents: number;
    falseAlarms: number;
    ratio: number;
    byCause: Record<string, number>;
    repeatPersons: number;
  };
  queueDepth24h: { at: string; depth: number; entered: number }[];
  byType24h: Record<string, number>;
  operators: OperatorCard[];
  slaBreaches: SlaBreach[];
  sla: { claimSec: number; firstCallSec: number };
  overflow: { enabled: boolean; changedAt: string | null; changedBy: string | null };
  autoAssign: AutoAssignState;
  /** T-108: kayıtlı nöbetçi numarası sayısı (numara hiç dönmez); eski API'de yok. */
  oncall?: { phones: number };
  inbound: {
    queued: number;
    ringing: number;
    oldestQueuedSec: number | null;
    calls: {
      id: string;
      status: 'routing' | 'ringing' | 'queued';
      eventId: string | null;
      person: string | null;
      operatorId: string | null;
      callerRole?: CallerRole | null;
      waitSec: number;
    }[];
  };
}

/** 112 bildirim ve intikal takibi. */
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
export interface DispatchView {
  eventId: string;
  protectedPersonId: string;
  status: DispatchStage;
  notifiedAt: string;
  notifiedBy: string | null;
  caseRef: string | null;
  etaMin: number | null;
  hospital: string | null;
  /** T-113: kişi hastanede, "Hastanede" modu kapalı: ailesinden istenecek (bitiş önerisiyle). Listede ve eski API'de yok. */
  hospitalModeSuggestion?: { kind: 'HOSPITAL'; until: string } | null;
  stages: Partial<Record<DispatchStage, string>>;
  arrivalMin: number | null;
  arrivalLate: boolean;
  open: boolean;
  checks: number;
  followUps?: number;
  timeline: {
    status: DispatchStage;
    at: string;
    actorKind: string;
    actorId: string | null;
    source: DispatchSource;
    note: string | null;
  }[];
}
export interface DispatchUpdate {
  status?: DispatchStage;
  caseRef?: string | null;
  etaMin?: number | null;
  hospital?: string | null;
  note?: string;
  source?: Exclude<DispatchSource, 'SYSTEM'>;
  followUp?: boolean;
}

/** Yönetim paneli. */
export interface AdminCall {
  id: string;
  direction: 'OUT' | 'IN';
  at: string;
  eventId: string | null;
  eventType: string | null;
  person: string | null;
  operatorId: string | null;
  operatorName: string | null;
  isTest: boolean;
  party: string;
  stepN: number | null;
  status: string;
  answered: boolean;
  durationSec: number | null;
  result: string | null;
  recording: boolean;
}
export interface AdminAnalytics {
  days: number;
  events: { total: number; real: number; byType: Record<string, number>; byOutcome: Record<string, number> };
  sla: {
    claimP50Sec: number | null;
    claimP95Sec: number | null;
    firstCallP50Sec: number | null;
    firstCallP95Sec: number | null;
  };
  calls: {
    total: number;
    answered: number;
    answerRate: number;
    avgTalkSec: number | null;
    byParty: Record<string, { total: number; answered: number }>;
  };
  inbound: { total: number; answered: number; abandoned: number; avgWaitSec: number | null };
  dispatch: {
    total: number;
    arrived: number;
    arrivalP50Min: number | null;
    arrivalP90Min: number | null;
    late: number;
    cancelled: number;
  };
  /** enabled false: düzenli arama dondurulmuş, bölümü gösterilmez. */
  wellness: { enabled: boolean; planned: number; done: number; help: number; notified: number; missed: number };
  falseAlarmRatio: number;
  operators: {
    operatorId: string;
    operatorName?: string | null;
    claims: number;
    closed: number;
    calls: number;
    answered: number;
    avgClaimSec: number | null;
    avgHandleMin: number | null;
  }[];
  daily: { day: string; events: number; emergencies: number; calls: number }[];
}
export interface AdminHealth {
  at: string;
  outbox: {
    core: number;
    coreOldestSec: number | null;
    side: number;
    sideOldestSec: number | null;
    dlq: number;
    sideDead: number;
  };
  queue: { waiting: number; oldestSec: number | null };
  dispatch: { open: number; late: number };
  wellness: { enabled: boolean; missed24h: number };
  staffOnline: number;
}
export interface AuditRow {
  id: string;
  at: string;
  actorKind: string;
  actorId: string | null;
  action: string;
  entityType: string | null;
  entityId: string | null;
  data: unknown;
}
export interface WellnessCheck {
  id: string;
  protectedPersonId: string;
  person: string | null;
  dueAt: string;
  windowUntil: string;
  channel: 'CALL' | 'NOTIFY' | 'BOTH';
  status: 'SCHEDULED' | 'IN_PROGRESS' | 'DONE_OK' | 'DONE_HELP' | 'NOTIFIED' | 'MISSED' | 'SKIPPED';
  eventId: string | null;
  operatorId: string | null;
  completedAt: string | null;
  outcome: string | null;
}

export interface SupervisorAlertView {
  id: string;
  code: string;
  /** Olaya bağlı olmayan uyarıda null; ortak uyarısında `partner:<kod>`. */
  eventId: string | null;
  eventType: string;
  operatorId: string | null;
  /** T-102: olayı açılamayan alarmda (O-ALARM-NO-EVENT) aranacak kişi. */
  protectedPersonId?: string | null;
  personName?: string | null;
  at: string;
  ackedAt: string | null;
  ackedBy: string | null;
  /** T-113: O-PAYMENT-REVIEW'da bakılacak kayıt (`subscription:<id>` / `payment:<sağlayıcı>:<olay>`); eski API'de yok. */
  paymentRef?: string | null;
  /** T-108: neden düzelene kadar açık kalır, "Gördüm" ile kapanmaz. */
  persistent?: boolean;
  resolvedAt?: string | null;
}

export interface AdminCase {
  event: {
    id: string;
    type: string;
    priority: number;
    state: EventState;
    outcome: string | null;
    isTest: boolean;
    person: string | null;
    operatorId: string | null;
    createdAt: string | null;
    escalatedAt: string | null;
    closedAt: string | null;
    closeReason: string | null;
    signals: number;
  };
  transitions: {
    from: string | null;
    to: EventState;
    actorKind: string;
    actorId: string | null;
    at: string | null;
    note: string | null;
  }[];
  steps: {
    n: number;
    kind: string;
    contactIndex: number | null;
    result: StepResult | null;
    assessment: StepAssessment | null;
    reason: string | null;
    note: string | null;
    operatorId: string | null;
    calledAt: string | null;
    completedAt: string | null;
  }[];
  calls: AdminCall[];
  dispatch: {
    status: DispatchStage;
    caseRef: string | null;
    hospital: string | null;
    notifiedAt: string | null;
    onSceneAt: string | null;
    timeline: {
      status: DispatchStage;
      at: string | null;
      actorKind: string;
      actorId: string | null;
      source: DispatchSource;
      note: string | null;
    }[];
  } | null;
  notifications: {
    total: number;
    delivered: number;
    failed: number;
    items: {
      code: string;
      audience: string;
      recipientKind: string;
      channel: string;
      status: string;
      attempts: number;
      fallback: boolean;
      createdAt: string | null;
      sentAt: string | null;
      deliveredAt: string | null;
    }[];
  };
  wellness: { checkId: string; status: string; dueAt: string | null } | null;
  alerts: { code: string; at: string | null; ackedAt: string | null; ackedBy: string | null }[];
  audit: AuditRow[];
}

/** T-089 operatörün cihaz komutu (`POST /v1/devices/{id}/commands`). */
export type DeviceCommandType = 'RING' | 'PROMPT' | 'LOCATE' | 'TEST';
export interface DeviceCommandResult {
  type: DeviceCommandType;
  eventId: string | null;
  /** Cihaza ulaştı (doğrudan veya köprü telefon üzerinden). */
  sent: boolean;
  /** Teslim sonucu: sent, relayed, unsupported, no-token, unconfigured, retry … */
  outcome: string;
}

/**
 * RFC 7807 hatası. `message` kullanıcıya gösterilen metin: sunucu katalog kodu (`code`) verdiyse konsol kataloğundan
 * (`t(code)`), yer tutuculu kod veya katalogda olmayan kodda sunucunun doldurduğu `detail`.
 */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly detail: string,
    readonly code?: string,
  ) {
    super(code && has(code) && !hasVars(code) ? t(code) : detail);
  }
}

/**
 * Hatanın kullanıcıya gösterilecek metni. ApiError zaten katalogdan (veya sunucunun Türkçe `detail`'inden) gelir;
 * ağ hatası (fetch TypeError), bozuk JSON ve tarayıcı hataları tarayıcının İngilizce metnini taşır, gösterilmez:
 * O-UI-NETWORK.
 */
export function errorText(e: unknown): string {
  if (isUnsupported(e)) return t('O-UI-UNSUPPORTED');
  return e instanceof ApiError ? e.message : t('O-UI-NETWORK');
}

/** Eski sunucu: uç henüz yok (Express/Nest 404'ü katalog kodu taşımaz). */
export const isUnsupported = (e: unknown) =>
  e instanceof ApiError && e.status === 404 && !e.code && /^Cannot [A-Z]+ /.test(e.detail);

/** RFC 7807 problem+json → ApiError (katalog `code`, `detail`); gövde JSON değilse durum kodu. */
export async function problemError(r: Response): Promise<ApiError> {
  const p = (await r.json().catch(() => ({}))) as { detail?: string; title?: string; code?: string };
  return new ApiError(r.status, p.detail ?? p.title ?? String(r.status), p.code);
}

export type TokenSource = () => Promise<string | null>;

/** API istemcisi: her istekte güncel operatör token'ı; hata RFC 7807 → ApiError. */
export function createApi(token: TokenSource, base: string = runtimeConfig().apiBase || '/v1') {
  async function req<T>(method: string, path: string, body?: unknown): Promise<T> {
    const t = await token();
    const r = await fetch(`${base}${path}`, {
      method,
      headers: {
        ...(t ? { authorization: `Bearer ${t}` } : {}),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    if (!r.ok) throw await problemError(r);
    // Boş gövde (204, gövdesiz 202, Nest'in null dönüşü) undefined'dır; 202 gövde de taşıyabilir (cihaz komutu).
    const text = await r.text();
    return (text ? JSON.parse(text) : undefined) as T;
  }
  const ev = (id: string) => `/events/${encodeURIComponent(id)}`;
  const tc = (callId: string) => `/telephony/calls/${encodeURIComponent(callId)}`;
  return {
    queue: () => req<{ items: QueueItem[]; total: number }>('GET', '/queue?limit=200'),
    event: (id: string) => req<EventWithChain>('GET', ev(id)),
    claim: (id: string) => req<EventWithChain>('POST', `${ev(id)}/claim`),
    heartbeat: (id: string) => req<{ lockUntil?: string }>('POST', `${ev(id)}/heartbeat`),
    call: (id: string, n: number) => req<EventWithChain>('POST', `${ev(id)}/chain/steps/${n}/call`),
    scriptRead: (id: string, n: number) => req<EventWithChain>('POST', `${ev(id)}/chain/steps/${n}/script-read`),
    result: (id: string, n: number, b: StepResultBody) =>
      req<EventWithChain>('POST', `${ev(id)}/chain/steps/${n}/result`, b),
    escalate: (id: string, reason: EscalateReason) => req<EventWithChain>('POST', `${ev(id)}/escalate-112`, { reason }),
    dispatchScript: (id: string) => req<DispatchScript>('GET', `${ev(id)}/script?kind=dispatch112`),
    personCard: async (id: string) => (await req<PersonCard | null | undefined>('GET', `${ev(id)}/person`)) ?? null,
    close: (
      id: string,
      outcome: CloseOutcome,
      note?: string,
      followUpAfterHours?: number,
      notified112?: boolean,
      familySummary?: FamilySummary,
      /** T-113: karar verilirken ekrandaki kaynak sayısı; sunucuda yeni alarm varsa 409 O-ERR-NEW-ALARM-SINCE. */
      seenSources?: number,
    ) =>
      req<void>('POST', `${ev(id)}/close`, {
        outcome,
        ...(note ? { note } : {}),
        ...(followUpAfterHours ? { followUpAfterHours } : {}),
        ...(notified112 !== undefined ? { notified112 } : {}),
        ...(familySummary ? { familySummary } : {}),
        ...(seenSources !== undefined ? { seenSources } : {}),
      }),
    // ---- T-108 ----
    opsStatus: () => req<OpsStatus>('GET', '/ops/status'),
    /** Kendi olayını devret: operatöre teklif ya da (null) kuyruğa. */
    handover: (id: string, toOperatorId: string | null, note: string) =>
      req<void>('POST', `${ev(id)}/handover`, { toOperatorId, note }),
    /** Adımın numarası; gösterim denetlenir, konsolda saklanmaz. */
    revealNumber: (id: string, n: number, reason: RevealReason, note?: string) =>
      req<{ number: string; expiresInSec: number }>('POST', `${ev(id)}/chain/steps/${n}/reveal-number`, {
        reason,
        ...(note ? { note } : {}),
      }),
    reopenStep: (id: string, n: number, reason: string) =>
      req<EventWithChain>('POST', `${ev(id)}/chain/steps/${n}/reopen`, { reason }),
    /**
     * Kişi arama gövdeyle gider: ad ve numara adrese (günlüğe) düşmez. `q` null: süren aramadaki numaranın kayıtlı
     * olduğu kişiler (aday yoksa 400).
     */
    searchPersons: (q: string | null, inboundId: string) =>
      req<{ items: PersonHit[] }>('POST', '/operator/persons/search', { ...(q !== null ? { q } : {}), inboundId }),
    /** Devredilebilecek müsait operatörler (operatör rolüne açık). */
    availableOperators: () => req<{ items: AvailableOperator[] }>('GET', '/operators/available'),
    manualEvent: (personId: string, type: 'SOS' | 'FALL', reason: string) =>
      req<{ eventId: string }>('POST', '/events/manual', { personId, type, reason }),
    missedCalls: () => req<{ items: MissedCall[] }>('GET', '/telephony/inbound/missed'),
    callbackMissed: (id: string) => req<void>('POST', `/telephony/inbound/${encodeURIComponent(id)}/callback`),
    assignEvent: (id: string, operatorId: string) =>
      req<void>('POST', `/supervisor/events/${encodeURIComponent(id)}/assign`, { operatorId }),
    setOncall: (phone: string | null) => req<void>('PUT', '/supervisor/oncall', { phone }),
    telephonyToken: () => req<VoiceToken>('GET', '/telephony/token'),
    telephonyConfig: () => req<TelephonyConfig>('GET', '/telephony/config'),
    myStatus: () => req<MyStatus>('GET', '/operators/me'),
    setMyStatus: (status: SelfStatus, reason?: BreakReason) =>
      req<MyStatus>('PUT', '/operators/me/status', { status, ...(reason ? { reason } : {}) }),
    hold: (callId: string, on: boolean) => req<CallView>('POST', `${tc(callId)}/hold`, { on }),
    conference: (callId: string, contactIndex = 1) =>
      req<CallView>('POST', `${tc(callId)}/conference`, { contactIndex }),
    hangup: (callId: string) => req<CallView>('POST', `${tc(callId)}/hangup`),
    /** T-085/T-089: kişinin kapsaması ve cihaz kartları (olay ekranı cihaz şeridi). */
    coverage: (personId: string) =>
      req<CoverageView>('GET', `/protected-persons/${encodeURIComponent(personId)}/coverage`),
    deviceCommand: (deviceId: string, type: DeviceCommandType, eventId?: string) =>
      req<DeviceCommandResult>('POST', `/devices/${encodeURIComponent(deviceId)}/commands`, {
        type,
        ...(eventId ? { eventId } : {}),
      }),
    supervisorCoverage: () => req<SupervisorCoverage>('GET', '/supervisor/coverage'),
    /** T-092 (S6.8): açık olayda değer grafiği (kapalı olay 403, değer yok / özellik kapalı 404). */
    vitals: (id: string) => req<EventVitalsView>('GET', `${ev(id)}/vitals`),
    /** T-089 (S7.2) amir kapsama panosu listeleri. */
    coverageBoard: () => req<SupervisorCoverageBoard>('GET', '/supervisor/coverage/board'),
    dashboard: () => req<SupervisorDashboard>('GET', '/supervisor/dashboard'),
    setOperatorStatus: (sub: string, status: OperatorStatus) =>
      req<{ subject: string; status: OperatorStatus }>(
        'PUT',
        `/supervisor/operators/${encodeURIComponent(sub)}/status`,
        { status },
      ),
    setOverflow: (enabled: boolean) => req<SupervisorDashboard['overflow']>('PUT', '/supervisor/overflow', { enabled }),
    setAutoAssign: (enabled: boolean) => req<AutoAssignState>('PUT', '/supervisor/auto-assign', { enabled }),
    unclaim: (id: string) => req<{ eventId: string; state: EventState }>('POST', `${ev(id)}/unclaim`, {}),
    dispatch: (id: string) => req<DispatchView>('GET', `${ev(id)}/dispatch`),
    updateDispatch: (id: string, b: DispatchUpdate) => req<DispatchView>('POST', `${ev(id)}/dispatch`, b),
    dispatches: (open = true) => req<DispatchView[]>('GET', `/events/dispatches${open ? '?open=1' : ''}`),
    adminCalls: (days: number, answered?: boolean) =>
      req<AdminCall[]>('GET', `/admin/calls?days=${days}${answered === undefined ? '' : `&answered=${answered}`}`),
    adminAnalytics: (days: number) => req<AdminAnalytics>('GET', `/admin/analytics?days=${days}`),
    /** T-085 (S7.3) kapsama ve cihaz ölçüleri (yalnız toplamlar). */
    adminCoverageMetrics: (days: number) =>
      req<AdminCoverageMetrics>('GET', `/admin/coverage-metrics?days=${Math.min(days, 90)}`),
    adminHealth: () => req<AdminHealth>('GET', '/admin/health'),
    adminEvents: (days: number, q?: string) =>
      req<
        {
          id: string;
          type: string;
          priority: number;
          state: EventState;
          outcome: string | null;
          isTest: boolean;
          createdAt: string;
          closedAt: string | null;
          operatorId: string | null;
          person: string | null;
          dispatch: DispatchStage | null;
        }[]
      >('GET', `/admin/events?days=${days}${q ? `&q=${encodeURIComponent(q)}` : ''}`),
    adminCase: (id: string) => req<AdminCase>('GET', `/admin/events/${encodeURIComponent(id)}/case`),
    alerts: (open = true) => req<SupervisorAlertView[]>('GET', `/supervisor/alerts${open ? '?open=1' : ''}`),
    ackAlert: (id: string) => req<SupervisorAlertView>('POST', `/supervisor/alerts/${encodeURIComponent(id)}/ack`, {}),
    // T-085 OEM (S2.7, S4.9): ortak gecikmesi ve kolye pili iş emirleri (amir).
    supervisorPartners: () => req<PartnerHealth[]>('GET', '/supervisor/partners'),
    workOrders: (status: 'OPEN' | 'DONE' = 'OPEN') =>
      req<WorkOrder[]>('GET', `/supervisor/work-orders?status=${status}`),
    completeWorkOrder: (id: string) =>
      req<WorkOrder>('POST', `/supervisor/work-orders/${encodeURIComponent(id)}/done`, {}),
    // T-092 (S6.7): amirin değer eşiği incelemeleri.
    vitalReviews: (open = true) => req<VitalReview[]>('GET', `/supervisor/vital-reviews?open=${open ? 1 : 0}`),
    resolveVitalReview: (id: string, note?: string) =>
      req<VitalReview>('POST', `/supervisor/vital-reviews/${encodeURIComponent(id)}/resolve`, note ? { note } : {}),
    pushConfig: () => req<{ enabled: boolean; publicKey: string | null }>('GET', '/push/web/config'),
    pushSubscribe: (sub: PushSubscriptionJSON) => req<{ enabled: boolean }>('POST', '/push/web/subscriptions', sub),
    pushUnsubscribe: (endpoint: string) => req<void>('DELETE', '/push/web/subscriptions', { endpoint }),
    adminAudit: (days: number, action?: string) =>
      req<AuditRow[]>('GET', `/admin/audit?days=${days}${action ? `&action=${encodeURIComponent(action)}` : ''}`),
    wellnessChecks: (days: number) => req<WellnessCheck[]>('GET', `/wellness/checks?days=${days}`),
    /** Ses kaydı (denetimli): Blob URL; çağıran URL.revokeObjectURL ile bırakır. */
    recordingUrl: async (callId: string, reason: string) => {
      const t = await token();
      const r = await fetch(
        `${base}/admin/calls/${encodeURIComponent(callId)}/recording?reason=${encodeURIComponent(reason)}`,
        {
          headers: t ? { authorization: `Bearer ${t}` } : {},
        },
      );
      if (!r.ok) throw await problemError(r);
      return URL.createObjectURL(await r.blob());
    },
  };
}
export type Api = ReturnType<typeof createApi>;

/** WebSocket adresi (aynı köken veya çalışma zamanı apiBase). */
export function queueSocketUrl(base: string = runtimeConfig().apiBase || '/v1'): string {
  const u = new URL(`${base}/ws/queue`, window.location.href);
  u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
  return u.toString();
}
