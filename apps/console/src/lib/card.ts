import {
  type CloseOutcome,
  type EventLocation,
  type EventWithChain,
  type PersonFlags,
  type StepParty,
  type StepResultBody,
  type StepTriage,
  type StepView,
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

/** "Evden 1,2 km uzakta · ±15 m · 4 dk önce". Koordinat metinde yoktur. */
export function locationText(l: EventLocation): string {
  const place =
    l.state === 'HOME'
      ? t('O-UI-LOC-HOME')
      : l.state === 'AWAY' && l.distanceM !== null
        ? l.distanceM >= 1000
          ? t('O-UI-LOC-AWAY-KM', { km: (l.distanceM / 1000).toLocaleString('tr-TR', { maximumFractionDigits: 1 }) })
          : t('O-UI-LOC-AWAY', { m: Math.round(l.distanceM) })
        : t('O-UI-LOC-UNSURE');
  return [
    place,
    l.accuracyM !== null ? t('O-UI-LOC-ACCURACY', { m: Math.round(l.accuracyM) }) : '',
    l.ageMin !== null ? ageMinText(l.ageMin) : '',
  ]
    .filter(Boolean)
    .join(' · ');
}

/** Harita adresi: yalnız "Haritada aç" tıklanınca üretilir ve açılır (koordinat başka türlü dışarı gitmez). */
export const mapUrl = (l: Pick<EventLocation, 'lat' | 'lon'>) =>
  `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${l.lat},${l.lon}`)}`;

/** Kırmızı kişi bantları. */
export function flagTexts(f: PersonFlags | null | undefined): string[] {
  if (!f) return [];
  const out: string[] = [];
  if (f.noAddress) out.push(t('O-UI-FLAG-NO-ADDRESS'));
  if (f.noContacts) out.push(t('O-UI-FLAG-NO-CONTACTS'));
  if (f.outOfProvince)
    out.push(
      t('O-UI-FLAG-OUT-OF-PROVINCE', { city: f.city }) +
        (f.directNumber ? ` · ${t('O-UI-FLAG-DIRECT', { number: f.directNumber })}` : ''),
    );
  return out;
}

export function holdText(h: EventWithChain['hold']): string | null {
  if (!h) return null;
  const until = new Date(h.until).toLocaleDateString('tr-TR', { day: 'numeric', month: 'long' });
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
export const eventNotes = (d: EventWithChain | null): string[] =>
  (d?.event.notes ?? []).filter((n) => has(n.code)).map((n) => t(n.code));

/** Kişinin kendisiyle görüşüldü mü (sunucu kuralı: cihaz adımı ulaşıldı ya da cihaz sorusuna "İyiyim"). */
export const personReached = (d: Pick<EventWithChain, 'chain' | 'ladder'> | null): boolean =>
  !!d &&
  (!!d.chain?.steps.some((s) => s.result === 'REACHED' && isDeviceStep(s)) ||
    !!d.ladder?.prompts?.some((p) => p.answer === 'OK'));

/** Saat dışı diye sistemin atladığı adım: operatör gerekçeyle geri açabilir. */
export const isOutOfHours = (s: { result?: string; reason?: string }) =>
  s.result === 'SKIPPED' && /^O-SKIP-OUT-OF-HOURS$/.test(s.reason ?? '');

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

/** Kapanış özetinin dayandığı gerçekler (zincir adımlarından). */
export interface CloseFacts {
  /** Kişinin kendisiyle görüşüldü. */
  reached: boolean;
  /** Kişi kendisi "iyiyim" dedi ya da yakını yanındayken "iyi" dedi (sunucunun F-SUM-OK kuralı). */
  okConfirmed: boolean;
  /** En az bir yakın, komşu ya da anahtar sahibine ulaşıldı. */
  kinReached: boolean;
}
export const closeFacts = (d: Pick<EventWithChain, 'chain' | 'ladder'> | null): CloseFacts => {
  const done = d?.chain?.steps.filter((s) => s.result === 'REACHED' && s.kind !== 'CALL_112') ?? [];
  return {
    reached: personReached(d),
    okConfirmed: done.some((s) => s.assessment === 'OK' && (isDeviceStep(s) || s.withPerson === true)),
    kinReached: done.some(asksWithPerson),
  };
};

/**
 * Aileye bırakılabilecek özetler, ilki önerilen; olmamış bir şey söylenemesin: "görüştük, iyi" yalnız iyi olduğu
 * teyitliyse, "yanlış alarm olduğunu doğruladık" yalnız kişiyle ya da yanındaki yakınıyla görüşüldüyse, "yakınlarına
 * haber verdik" yalnız birine ulaşıldıysa, "112" yalnız arandıysa. Liste boşsa özet gönderilmez.
 */
export function summaryChoices(outcome: CloseOutcome | null, x: CloseFacts & { notified112: boolean }): SummaryCode[] {
  const on112: SummaryCode[] = x.notified112 ? ['F-SUM-112'] : [];
  const ok: SummaryCode[] = x.okConfirmed ? ['F-SUM-OK'] : [];
  switch (outcome) {
    case 'OK':
      return ok;
    case 'FALSE_ALARM':
      return [...(x.reached || x.okConfirmed ? (['F-SUM-FALSE'] as const) : []), ...ok];
    case 'UNREACHABLE':
      return [...on112, ...(x.kinReached ? (['F-SUM-UNREACHABLE'] as const) : [])];
    case 'EMERGENCY':
      return on112;
    default:
      return [];
  }
}
