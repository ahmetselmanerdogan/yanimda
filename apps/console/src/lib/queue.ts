import type { QueueItem } from './api';
import { DEADLINE_STATES } from './ladder';

/** Canlı kuyruk durumu (T-022 mesajlarından). Saf; test edilir. */
export interface QueueState {
  items: QueueItem[];
  /**
   * Son güncellemede ses + üst bar uyarısı gerektiren olay: ilk kez görülen veya kuyruğa geri dönen
   * bekleyen olay, önceliği yükselen olay veya
   * yeni alarm gelen olay (denetim bulgu 9).
   */
  arrived?: QueueItem;
  /** Mevcut olaya gelen yeni alarmın türü (varsa). */
  alarm?: string;
}

export type QueueAction =
  | { type: 'snapshot'; items: QueueItem[] }
  | { type: 'upsert'; item: QueueItem; alarm?: string }
  | { type: 'remove'; eventId: string };

const deadlineMs = (i: QueueItem) => (i.call112DeadlineAt ? Date.parse(i.call112DeadlineAt) : Infinity);
/** Sınırı olmayan iki satırda Infinity − Infinity = NaN olmasın. */
const byDeadline = (a: QueueItem, b: QueueItem) => {
  const [x, y] = [deadlineMs(a), deadlineMs(b)];
  return x === y ? 0 : x < y ? -1 : 1;
};

/**
 * Öncelik → P1'de 112 son sınırı (T-108) → kuyruğun başı (T-092 P2 değer kombinasyonu) → yaş → kimlik (sunucuyla aynı
 * sıra).
 */
export const order = (a: QueueItem, b: QueueItem) =>
  a.priority - b.priority ||
  (a.priority === 1 ? byDeadline(a, b) : 0) ||
  Number(!!b.headOfQueue) - Number(!!a.headOfQueue) ||
  a.createdAt.localeCompare(b.createdAt) ||
  a.eventId.localeCompare(b.eventId);

const isWaiting = (i: { state: string }) => i.state === 'OPERATOR_QUEUE';

/** T-108: 112 son sınırına kalan sn (negatif = geçti); sınır yok, 112 arandı ya da kişi iyi → undefined. */
export function deadlineLeftSec(i: QueueItem, now: number): number | undefined {
  if (!i.call112DeadlineAt || !DEADLINE_STATES.has(i.state)) return undefined;
  return Math.floor((Date.parse(i.call112DeadlineAt) - now) / 1000);
}
export const deadlinePassed = (i: QueueItem, now: number) => (deadlineLeftSec(i, now) ?? 0) < 0;

/** Ekran sırası: 112 sınırı geçen olaylar (en eski sınır önce) önceliğe bakılmadan en üstte; ötekiler yerinde. */
export function byUrgency(items: QueueItem[], now: number): QueueItem[] {
  const passed = items.filter((i) => deadlinePassed(i, now));
  if (!passed.length) return items;
  return [...passed.sort(byDeadline), ...items.filter((i) => !deadlinePassed(i, now))];
}

/**
 * T-101 tekrar çalan alarm: üstlenilmemiş en acil P1/P2 olay (test değil) veya bana teklif edilmiş, kabulümü bekleyen
 * olay. Biri üstlenene kadar susmaz; yoksa null. T-108: 112 son sınırı geçince ses yeniden başlar: olay bendeyse ya da
 * kilidi düşmüşse. Başka operatörün yürüttüğü olayda yalnız satır kırmızıdır (amire ayrıca uyarı gider).
 */
export function ringing(items: QueueItem[], me: string, now: number): QueueItem | null {
  return (
    byUrgency(items, now).find(
      (i) =>
        !i.isTest &&
        ((deadlinePassed(i, now) && (i.lockedBy === me || canTakeOver(i, me, now))) ||
          (i.priority <= 2 && (isWaiting(i) || (i.lockedBy === me && isOffered(i, now))))),
    ) ?? null
  );
}

export function queueReducer(s: QueueState, a: QueueAction): QueueState {
  switch (a.type) {
    case 'snapshot': {
      // Bağlantı kopukken veya canlı yayın düşmüşken gelen olay da seslidir (en acili).
      const items = [...a.items].sort(order);
      const arrived = items.find((i) => {
        const prev = s.items.find((p) => p.eventId === i.eventId);
        return isWaiting(i) && (!prev || !isWaiting(prev) || i.priority < prev.priority);
      });
      return { items, ...(arrived ? { arrived } : {}) };
    }
    case 'upsert': {
      const prev = s.items.find((i) => i.eventId === a.item.eventId);
      const items = [...s.items.filter((i) => i.eventId !== a.item.eventId), a.item].sort(order);
      const fresh = isWaiting(a.item) && (!prev || !isWaiting(prev)); // yeni veya kuyruğa geri dönmüş
      const raised = !!prev && a.item.priority < prev.priority;
      const arrived = fresh || raised || a.alarm ? a.item : undefined;
      return { items, arrived, ...(a.alarm && arrived ? { alarm: a.alarm } : {}) };
    }
    case 'remove':
      return { items: s.items.filter((i) => i.eventId !== a.eventId) };
  }
}

/** Seçimi koru; seçili olay düştüyse aynı sıradaki (yoksa son) olaya geç. */
export function keepSelection(prev: QueueItem[], next: QueueItem[], selected: string | null): string | null {
  if (!next.length) return null;
  if (selected && next.some((i) => i.eventId === selected)) return selected;
  const idx = selected ? prev.findIndex((i) => i.eventId === selected) : 0;
  return next[Math.min(Math.max(idx, 0), next.length - 1)]!.eventId;
}

/** 0039: olay bir operatöre otomatik atandı ve kabulü bekleniyor (süre dolmadı). */
export const isOffered = (x: { state: string; offerUntil?: string | null }, now: number) =>
  x.state === 'OPERATOR_ASSIGNED' && !!x.offerUntil && new Date(x.offerUntil).getTime() > now;

/** Durum rozeti: kabul bekleyen teklif "Üstlenildi" değil "Teklif edildi" görünür. */
export const stateLabel = (x: { state: string; offerUntil?: string | null }, now: number) =>
  isOffered(x, now) ? 'O-UI-STATE-OFFERED' : `O-STATE-${x.state}`;

/** 0039: olay bana otomatik atandı ve kabulümü bekliyor (süre dolmadı). */
export const offerFor = (item: QueueItem, me: string, now: number) => item.lockedBy === me && isOffered(item, now);

/** Bu güncellemede bana yeni gelen atama (önceki listede bekleyen teklif değildi); yoksa null. */
export function newOffer(prev: QueueItem[], next: QueueItem[], me: string): QueueItem | null {
  const was = new Set(prev.filter((i) => i.lockedBy === me && i.offerUntil).map((i) => `${i.eventId}:${i.offerUntil}`));
  return (
    next.find(
      (i) =>
        i.lockedBy === me &&
        i.state === 'OPERATOR_ASSIGNED' &&
        i.offerUntil &&
        !was.has(`${i.eventId}:${i.offerUntil}`),
    ) ?? null
  );
}

const HELD = ['OPERATOR_ASSIGNED', 'CONTACT_CHAIN', 'CONFIRMED_OK', 'CONFIRMED_EMERGENCY', 'DISPATCH'];

/**
 * Devralınabilir mi: operatördeki (teyitli dahil) olayın kilidi dolmuş veya amir bırakmış, ben değilim.
 * Sunucu kuralıyla aynı (EventService.operate claim); sunucu yine 409 ile korur.
 */
export const canTakeOver = (item: QueueItem, me: string, now: number) =>
  HELD.includes(item.state) && item.lockedBy !== me && (!item.lockUntil || new Date(item.lockUntil).getTime() <= now);
