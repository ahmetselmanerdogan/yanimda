/**
 * Tekrar çalan alarm zamanlaması (saf; test edilir). İki ayrı ses: sahipsiz bekleyen alarm ve elimdeki olayda geçen
 * 112 sınırı. Biri ötekini susturmaz; aynı anda ikisi gerekirse ikincisi bir sonraki saniyede çalar. Listeye yeni
 * giren olay beklemeden ve tam sesle duyulur; tekrarlar görüşme sürerken seyrek ve kısıktır (operatör 112 ile
 * konuşuyor olabilir).
 */
export type RingKind = 'waiting' | 'overdue';
export const RING_MS = 6_000;
export const RING_TALKING_MS = 30_000;
export const TALKING_VOLUME = 0.25;
/** Az önce çalan geliş sesinin üstüne binmesin. */
const GAP_MS = 1_000;

export class RingScheduler {
  private readonly lanes: Record<RingKind, { known: Set<string>; last: number }> = {
    waiting: { known: new Set(), last: -Infinity },
    overdue: { known: new Set(), last: -Infinity },
  };
  private quietUntil = -Infinity;

  /** Olayın geliş sesi zaten çalındı: hemen yinelenmez, tekrar aralığı şimdi başlar. */
  heard(id: string, now: number): void {
    this.lanes.waiting.known.add(id);
    this.lanes.waiting.last = now;
    this.quietUntil = now + GAP_MS;
  }

  /** Şimdi çalınacak ses; yoksa null. Saniyede bir ve liste değişince çağrılır. */
  next(ids: Record<RingKind, string[]>, now: number, talking: boolean): { kind: RingKind; volume: number } | null {
    let due: { kind: RingKind; volume: number } | null = null;
    for (const kind of ['waiting', 'overdue'] as const) {
      const lane = this.lanes[kind];
      lane.known = new Set(ids[kind].filter((id) => lane.known.has(id)));
      if (due || now < this.quietUntil || !ids[kind].length) continue;
      const fresh = lane.known.size < ids[kind].length;
      if (!fresh && now - lane.last < (talking ? RING_TALKING_MS : RING_MS)) continue;
      lane.known = new Set(ids[kind]);
      lane.last = now;
      due = { kind, volume: fresh || !talking ? 1 : TALKING_VOLUME };
    }
    return due;
  }
}
