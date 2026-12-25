import {
  type CloseOutcome,
  type EventLocation,
  type EventRecord,
  type EventWithChain,
  type PersonFlags,
  type StepParty,
  type StepResultBody,
  type StepTriage,
  type StepView,
  SUMMARY_CODES,
  type SummaryCode,
  type TimelineItem,
  TRIAGE_KEYS,
} from './api';
import { has, t } from './i18n';
import { isDeviceStep } from './ladder';

/**
 * T-108 (operasyon-12, icerik-9, icerik-11, sistem-33) olay kartının yeni satırları — saf, test edilir. Alanlar eski
 * API'de yoktur; o zaman hepsi boş döner ve kart eski haliyle çizilir.
 */

/** "Kızı Zeynep · anahtarı var · 10 dk"; bilinen hiçbir şey yoksa null. */
export function partyText(p: StepParty | null | undefined): string | null {
  if (!p) return null;
  const parts = [
    [p.relation, p.name].filter(Boolean).join(' '),
    p.hasKey ? t('O-UI-PARTY-KEY') : '',
    p.arrivalMin !== null && p.arrivalMin !== undefined ? t('O-UI-MINUTES', { n: p.arrivalMin }) : '',
  ].filter(Boolean);
  return parts.length ? parts.join(' · ') : null;
}

const ageMinText = (min: number) =>
  min < 1
    ? t('O-UI-LOC-AGE-NOW')
    : min < 60
      ? t('O-UI-LOC-AGE-MIN', { n: Math.floor(min) })
      : t('O-UI-LOC-AGE-HOUR', { n: Math.floor(min / 60) });

/** "Evde" / "Evden 1,2 km uzakta"; eve göre yeri söylenemiyorsa null. */
export const placeText = (l: EventLocation): string | null =>
  l.state === 'HOME'
    ? t('O-UI-LOC-HOME')
    : l.state === 'AWAY' && l.distanceM !== null
      ? l.distanceM >= 1000
        ? t('O-UI-LOC-AWAY-KM', { km: (l.distanceM / 1000).toLocaleString('tr-TR', { maximumFractionDigits: 1 }) })
        : t('O-UI-LOC-AWAY', { m: Math.round(l.distanceM) })
      : null;

/** "Evden 1,2 km uzakta · ±15 m · 4 dk önce". Koordinat metinde yoktur. */
export function locationText(l: EventLocation): string {
  return [
    placeText(l) ?? t('O-UI-LOC-UNSURE'),
    l.accuracyM !== null ? t('O-UI-LOC-ACCURACY', { m: Math.round(l.accuracyM) }) : '',
    l.ageMin !== null ? ageMinText(l.ageMin) : '',
  ]
    .filter(Boolean)
    .join(' · ');
}

/** Harita adresi: yalnız "Haritada aç" tıklanınca üretilir ve açılır (koordinat başka türlü dışarı gitmez). */
export const mapUrl = (l: Pick<EventLocation, 'lat' | 'lon'>) =>
  `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${l.lat},${l.lon}`)}`;

/** Kırmızı kişi bandı: 112 başka ilin merkezinden aranır. Kayıttaki eksikler ayrı kartta (`missingTexts`). */
export function flagTexts(f: PersonFlags | null | undefined): string[] {
  if (!f?.outOfProvince) return [];
  return [
    t('O-UI-FLAG-OUT-OF-PROVINCE', { city: f.city }) +
      (f.directNumber ? ` · ${t('O-UI-FLAG-DIRECT', { number: f.directNumber })}` : ''),
  ];
}

/** "Kayıtta eksik var" kartının satırları: ne eksik ve ne yapılacağı. */
export function missingTexts(f: PersonFlags | null | undefined): string[] {
  if (!f) return [];
  return [
    f.noAddress ? t('O-UI-MISSING-ADDRESS') : '',
    f.noContacts ? t('O-UI-MISSING-CONTACTS') : f.neighborOnly ? t('O-UI-MISSING-KIN') : '',
  ].filter(Boolean);
}

/**
 * Aranacak kimsesi olmayan yakın / komşu adımı. Sunucu kimin aranacağını (`party`) yalnız olayı yürütene söyler ve bu
 * adımı kendiliğinden atlamaz: tek basışla atlanır. Kişi bilgisini vermeyen eski API'de hiçbir adım eksik sayılmaz.
 */
export const isMissingParty = (s: StepView, d: Pick<EventWithChain, 'personFlags'> | null, mine: boolean) =>
  mine &&
  !!d?.personFlags &&
  !s.party &&
  !s.result &&
  !s.calledAt &&
  (s.target === 'CONTACT' || s.target === 'NEIGHBOR');

/** "14 Kasım" */
export const longDay = (iso: string) => new Date(iso).toLocaleDateString('tr-TR', { day: 'numeric', month: 'long' });

export function holdText(h: EventWithChain['hold']): string | null {
  if (!h) return null;
  const until = longDay(h.until);
  return t(h.reason === 'HOSPITAL' ? 'O-UI-HOLD-HOSPITAL' : 'O-UI-HOLD-TRAVEL', { until });
}

/** Abonelik rozeti; kurum kişisinde (status null) ve bilinmeyen durumda yalnız koruma kapalıysa görünür. */
export function subscriptionBadge(s: EventWithChain['subscription']): { text: string; active: boolean } | null {
  if (!s) return null;
  const code = s.status ? `O-UI-SUB-${s.status}` : null;
  const status = code && has(code) ? t(code) : null;
  if (s.protectionActive) return status ? { text: status, active: true } : null;
  return { text: [status, t('O-UI-SUB-UNPROTECTED')].filter(Boolean).join(' · '), active: false };
}

/**
 * Sistemin (ve cihazdan gelen kullanıcı cevabının) notu kod olabilir (`CHARGING`, `resolved`); katalogda yoksa ham kod
 * gösterilmez. Operatör ve aile notu her zaman gösterilir: tek kelimelik devir notu ("hastanede") kod sanılmasın.
 */
const noteText = (note: string | null, actor: string): string | null => {
  if (!note) return null;
  if (has(note)) return t(note);
  const machine = actor === 'SYSTEM' || actor === 'USER';
  return machine && /^(?:[A-Z0-9_:-]+|[a-z_]+)$/.test(note) ? null : note;
};

const ACTORS = new Set(['SYSTEM', 'USER', 'FAMILY']);

export interface TimelineRow {
  at: string;
  /** Durum değişmediyse (aile notu, devir notu) null. */
  state: string | null;
  actor: string;
  note: string | null;
}
/** Zaman çizelgesi satırları: operatör kimliği yerine "Siz" / "Operatör". */
export const timelineRows = (items: TimelineItem[] | undefined, me: string): TimelineRow[] =>
  (items ?? []).map((x) => ({
    at: x.at,
    state: x.from === x.to ? null : t(`O-STATE-${x.to}`),
    actor: t(ACTORS.has(x.actor) ? `O-UI-ACTOR-${x.actor}` : x.actor === me ? 'O-UI-ACTOR-ME' : 'O-UI-ACTOR-OPERATOR'),
    note: noteText(x.note, x.actor),
  }));

/** Olayın sunucu notları (ör. kuyruğa düştükten sonra gelen "İyiyim"); katalogda olmayan kod atlanır. */
export function eventNotes(d: EventWithChain | null): string[] {
  const codes = (d?.event.notes ?? []).map((n) => n.code).filter((c) => c !== FAMILY_UNREACHABLE && has(c));
  // Aranacak yakını yoksa "yakınları arayın" denmez.
  const alone = !!(d?.personFlags?.noContacts || d?.personFlags?.neighborOnly);
  const family = alone ? 'O-NOTE-FAMILY-UNREACHABLE-ALONE' : FAMILY_UNREACHABLE;
  return [...(familyUnreachable(d) ? [family] : []), ...codes].map((c) => t(c));
}
const FAMILY_UNREACHABLE = 'O-NOTE-FAMILY-UNREACHABLE';
/** Aileye acil bildirim ulaşmadı; geç de olsa ulaşınca sunucu alanı boşaltır ve not kalkar. */
const familyUnreachable = (d: EventWithChain | null) => !!d?.event.familyUnreachableAt;

/** Yanında olduğu söylenen yakını "iyi" dedi (sunucuda `with_person`). */
const kinSaysOk = (s: StepView) => s.assessment === 'OK' && s.withPerson === true;

/**
 * Kişiyle görüşüldü mü: sunucu söyler (kapanış denetimiyle aynı sorgu, kişinin kendi gelen araması dahil). Alan yoksa
 * (eski API) adımlardan hesaplanır: cihaz adımı ulaşıldı ve durumu değerlendirildi, yanındaki yakını "iyi" dedi ya da
 * soruya "İyiyim" cevabı var. Değerlendirmesiz "ulaşıldı" (hat kesildi, konuşamıyor) görüşme değildir.
 */
export const personReached = (d: CardFactsSource | null): boolean =>
  d?.personReached ??
  (!!d?.chain?.steps.some((s) => s.result === 'REACHED' && ((isDeviceStep(s) && !!s.assessment) || kinSaysOk(s))) ||
    !!d?.ladder?.prompts?.some((p) => p.answer === 'OK'));
type CardFactsSource = Pick<EventWithChain, 'chain' | 'ladder' | 'personReached'> & {
  event?: Pick<EventRecord, 'transitions'>;
};

/** Saat dışı diye sistemin atladığı adım: operatör gerekçeyle geri açabilir. */
export const isOutOfHours = (s: { result?: string; reason?: string }) =>
  s.result === 'SKIPPED' && /^O-SKIP-OUT-OF-HOURS$/.test(s.reason ?? '');

const KIN = new Set(['CONTACT', 'NEIGHBOR', 'KEY_HOLDER']);
/** Sunucunun adım açtığı durumlar: 112 beklerken (CONFIRMED_EMERGENCY) önce 112, "iyi" teyidinden sonra hiçbiri. */
const REOPENS = new Set(['OPERATOR_ASSIGNED', 'CONTACT_CHAIN', 'DISPATCH']);
/**
 * T-113: meşgul çıkan yakın, komşu ya da anahtar sahibi yeniden aranabilir (sunucunun `reopen` kuralı): süren arama
 * yokken; yükseltilen olayın eski planındaki adım açılmaz (yeni planda aynı kişiler vardır).
 */
export const canRetryBusy = (s: StepView, steps: StepView[], state: string) =>
  s.result === 'BUSY' &&
  KIN.has(s.target) &&
  REOPENS.has(state) &&
  !steps.some((x) => (x.calledAt && !x.result) || (x.reason === 'upgraded' && x.n >= s.n));

/**
 * Sıra 112'ye geldi ama arada meşgul çıkan biri var: ilk yeniden denenecek adım. Bir kez önerilir (satırdaki düğme
 * kalır); 112 aranmaya başladıysa ya da 112 sınırı geçtiyse önerilmez, 112 bekletilmez.
 */
export function busyBefore112(
  chain: { steps: StepView[]; current: number | null } | null,
  state: string,
  left112: number | undefined,
): StepView | null {
  const current = chain?.steps.find((s) => s.n === chain.current);
  if (!chain || current?.kind !== 'CALL_112' || current.calledAt || (left112 ?? 0) < 0) return null;
  return chain.steps.find((s) => !s.reopenedAt && canRetryBusy(s, chain.steps, state)) ?? null;
}

/** Yakın / komşu / anahtar sahibi adımı: "Kişinin yanında mı?" sorulur (cihaz adımında konuşan kişinin kendisidir). */
export const asksWithPerson = (s: Pick<StepView, 'kind' | 'target'>) => s.kind !== 'CALL_112' && !isDeviceStep(s);

export const NO_TRIAGE: StepTriage = Object.fromEntries(TRIAGE_KEYS.map((k) => [k, 'UNKNOWN'])) as StepTriage;
/** Hiç soru cevaplanmadıysa gönderilmez. */
export const triageAnswered = (x: StepTriage) => TRIAGE_KEYS.some((k) => x[k] !== 'UNKNOWN');

/**
 * "Kişi iyi" denebilir mi: yakın adımında önce yanında olup olmadığı sorulur; bilinci ya da nefesi yok denmişse "iyi"
 * çelişkidir (yanlış tuş acil olayı kapatmasın).
 */
export const canSayOk = (s: Pick<StepView, 'kind' | 'target'>, withPerson: boolean | null, x: StepTriage) =>
  (!asksWithPerson(s) || withPerson !== null) && x.conscious !== 'NO' && x.breathing !== 'NO';

/** Sunucu "yanında mı"yı tanıyor mu: aynı sürümde gelen alanlardan anlaşılır (eski API alanı sessizce yutar). */
export const knowsWithPerson = (d: EventWithChain | null) => !!d && !!(d.timeline ?? d.personFlags);

/**
 * "Ulaşıldı" sonrası değerlendirmenin adım sonucu. Yakını yanında değilken "iyi" teyit değildir. Eski API bunu
 * bilmez ve olayı "teyitli iyi" yapıp kalan adımları atlardı: ona değerlendirmesiz "ulaşıldı" gider, zincir sürer.
 */
export function assessBody(
  a: 'OK' | 'EMERGENCY' | 'CONTINUE',
  x: { step: Pick<StepView, 'kind' | 'target'>; withPerson: boolean | null; triage: StepTriage; knows: boolean },
): Omit<StepResultBody, 'note'> {
  const asked = asksWithPerson(x.step) && x.withPerson !== null;
  const hearsay = a === 'OK' && asked && !x.withPerson;
  return {
    result: 'REACHED',
    ...(a === 'CONTINUE' || (hearsay && !x.knows) ? {} : { assessment: a }),
    ...(asked ? { withPerson: x.withPerson! } : {}),
    ...(triageAnswered(x.triage) ? { triage: x.triage } : {}),
  };
}

/** Kapanış gerekçesi zorunlu mu (sunucu kuralı): gerçek P1/P2, kişiyle görüşülmeden "iyi" ya da "yanlış alarm". */
export const closeNeedsReason = (
  outcome: CloseOutcome | null,
  x: { reached: boolean; priority: number; isTest: boolean },
) => (outcome === 'OK' || outcome === 'FALSE_ALARM') && x.priority <= 2 && !x.isTest && !x.reached;

/** Kapanış özetinin dayandığı gerçekler (zincir adımlarından ve geçişlerden). */
export interface CloseFacts {
  /** Kişiyle görüşüldü (`personReached`). */
  reached: boolean;
  /** Kişi kendisi "iyiyim" dedi ya da yakını yanındayken "iyi" dedi (sunucunun F-SUM-OK kuralı). */
  okConfirmed: boolean;
  /** En az bir yakın, komşu ya da anahtar sahibine ulaşıldı. */
  kinReached: boolean;
  /** Olay DISPATCH'ten geçti (112 arandı). */
  dispatched: boolean;
}
export const closeFacts = (d: CardFactsSource | null): CloseFacts => {
  const done = d?.chain?.steps.filter((s) => s.result === 'REACHED' && s.kind !== 'CALL_112') ?? [];
  return {
    reached: personReached(d),
    okConfirmed: done.some((s) => s.assessment === 'OK' && (isDeviceStep(s) || kinSaysOk(s))),
    kinReached: done.some(asksWithPerson),
    dispatched: !!d?.event?.transitions?.some((x) => x.to === 'DISPATCH'),
  };
};

/**
 * "112 zincir dışında arandı" sorulan sonuçlar: sunucu işaretlenirse türü ne olursa olsun 112 sürecini açar; sorulmazsa
 * aranmamış sayar. Süreç zaten başladıysa sorulmaz.
 */
export const asks112For = (ev: Pick<EventRecord, 'state' | 'isTest'>): CloseOutcome[] =>
  ev.state === 'DISPATCH' ? [] : ev.isTest ? ['EMERGENCY'] : ['EMERGENCY', 'UNREACHABLE'];

type SummaryFacts = CloseFacts & { notified112: boolean };
const SUMMARY_FITS: Record<SummaryCode, (o: CloseOutcome, x: SummaryFacts) => boolean> = {
  'F-SUM-OK': (o, x) => o !== 'UNREACHABLE' && o !== 'EMERGENCY' && x.okConfirmed,
  'F-SUM-112': (o, x) => x.dispatched || (x.notified112 && (o === 'EMERGENCY' || o === 'UNREACHABLE')),
  'F-SUM-FALSE': (o) => o === 'FALSE_ALARM',
  'F-SUM-UNREACHABLE': (o) => o === 'UNREACHABLE',
};
/** Seçilebilir özetler: sunucunun kabul ettikleri, bire bir (chain.service `summaryFits`; close-rules.test). */
export const summaryChoices = (outcome: CloseOutcome | null, x: SummaryFacts): SummaryCode[] =>
  outcome ? SUMMARY_CODES.filter((c) => SUMMARY_FITS[c](outcome, x)) : [];

/**
 * Seçili gelen özet; olmamış bir şey kendiliğinden söylenmesin: "doğruladık" yalnız kişiyle ya da yanındaki yakınıyla
 * görüşüldüyse, "ulaşamadık" bir yakına ulaşıldıysa (kimseye ulaşılmadıysa operatör seçer). Hiçbiri uymuyorsa '' (özet gönderme).
 */
export function suggestedSummary(outcome: CloseOutcome | null, x: SummaryFacts): SummaryCode | '' {
  const on112 = x.dispatched || x.notified112 ? 'F-SUM-112' : '';
  switch (outcome) {
    case 'OK':
      return x.okConfirmed ? 'F-SUM-OK' : '';
    case 'FALSE_ALARM':
      return x.reached || x.okConfirmed ? 'F-SUM-FALSE' : '';
    case 'UNREACHABLE':
      return on112 || (x.kinReached ? 'F-SUM-UNREACHABLE' : '');
    case 'EMERGENCY':
      return on112;
    default:
      return '';
  }
}
