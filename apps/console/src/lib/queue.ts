import type { QueueItem } from './api';
import { has, t } from './i18n';
import { DEADLINE_STATES } from './ladder';

/** Canlı kuyruk durumu (T-022 mesajlarından). Saf; test edilir. */
export interface QueueState {
  items: QueueItem[];
  /**
   * Son güncellemede ses + üst bar uyarısı gerektiren olay: ilk kez görülen, kuyruğa geri dönen veya
   * sahipsiz bırakılan olay, önceliği yükselen olay veya
   * yeni alarm gelen olay (denetim bulgu 9).
   */
  arrived?: QueueItem;
  /** Mevcut olaya gelen yeni alarmın türü (varsa). */
  alarm?: string;
  /** T-113: açık olaylara bu oturumda canlı gelen alarmlar (sayı ve son tür); kapanış penceresi bununla uyarır. */
  alarms?: Record<string, LiveAlarm>;
}
export interface LiveAlarm {
  n: number;
  type: string;
}
/** Canlı alarmın adı ("SOS", "Düşme", "kişi yardım istedi"); konsolun bilmediği neden null. */
export const liveAlarmLabel = (type: string | undefined): string | null =>
  type === 'HELP_ASKED' ? t('O-UI-ALARM-HELP') : type && has(`O-TYPE-${type}`) ? t(`O-TYPE-${type}`) : null;

/** Listede kalan olayların alarmları. */
const alarmsOf = (alarms: QueueState['alarms'], items: QueueItem[]) => {
  const kept = Object.entries(alarms ?? {}).filter(([id]) => items.some((i) => i.eventId === id));
  return kept.length ? { alarms: Object.fromEntries(kept) } : {};
};

/** Üst bardaki geliş metni. `alarm`: sunucunun gönderdiği alarm türü ya da öncelik yükselme nedeni. */
export function arrivalText(i: QueueItem, alarm: string | undefined, me: string, now: number): string {
  const type = t(`O-TYPE-${i.type}`);
  if (alarm === 'HELP_ASKED') return t('O-UI-HELP-ASKED', { type });
  if (emergencyWaits(i)) return t('O-UI-EMERGENCY-BACK', { type });
  if (alarm) return t('O-UI-NEW-ALARM', { type: has(`O-TYPE-${alarm}`) ? t(`O-TYPE-${alarm}`) : type });
  return t(isOrphan(i, me, now) ? 'O-UI-ORPHAN' : 'O-UI-NEW-EVENT', { type });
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
 * Öncelik → kuyruğun başı (acil teyidi verilip bırakılan, yardım isteyen, P2 değer kombinasyonu) → P1'de 112 son
 * sınırı (T-108) → yaş → kimlik (sunucuyla aynı sıra).
 */
export const order = (a: QueueItem, b: QueueItem) =>
  a.priority - b.priority ||
  Number(!!b.headOfQueue) - Number(!!a.headOfQueue) ||
  (a.priority === 1 ? byDeadline(a, b) : 0) ||
  a.createdAt.localeCompare(b.createdAt) ||
  a.eventId.localeCompare(b.eventId);

const isWaiting = (i: { state: string }) => i.state === 'OPERATOR_QUEUE';

/** Acil teyidi verilmiş ama kimsenin yürütmediği (kuyrukta ya da teklifte) olay: 112 henüz aranmadı. */
export const emergencyWaits = (i: QueueItem) =>
  !!i.emergencyConfirmed && (isWaiting(i) || i.state === 'OPERATOR_ASSIGNED');

/** T-108: 112 son sınırına kalan sn (negatif = geçti); sınır yok, 112 arandı ya da kişi iyi → undefined. */
export function deadlineLeftSec(i: QueueItem, now: number): number | undefined {
  if (!i.call112DeadlineAt || !DEADLINE_STATES.has(i.state)) return undefined;
  return Math.floor((Date.parse(i.call112DeadlineAt) - now) / 1000);
}
export const deadlinePassed = (i: QueueItem, now: number) => (deadlineLeftSec(i, now) ?? 0) < 0;

/** Kuyruğun başına alınmış, bekleyen P1: hiçbir olay önüne geçmez. */
const atFront = (i: QueueItem) => i.priority === 1 && !!i.headOfQueue && isWaiting(i);
/**
 * Ekran sırası: öne alınan bekleyen P1'ler, sonra 112 sınırı geçen olaylar (en eski sınır önce) önceliğe bakılmadan;
 * ötekiler yerinde.
 */
export function byUrgency(items: QueueItem[], now: number): QueueItem[] {
  const passed = items.filter((i) => deadlinePassed(i, now) && !atFront(i));
  if (!passed.length) return items;
  return [
    ...items.filter(atFront),
    ...passed.sort(byDeadline),
    ...items.filter((i) => !atFront(i) && !deadlinePassed(i, now)),
  ];
}

/** Operatörün yürüttüğü (teyitli dahil) olay durumları. */
export const HELD: readonly string[] = [
  'OPERATOR_ASSIGNED',
  'CONTACT_CHAIN',
  'CONFIRMED_OK',
  'CONFIRMED_EMERGENCY',
  'DISPATCH',
];
/**
 * Bırakılan olay nereye gider (sunucu kuralı): acil teyitli olay P1 olarak kuyruğun başına; "iyi" teyitli ve 112 süreci
 * başlamış olay kuyruğa dönmez, biri devralana kadar sahipsiz kalır; ötekiler kuyruğa.
 */
export type ReleasesTo = 'queue' | 'front' | 'ownerless';
export const releasesTo = (state: string): ReleasesTo =>
  state === 'CONFIRMED_EMERGENCY' ? 'front' : state === 'CONFIRMED_OK' || state === 'DISPATCH' ? 'ownerless' : 'queue';

/**
 * Yürütülüyor görünen ama kimsede olmayan olay: bırakılmış ya da kilidi düşmüş. "İyi" teyitli ve 112 süreci başlamış
 * olay kuyruğa dönmez; sunucu kilidi siler (`lockUntil` null) ama `lockedBy` eski operatörde kalır. Bağlantı kopukken
 * kilitler yenilenmiş olabilir: `now` yerine kopma anı verilir ki başkasının olayı sahipsiz görünmesin.
 */
export const isOrphan = (i: QueueItem, me: string, now: number) =>
  HELD.includes(i.state) && i.lockedBy !== me && (unowned(i) || new Date(i.lockUntil!).getTime() <= now);

/** Bendeki açık olaylar (kabulümü bekleyen teklif hariç). */
export const heldBy = (items: QueueItem[], me: string, now: number) =>
  items.filter((i) => i.lockedBy === me && HELD.includes(i.state) && !offerFor(i, me, now));

/**
 * T-101 tekrar çalan alarm: üstlenilmemiş (kuyrukta ya da sahipsiz) P1/P2 olaylar, 112 sınırı geçmiş sahipsiz olaylar
 * ve bana teklif edilmiş, kabulümü bekleyenler; en acili önce. Biri üstlenene kadar susmaz. Test olayı çalmaz.
 * `lockNow`: kilitlerin değerlendirildiği an (`isOrphan`).
 */
export const waitingAlarms = (items: QueueItem[], me: string, now: number, lockNow = now): QueueItem[] =>
  byUrgency(items, now).filter(
    (i) =>
      !i.isTest &&
      (i.priority <= 2 || deadlinePassed(i, now)) &&
      (isWaiting(i) || isOrphan(i, me, lockNow) || offerFor(i, me, now)),
  );

/**
 * T-108: elimdeki, 112 son sınırı geçmiş olaylar: ayrı tonla çalar (yeni alarmı maskelemesin). Başka operatörün
 * yürüttüğü olayda yalnız satır kırmızıdır (amire ayrıca uyarı gider).
 */
export const overdueMine = (items: QueueItem[], me: string, now: number): QueueItem[] =>
  byUrgency(heldBy(items, me, now), now).filter((i) => !i.isTest && deadlinePassed(i, now));

/**
 * Kimsenin yürütmediği olay, sunucu verisiyle: geliş sesi sunucu kilidi düşürdüğünde bir kez çalar. Süresi dolup henüz
 * düşürülmemiş kilit `isOrphan`dadır (tekrar çalan alarm).
 */
const unowned = (i: QueueItem) => isWaiting(i) || (HELD.includes(i.state) && (!i.lockedBy || !i.lockUntil));

export function queueReducer(s: QueueState, a: QueueAction): QueueState {
  switch (a.type) {
    case 'snapshot': {
      // Bağlantı kopukken veya canlı yayın düşmüşken gelen olay da seslidir (en acili).
      const items = [...a.items].sort(order);
      const arrived = items.find((i) => {
        const prev = s.items.find((p) => p.eventId === i.eventId);
        return unowned(i) && (!prev || !unowned(prev) || i.priority < prev.priority);
      });
      return { items, ...(arrived ? { arrived } : {}), ...alarmsOf(s.alarms, items) };
    }
    case 'upsert': {
      const prev = s.items.find((i) => i.eventId === a.item.eventId);
      const items = [...s.items.filter((i) => i.eventId !== a.item.eventId), a.item].sort(order);
      const fresh = unowned(a.item) && (!prev || !unowned(prev)); // yeni, kuyruğa geri dönmüş ya da sahipsiz kalmış
      const raised = !!prev && a.item.priority < prev.priority;
      const arrived = fresh || raised || a.alarm ? a.item : undefined;
      const alarms = a.alarm
        ? { ...s.alarms, [a.item.eventId]: { n: (s.alarms?.[a.item.eventId]?.n ?? 0) + 1, type: a.alarm } }
        : s.alarms;
      return { items, arrived, ...(a.alarm && arrived ? { alarm: a.alarm } : {}), ...alarmsOf(alarms, items) };
    }
    case 'remove': {
      const items = s.items.filter((i) => i.eventId !== a.eventId);
      return { items, ...alarmsOf(s.alarms, items) };
    }
  }
}

/** Seçimi koru; seçili olay düştüyse aynı sıradaki (yoksa son) olaya geç. */
export function keepSelection(prev: QueueItem[], next: QueueItem[], selected: string | null): string | null {
  if (!next.length) return null;
  if (selected && next.some((i) => i.eventId === selected)) return selected;
  const idx = selected ? prev.findIndex((i) => i.eventId === selected) : 0;
  return next[Math.min(Math.max(idx, 0), next.length - 1)]!.eventId;
}

/**
 * 0039: olay bir operatöre atandı ya da devredildi ve kabulü bekleniyor (süre dolmadı). Teyitli ve 112'deki olayın
 * devrinde durum değişmez, yalnız teklif süresi gelir.
 */
export const isOffered = (x: { state: string; offerUntil?: string | null }, now: number) =>
  HELD.includes(x.state) && !!x.offerUntil && new Date(x.offerUntil).getTime() > now;

/** Durum rozeti: kabul bekleyen teklif "Üstlenildi" değil "Teklif edildi" görünür; teyit ve 112 durumu gizlenmez. */
export const stateLabel = (x: { state: string; offerUntil?: string | null }, now: number) =>
  x.state === 'OPERATOR_ASSIGNED' && isOffered(x, now) ? 'O-UI-STATE-OFFERED' : `O-STATE-${x.state}`;

/** 0039: olay bana otomatik atandı ve kabulümü bekliyor (süre dolmadı). */
export const offerFor = (item: QueueItem, me: string, now: number) => item.lockedBy === me && isOffered(item, now);

/** Bu güncellemede bana yeni gelen atama (önceki listede bekleyen teklif değildi); yoksa null. */
export function newOffer(prev: QueueItem[], next: QueueItem[], me: string): QueueItem | null {
  const was = new Set(prev.filter((i) => i.lockedBy === me && i.offerUntil).map((i) => `${i.eventId}:${i.offerUntil}`));
  return (
    next.find(
      (i) => i.lockedBy === me && HELD.includes(i.state) && i.offerUntil && !was.has(`${i.eventId}:${i.offerUntil}`),
    ) ?? null
  );
}

/**
 * Devralınabilir mi: operatördeki (teyitli dahil) olayın kilidi dolmuş veya amir bırakmış, ben değilim.
 * Sunucu kuralıyla aynı (EventService.operate claim); sunucu yine 409 ile korur.
 */
export const canTakeOver = (item: QueueItem, me: string, now: number) =>
  HELD.includes(item.state) && item.lockedBy !== me && (!item.lockUntil || new Date(item.lockUntil).getTime() <= now);
