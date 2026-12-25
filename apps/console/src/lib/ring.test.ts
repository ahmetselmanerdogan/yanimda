import { describe, expect, it } from 'vitest';

import { RING_MS, RING_TALKING_MS, RingScheduler, TALKING_VOLUME } from './ring';

/** T-108 inceleme: 112 sınırı sesi geç başlamaz, yeni alarm ile sınır sesi birbirini susturmaz. */
/** Saniyede bir çağrılır (konsolun saati); çalınan sesler `saniye:tür`. */
const run = (
  r: RingScheduler,
  secs: number,
  at: (s: number) => { waiting?: string[]; overdue?: string[]; talking?: boolean },
) => {
  const out: string[] = [];
  for (let s = 0; s <= secs; s++) {
    const x = at(s);
    const due = r.next({ waiting: x.waiting ?? [], overdue: x.overdue ?? [] }, s * 1000, !!x.talking);
    if (due) out.push(`${s}:${due.kind}${due.volume < 1 ? ':kısık' : ''}`);
  }
  return out;
};

describe('tekrar çalan alarm zamanlaması', () => {
  it("üstlenilene kadar 6 sn'de bir; üstlenilince susar", () => {
    expect(run(new RingScheduler(), 20, (s) => ({ waiting: s < 15 ? ['a'] : [] }))).toEqual([
      '0:waiting',
      '6:waiting',
      '12:waiting',
    ]);
  });
  it('görüşme sürerken geçen 112 sınırı hemen ve tam sesle duyulur, tekrarı 30 sn sonra kısıktır', () => {
    expect(run(new RingScheduler(), 40, (s) => ({ talking: true, overdue: s >= 5 ? ['b'] : [] }))).toEqual([
      '5:overdue',
      '35:overdue:kısık',
    ]);
    expect(TALKING_VOLUME).toBeLessThan(1);
  });
  it('görüşmenin başlayıp bitmesi aralığı sıfırlamaz', () => {
    // 1. sn'de bir değişen görüşme durumu eski zamanlayıcıyı sürekli baştan kuruyordu.
    expect(run(new RingScheduler(), 7, (s) => ({ overdue: ['b'], talking: s % 2 === 1 }))).toEqual([
      '0:overdue',
      '6:overdue',
    ]);
  });
  it('sınır sesi çalarken gelen yeni alarm ayrı tonla hemen duyulur; ikisi de sürer ve üst üste binmez', () => {
    const played = run(new RingScheduler(), 20, (s) => ({ overdue: ['b'], waiting: s >= 6 ? ['yeni'] : [] }));
    expect(played).toEqual([
      '0:overdue',
      '6:waiting',
      '7:overdue',
      '12:waiting',
      '13:overdue',
      '18:waiting',
      '19:overdue',
    ]);
  });
  it('ikinci bekleyen olay aralığı beklemez', () => {
    expect(run(new RingScheduler(), 4, (s) => ({ waiting: s >= 2 ? ['a', 'c'] : ['a'] }))).toEqual([
      '0:waiting',
      '2:waiting',
    ]);
  });
  it('geliş sesi çalındıysa aynı olay hemen yinelenmez; yeniden sahipsiz kalan olay yeniden yeni sayılır', () => {
    const r = new RingScheduler();
    r.heard('a', 0);
    expect(run(r, 7, (s) => ({ waiting: ['a'], overdue: s < 1 ? ['b'] : [] }))).toEqual(['6:waiting']);
    expect(run(new RingScheduler(), 3, (s) => ({ waiting: s === 1 ? [] : ['a'] }))).toEqual(['0:waiting', '2:waiting']);
  });
  it('aralıklar: 6 sn, görüşmede 30 sn', () => {
    expect([RING_MS, RING_TALKING_MS]).toEqual([6_000, 30_000]);
  });
});
