/**
 * Süreç içi sabit pencere sayacı: Redis yokken kod tahmini sınırlarının yedeği (T-103, S-C-077). Ortak değildir (her
 * API kopyası kendi sayar) ama sınırı tümüyle açık bırakmaz. Yalnız kod girilen uçlar kullanır; sinyal yolu değil.
 */
export class MemoryWindow {
  private readonly rows = new Map<string, { n: number; until: number }>();
  /** @param max Tutulan en çok anahtar (bellek sınırı); dolunca süresi biten, yetmezse en eski atılır. */
  constructor(private readonly max = 10_000) {}

  /** Sayar ve penceredeki toplamı döner. */
  hit(key: string, windowSec: number, now = Date.now()): { count: number; ttlSec: number } {
    let r = this.rows.get(key);
    if (!r || r.until <= now) {
      this.rows.delete(key);
      if (this.rows.size >= this.max) this.prune(now);
      r = { n: 0, until: now + windowSec * 1000 };
      this.rows.set(key, r);
    }
    r.n++;
    return { count: r.n, ttlSec: Math.max(1, Math.ceil((r.until - now) / 1000)) };
  }

  /** Saymadan okur. */
  count(key: string, now = Date.now()): number {
    const r = this.rows.get(key);
    return r && r.until > now ? r.n : 0;
  }

  private prune(now: number) {
    for (const [k, r] of this.rows) if (r.until <= now) this.rows.delete(k);
    for (const k of this.rows.keys()) {
      if (this.rows.size < this.max) break;
      this.rows.delete(k);
    }
  }
}
