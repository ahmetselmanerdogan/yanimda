import type { EventLocation, EventWithChain, PersonFlags, StepParty, TimelineItem } from './api';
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

/** Sistem notları kod olabilir (`CHARGING`, `resolved`); katalogda yoksa ham kod gösterilmez. */
const noteText = (note: string | null): string | null =>
  !note ? null : has(note) ? t(note) : /^(?:[A-Z0-9_:-]+|[a-z_]+)$/.test(note) ? null : note;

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
    note: noteText(x.note),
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
