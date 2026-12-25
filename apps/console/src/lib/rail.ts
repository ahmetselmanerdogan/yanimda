/** Olay ekranındaki süre çizgisi: olayın operatöre düştüğü andan 112 son sınırına kadar. Saf; test edilir. */
export const RAIL_TICKS = 61;
export type RailTick = 'past' | 'future' | 'target' | 'end';

/** `target`: sıradaki hedefin anı (üstlenme ya da ilk arama); çizginin dışındaysa işaretlenmez. */
export function railTicks(start: number, end: number, now: number, target?: number): RailTick[] {
  const span = end - start;
  if (!(span > 0)) return [];
  const last = RAIL_TICKS - 1;
  const at = target === undefined ? -1 : Math.round(((target - start) / span) * last);
  return Array.from({ length: RAIL_TICKS }, (_, i) =>
    i === last ? 'end' : i === at ? 'target' : start + (i / last) * span <= now ? 'past' : 'future',
  );
}
