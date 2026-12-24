import type { EventState } from '@yanimda/contracts';

import { call112Deadline } from '../chain/ladder';
import type { QueueItem } from '../event/event.repository';
import { call112DeadlineSecOf, type RulePack } from '../event/rules.loader';

export interface QueueRowView extends QueueItem {
  /** 112 son sınırı; türün sınırı yoksa, test olayında, 112 bildirildikten ya da kişi "iyi" çıktıktan sonra null. */
  call112DeadlineAt: string | null;
}

const NO_DEADLINE = new Set<EventState>(['CONFIRMED_OK', 'DISPATCH']);

/** Kuyruk satırının sıralama ve sayaç için gereken alanları (otomatik atama da aynı kuralı kullanır). */
export function deadlineOf(
  e: Pick<QueueItem, 'type' | 'state' | 'isTest' | 'escalatedAt'>,
  pack: RulePack,
): string | null {
  if (NO_DEADLINE.has(e.state)) return null;
  return call112Deadline(
    { isTest: e.isTest, ...(e.escalatedAt ? { escalatedAt: e.escalatedAt } : {}) },
    call112DeadlineSecOf(pack, e.type),
  );
}

/**
 * operasyon-1 (T-104): P1'ler kendi aralarında 112 sınırına kalan süreye göre (sınırı olmayan sonda); öteki öncelikler
 * geldiği sırada (kuyruk başı bayrağı, yaş). SOS'un 3 dakikası, daha önce açılmış düşmenin 5 dakikasından önce dolabilir.
 */
export function byDeadline<T extends { priority: number; call112DeadlineAt: string | null }>(rows: T[]): T[] {
  const at = (r: T) => (r.call112DeadlineAt ? Date.parse(r.call112DeadlineAt) : Infinity);
  return rows
    .map((r, i) => ({ r, i }))
    .sort(
      (a, b) =>
        a.r.priority - b.r.priority || (a.r.priority === 1 && at(a.r) !== at(b.r) ? at(a.r) - at(b.r) : 0) || a.i - b.i,
    )
    .map((x) => x.r);
}

export const queueRow = (item: QueueItem, pack: RulePack): QueueRowView => ({
  ...item,
  call112DeadlineAt: deadlineOf(item, pack),
});

export const queueRows = (items: QueueItem[], pack: RulePack): QueueRowView[] =>
  byDeadline(items.map((i) => queueRow(i, pack)));
