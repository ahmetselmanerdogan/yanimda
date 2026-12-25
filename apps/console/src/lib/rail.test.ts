import { describe, expect, it } from 'vitest';

import { RAIL_TICKS, railTicks } from './rail';

describe('süre çizgisi', () => {
  const start = Date.parse('2026-12-25T10:00:00Z');
  const end = start + 180_000; // SOS: 180 sn, çizik başına 3 sn
  const count = (now: number) => railTicks(start, end, now).filter((x) => x === 'past').length;

  it('geçen süre kadar dolar, son çizik 112 sınırıdır', () => {
    expect(railTicks(start, end, start)).toHaveLength(RAIL_TICKS);
    expect(count(start)).toBe(1);
    expect(count(start + 30_000)).toBe(11);
    expect(railTicks(start, end, start).at(-1)).toBe('end');
  });
  it('sınır geçince tamamı dolu, taşmaz', () => {
    expect(count(end + 600_000)).toBe(RAIL_TICKS - 1);
  });
  it('sıradaki hedef yerinde işaretlenir; çizginin dışındaysa ya da sınırla çakışırsa işaretlenmez', () => {
    expect(railTicks(start, end, start, start + 30_000)[10]).toBe('target');
    for (const t of [start - 60_000, end, end + 60_000])
      expect(railTicks(start, end, start, t)).not.toContain('target');
  });
  it('sınır başlangıçtan önceyse çizgi yok', () => {
    expect(railTicks(end, start, start)).toEqual([]);
  });
});
