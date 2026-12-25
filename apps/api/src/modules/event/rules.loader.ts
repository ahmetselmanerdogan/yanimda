import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { EventType } from '@yanimda/contracts';
import YAML from 'yaml';

export interface Rule {
  type: EventType;
  priority: 1 | 2 | 3 | 4;
  devicePrompt?: { enabled: boolean; windowSec?: number; silent?: boolean; tts?: string };
  chain: string[];
  stepTimeoutSec?: Record<string, number>;
  followUpAfterHours?: number;
  thresholdMin?: { default: number; learnable?: boolean; min?: number; max?: number };
  suppressIn?: string[];
  remindAfterMin?: number;
  operatorAfterMin?: number;
  afterHours?: number;
  /** Kişi/yakın aramalarında operatör metni (112 hariç), ör. TEST → O-SCRIPT-TEST (T-063). */
  operatorScript?: string;
  /** D-06: öğrenme modunda operatöre düşmeden önce ek sessiz soru (yalnız sessiz soru olan kurallar). */
  learningMode?: { extraSilentAsks?: number };
  /** D-12 (T-072): soru/bekleme cevapsızsa operatörden önce kişiye sesli arama. Asla SOS/FALL. */
  autoVoiceScreening?: AutoVoiceScreening;
}
export interface AutoVoiceScreening {
  enabled: boolean;
  /** Soru metni (katalog kodu, voice kanalı). */
  phrase: string;
  acceptIf: string[];
  helpIf?: string[];
  /** Kabul sözünün yanında zararsız sayılan sözcükler (T-113); başka sözcük varsa operatör. */
  harmlessWords?: string[];
  acceptDigits?: string[];
  /** Yardım tuşları (varsayılan 2). */
  helpDigits?: string[];
  minConfidence?: number;
  /** false: konuşma tanıma kapalı, yalnız tuş (`<phrase>-KEYS` metni). Varsayılan true. */
  speech?: boolean;
  timeoutSec?: number;
  /** Öğrenme modunda (ilk ay) OK sonuçlarının operatöre CALLBACK olarak düşen oranı. */
  operatorSampleRate?: number;
}
/** D-06 öğrenme modu parametreleri (T-070). */
export interface LearningParams {
  days: number;
  historyDays: number;
  minDays: number;
  inactivityPercentile: number;
}
/** D-07 yanlış alarm parametreleri (T-071). */
export interface FalseAlarmParams {
  windowDays: number;
  reviewAfter: number;
}
/** T-052 resmi hatlar: acil (112), sosyal destek (183), sağlık (182). Operatör bunları masa sabit hattından arar. */
export interface OfficialNumbers {
  emergency: string;
  social: string;
  health: string;
}
/** docs/07 S5 (T-087) ulaşılamama merdiveni. */
export interface LadderParams {
  /** P1 sesli cihaz otomatik cevap süresi (sn); yanınızdayız aramasında asla. */
  autoAnswerSec: number;
  /** Kuyrukta üstlenilmeyen P1 → amir çağrılır (O-P1-UNCLAIMED). */
  unclaimedSupervisorSec: number;
  /** S5.3 (sahip kararı): üstlenilmeyen P1'de 1. yakına sesli mesaj. Varsayılan kapalı. */
  unclaimedVoiceContact: { enabled: boolean; afterSec: number; phrase: string };
  /** S5.5: evden bu kadar uzaktaysa komşu ve anahtar sahibi atlanır. */
  awayFromHomeM: number;
  /** T-089 (S7.1): operatörün "Soru gönder" komutu — olay türünün cihaz sorusu yoksa bu metin ve süre. */
  operatorPrompt: { windowSec: number; tts: string };
  /** T-103: SOS bu sürede (sn) sunucu onayı almazsa cihaz merkezi sesli arar (cihaz yapılandırması `emergency.afterSec`). */
  deviceFallbackCallSec: number;
}
/** docs/07 S3.3–S3.7 (T-088) sinyal birleştirme. */
export interface FusionParams {
  corroborateSec: number;
  corroboratedPromptSec: number;
  crossCancelFollowUp: boolean;
  crossCancelFollowUpMin: number;
  gpsFreshSec: number;
}
/** T-085 (S3.2): cihaz bu kadar dk görülmezse çevrimdışı (sınıfa göre). */
export interface CoverageParams {
  onlineMin: { A: number; B: number };
  /** T-103: cihazın canlılık (HEARTBEAT) sıklığı ve en çok bekletme süresi (sn); cihaz yapılandırmasıyla gider. */
  heartbeat?: HeartbeatParams;
  /** T-103 (E5): sessiz telefonu uyandırma süreleri (dk). */
  phoneWake?: PhoneWakeParams;
}
export interface PhoneWakeParams {
  iosStaleMin: number;
  androidStaleMin: number;
  /** Yanıt vermeyen telefona iki deneme arası. */
  retryMin: number;
  /** Yanıt veren telefonda da iki uyandırma arası en az süre. */
  minGapMin: number;
}
export interface HeartbeatParams {
  everySec: number;
  maxHoldSec: number;
}
/** T-086 (S4.2, S4.6): pil eşikleri (%) ve planlı şarj kontrol saati (kişinin saat diliminde, HH:MM). */
export interface BatteryParams {
  warnPct: number;
  planPct: number;
  familyPct: number;
  criticalPct: number;
  deadPct: number;
  planHour: string;
}
/** T-086 (S4.3–S4.5): şarj penceresi ve şarj boşluğu zamanlayıcıları (dk; uyanık süre). */
export interface ChargingParams {
  defaultWindow: string;
  chargeDonePct: number;
  chargeDoneMin: number;
  putOnMin: number[];
  familyGapMin: number;
  familyGapOffPlanMin: number;
  maxGapMin: number;
  intentMin: number;
  /** Gece penceresi bittikten sonra zamanlayıcıların yeniden işlemeye başladığı süre (uyanış + 30 dk). */
  resumeAfterWakeMin?: number;
  /** S4.3 öğrenilmiş şarj penceresi (T-086, 0035). */
  learn?: Partial<ChargeLearnParams>;
}
/**
 * S4.3: son `days` günün CHARGE_START / CHARGE_END geçmişinden günün ana şarjı (en uzun oturum, ≥ minSessionMin,
 * ≤ maxSessionH) bulunur; en az `minDays` geçerli gün varsa başlangıç ve bitişin ortancası `roundMin`'e yuvarlanarak
 * pencere olur (LEARNED). Aile elle verdiyse (FAMILY) dokunulmaz; gece penceresine taşan pencere öğrenilmez.
 */
export interface ChargeLearnParams {
  days: number;
  minDays: number;
  minSessionMin: number;
  maxSessionH: number;
  roundMin: number;
}
/**
 * S4.10 kronik boşluk: `days` günde `gaps` kapsama boşluğundan sonra her boşlukta P3 açılmaz; aileye bir kez plan
 * bildirimi (F-COVERAGE-CHRONIC), operasyona bir takip (FOLLOW_UP). Kişiye özel tolerans (dk) olay eşiğine eklenir
 * (en çok toleranceMaxMin). S7.2 amir listesi: son 7 günde uyanık zamanın protectedPct'sinden azı korunanlar.
 */
export interface ChronicGapParams {
  gaps: number;
  days: number;
  toleranceMaxMin: number;
  protectedPct: number;
}
/**
 * T-086 (S4.7): hiçbir SOS yolu yokken (uyanık) dk — remindMin'de hatırlatma + yaşlıya otomatik sesli arama.
 * T-087 YERİNDE KONTROL (P2) saatleri: welfareDroppedH takılı cihaz birden sustu, welfareSilentH tüm cihazlar sessiz
 * (ikisi de uyanık süre), welfareNoMovementH yanınızdayız araması cevapsız + hareket yok (S5.4).
 */
export interface CoverageNoneParams {
  remindMin: number;
  familyMin: number;
  eventMin: number;
  welfareSilentH: number;
  welfareDroppedH: number;
  welfareNoMovementH: number;
}
/**
 * T-092 (docs/07 S6, S8.4) değer kuralları. Bayrakla kapalı (`enabled: false`); yazılı mevzuat görüşü olmadan
 * açılmaz. VITALS_ENABLED ortam değişkeni (true / false) verilirse paketin yerine geçer (vitalsEnabled).
 */
export interface VitalsParams {
  enabled: boolean;
  learnDays: number;
  minValidDays: number;
  baselineDays: number;
  validDaySamples: number;
  sustainedMin: number;
  comboMin: number;
  cooldownH: number;
  worsenPct: number;
  maxChecksPerWeek: number;
  claimSlaMin: number;
  unreachableMin: number;
  agreeMin: number;
  preconditions: {
    wornMin: number;
    batteryPct: number;
    stillSteps: number;
    stillMin: number;
    minSamples: number;
    maxGapMin: number;
    hrMin: number;
    hrMax: number;
  };
  hr: {
    low: number;
    belowSleepBaseline: number;
    highResting: number;
    deviationPct: number;
    deviationMin: number;
    agreePct: number;
  };
  spo2: { low: number; lowCopd: number; apartMin: number; comboHr: number; agreePts: number };
  skinTemp: { deltaC: number; nights: number };
  retention: { rawDays: number; summaryMonths: number };
  view: { windowMin: number; bucketMin: number };
  trendCode: string;
}
type DeepPartial<T> = { [K in keyof T]?: T[K] extends object ? Partial<T[K]> : T[K] };
/** T-085 OEM (S2.7): ortak gecikmesi — son latencyWindowMin dk'da en az minSamples örnekle p99 > latencyP99Sec. */
export interface PartnerParams {
  latencyP99Sec: number;
  latencyWindowMin: number;
  minSamples: number;
}
/** T-085 / T-086 (S4.9): uzun ömürlü pilli kolye bakımı ve üreticinin "N gündür takılmadı" bildirimi. */
export interface PendantParams {
  longLifeBatteryH: number;
  workOrderPct: number;
  workOrderDaysBeforeEnd: number;
  replaceWithinDays: number;
  replacedPct: number;
  testReminderDays: number;
  notWornMinDays: number;
}
export interface RulePack {
  country: string;
  version: number;
  learning?: LearningParams;
  falseAlarm?: FalseAlarmParams;
  numbers?: OfficialNumbers;
  /** T-087: kuyruğa düşüşten 112 son sınırı (sn), olay türüne göre. */
  call112DeadlineSec?: Partial<Record<EventType, number>>;
  ladder?: Partial<LadderParams>;
  fusion?: Partial<FusionParams>;
  coverage?: CoverageParams;
  battery?: BatteryParams;
  charging?: ChargingParams;
  coverageNone?: Partial<CoverageNoneParams> & Pick<CoverageNoneParams, 'remindMin' | 'familyMin' | 'eventMin'>;
  /** T-092 değer kuralları (bayrakla kapalı). */
  vitals?: DeepPartial<VitalsParams> & { enabled: boolean };
  partner?: PartnerParams;
  pendant?: PendantParams;
  chronicGap?: Partial<ChronicGapParams>;
  rules: Rule[];
}

/** Paket alan vermezse kullanılan değerler (tr.yaml ile aynı). */
export const DEFAULT_LEARNING: LearningParams = { days: 30, historyDays: 14, minDays: 7, inactivityPercentile: 95 };
export const DEFAULT_FALSE_ALARM: FalseAlarmParams = { windowDays: 30, reviewAfter: 3 };
export const learningOf = (pack: RulePack): LearningParams => pack.learning ?? DEFAULT_LEARNING;
export const falseAlarmOf = (pack: RulePack): FalseAlarmParams => pack.falseAlarm ?? DEFAULT_FALSE_ALARM;
export const DEFAULT_NUMBERS: OfficialNumbers = { emergency: '112', social: '183', health: '182' };
export const numbersOf = (pack: RulePack): OfficialNumbers => pack.numbers ?? DEFAULT_NUMBERS;
export const DEFAULT_LADDER: LadderParams = {
  autoAnswerSec: 10,
  unclaimedSupervisorSec: 90,
  unclaimedVoiceContact: { enabled: false, afterSec: 180, phrase: 'V-NO-OPERATOR' },
  awayFromHomeM: 200,
  operatorPrompt: { windowSec: 60, tts: 'W-OP-PROMPT' },
  deviceFallbackCallSec: 20,
};
export const DEFAULT_FUSION: FusionParams = {
  corroborateSec: 90,
  corroboratedPromptSec: 30,
  crossCancelFollowUp: true,
  crossCancelFollowUpMin: 60,
  gpsFreshSec: 120,
};
export const ladderOf = (pack: RulePack): LadderParams => ({ ...DEFAULT_LADDER, ...pack.ladder });
export const fusionOf = (pack: RulePack): FusionParams => ({ ...DEFAULT_FUSION, ...pack.fusion });
/** T-087: olayın 112 son sınırı (sn); türün sınırı yoksa null. */
/**
 * Kuyruğa düşüşten 112 son sınırına süre (sn); sınırı yoksa null. Kuralı P1 olmayan olay P1'e yükseldiyse (kişi otomatik
 * aramada yardım istedi, acil teyidi verilip bırakıldı) sınır SOS'unkidir.
 */
export function call112DeadlineSecOf(pack: RulePack, ev: { type: EventType; priority: number }): number | null {
  const own = pack.call112DeadlineSec?.[ev.type] ?? null;
  const sos = pack.call112DeadlineSec?.SOS;
  if (ev.priority !== 1 || !sos || ruleFor(pack, ev.type)?.priority === 1) return own;
  return Math.min(own ?? sos, sos);
}
export const DEFAULT_HEARTBEAT: HeartbeatParams = { everySec: 300, maxHoldSec: 300 };
export const DEFAULT_PHONE_WAKE: PhoneWakeParams = { iosStaleMin: 7, androidStaleMin: 15, retryMin: 15, minGapMin: 7 };
export const DEFAULT_COVERAGE: CoverageParams = { onlineMin: { A: 15, B: 30 }, heartbeat: DEFAULT_HEARTBEAT };
export const DEFAULT_BATTERY: BatteryParams = {
  warnPct: 20,
  planPct: 30,
  familyPct: 15,
  criticalPct: 10,
  deadPct: 5,
  planHour: '18:00',
};
export const DEFAULT_CHARGING: ChargingParams = {
  defaultWindow: '19:00-21:00',
  chargeDonePct: 80,
  chargeDoneMin: 20,
  putOnMin: [15, 30],
  familyGapMin: 90,
  familyGapOffPlanMin: 60,
  maxGapMin: 120,
  intentMin: 90,
  resumeAfterWakeMin: 30,
};
export const DEFAULT_COVERAGE_NONE: CoverageNoneParams = {
  remindMin: 20,
  familyMin: 45,
  eventMin: 60,
  welfareSilentH: 6,
  welfareDroppedH: 2,
  welfareNoMovementH: 24,
};
export const DEFAULT_CHARGE_LEARN: ChargeLearnParams = {
  days: 14,
  minDays: 7,
  minSessionMin: 20,
  maxSessionH: 12,
  roundMin: 15,
};
export const DEFAULT_CHRONIC_GAP: ChronicGapParams = { gaps: 5, days: 7, toleranceMaxMin: 240, protectedPct: 80 };
export const chargeLearnOf = (pack: RulePack): ChargeLearnParams => ({
  ...DEFAULT_CHARGE_LEARN,
  ...pack.charging?.learn,
});
export const chronicGapOf = (pack: RulePack): ChronicGapParams => ({ ...DEFAULT_CHRONIC_GAP, ...pack.chronicGap });
export const coverageOf = (pack: RulePack): CoverageParams => pack.coverage ?? DEFAULT_COVERAGE;
export const phoneWakeOf = (pack: RulePack): PhoneWakeParams => ({
  ...DEFAULT_PHONE_WAKE,
  ...coverageOf(pack).phoneWake,
});
export const heartbeatOf = (pack: RulePack): HeartbeatParams => coverageOf(pack).heartbeat ?? DEFAULT_HEARTBEAT;

/** Canlılık ile çevrimdışı eşiği arasındaki en az pay (sn): ağ gecikmesi, yeniden deneme, geciken uyanma. */
export const HEARTBEAT_MARGIN_SEC = 300;
/**
 * T-103 canlılık sözleşmesi: sağlıklı A sınıfı cihaz hiçbir zaman çevrimdışı sayılmamalı — çevrimdışı saat P1
 * merdiveninde atlanır. En geç canlılık (everySec + maxHoldSec) çevrimdışı eşiğinden (onlineMin.A) en az 5 dk kısa
 * olmalı. Uymuyorsa sığmayan toplam ve izin verilen en çok; uyuyorsa null.
 */
export function heartbeatProblem(pack: RulePack): { sum: number; max: number } | null {
  const h = heartbeatOf(pack);
  const sum = h.everySec + h.maxHoldSec;
  const max = coverageOf(pack).onlineMin.A * 60 - HEARTBEAT_MARGIN_SEC;
  return sum <= max ? null : { sum, max };
}
export const batteryOf = (pack: RulePack): BatteryParams => pack.battery ?? DEFAULT_BATTERY;
export const chargingOf = (pack: RulePack): ChargingParams => pack.charging ?? DEFAULT_CHARGING;
export const coverageNoneOf = (pack: RulePack): CoverageNoneParams => ({
  ...DEFAULT_COVERAGE_NONE,
  ...pack.coverageNone,
});

/** Paket alan vermezse kullanılan değerler (tr.yaml ile aynı). Varsayılan KAPALI. */
export const DEFAULT_VITALS: VitalsParams = {
  enabled: false,
  learnDays: 14,
  minValidDays: 7,
  baselineDays: 28,
  validDaySamples: 30,
  sustainedMin: 10,
  comboMin: 5,
  cooldownH: 24,
  worsenPct: 20,
  maxChecksPerWeek: 2,
  claimSlaMin: 15,
  unreachableMin: 10,
  agreeMin: 5,
  preconditions: {
    wornMin: 5,
    batteryPct: 10,
    stillSteps: 20,
    stillMin: 5,
    minSamples: 3,
    maxGapMin: 5,
    hrMin: 25,
    hrMax: 250,
  },
  hr: { low: 40, belowSleepBaseline: 10, highResting: 130, deviationPct: 30, deviationMin: 30, agreePct: 10 },
  spo2: { low: 88, lowCopd: 85, apartMin: 10, comboHr: 120, agreePts: 3 },
  skinTemp: { deltaC: 1.0, nights: 2 },
  retention: { rawDays: 30, summaryMonths: 13 },
  view: { windowMin: 120, bucketMin: 5 },
  trendCode: 'F-VITAL-TREND',
};
export function vitalsOf(pack: RulePack): VitalsParams {
  const v = pack.vitals;
  if (!v) return DEFAULT_VITALS;
  const d = DEFAULT_VITALS;
  return {
    ...d,
    ...v,
    preconditions: { ...d.preconditions, ...v.preconditions },
    hr: { ...d.hr, ...v.hr },
    spo2: { ...d.spo2, ...v.spo2 },
    skinTemp: { ...d.skinTemp, ...v.skinTemp },
    retention: { ...d.retention, ...v.retention },
    view: { ...d.view, ...v.view },
  } as VitalsParams;
}
/**
 * Değer kuralları açık mı: VITALS_ENABLED ('true' / 'false') verilmişse o, yoksa paketin `vitals.enabled`'ı.
 * Varsayılan kapalı (mevzuat görüşü bekler; docs/07 S6 giriş, S9, S10.2).
 */
export function vitalsEnabled(pack: RulePack, env: NodeJS.ProcessEnv = process.env): boolean {
  const e = env.VITALS_ENABLED?.trim().toLowerCase();
  if (e === 'true') return true;
  if (e === 'false') return false;
  return pack.vitals?.enabled === true;
}
export const DEFAULT_PARTNER: PartnerParams = { latencyP99Sec: 60, latencyWindowMin: 60, minSamples: 20 };
export const DEFAULT_PENDANT: PendantParams = {
  longLifeBatteryH: 2000,
  workOrderPct: 20,
  workOrderDaysBeforeEnd: 30,
  replaceWithinDays: 14,
  replacedPct: 80,
  testReminderDays: 30,
  notWornMinDays: 3,
};
export const partnerOf = (pack: RulePack): PartnerParams => pack.partner ?? DEFAULT_PARTNER;
export const pendantOf = (pack: RulePack): PendantParams => pack.pendant ?? DEFAULT_PENDANT;
/** Katalogdaki pil ömrü uzun (12 ay pilli kolye): yaşlıya pil bildirimi gitmez, bakım iş emri açılır (S4.9). */
export const isLongLifeBattery = (pack: RulePack, batteryLifeH: number | null | undefined) =>
  typeof batteryLifeH === 'number' && batteryLifeH >= pendantOf(pack).longLifeBatteryH;

/** Geçerli kural paketini veren kaynak. Üretimde RulesService (sıcak yükleme); testlerde sabit paket. */
export interface RulesProvider {
  current(): RulePack;
}
export const RULES = Symbol('RULES');

export const staticRules = (pack: RulePack): RulesProvider => ({ current: () => pack });

/**
 * Ham okuma (testler/araçlar): yalnız canlılık sözleşmesi denetlenir (uymayan paket yüklenmez). Uygulama
 * RulesService üzerinden şema ve katalog denetiminden geçmiş paketi kullanır (aynı canlılık denetimi orada da var).
 */
export function loadRulePack(country = process.env.COUNTRY_CODE ?? 'TR'): RulePack {
  const p = join(__dirname, `../../../../../packages/rules/${country.toLowerCase()}.yaml`);
  const pack = YAML.parse(readFileSync(p, 'utf8')) as RulePack;
  const bad = heartbeatProblem(pack);
  if (bad) throw new Error(`Kural paketi: canlılık ${bad.sum} sn çevrimdışı eşiğine sığmıyor (en çok ${bad.max} sn)`);
  return pack;
}
export const ruleFor = (pack: RulePack, type: EventType) => pack.rules.find((r) => r.type === type);
