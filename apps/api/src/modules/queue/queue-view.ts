import type { EventState } from '@yanimda/contracts';

import { call112Deadline } from '../chain/ladder';
import type { QueueItem } from '../event/event.repository';
import type { EventService } from '../event/event.service';
import { call112DeadlineSecOf, type RulePack } from '../event/rules.loader';
import type { SyntheticService } from '../metrics/synthetic.service';

export interface QueueRowView extends QueueItem {
  /**
   * 112 son sınırı; türün sınırı yoksa, test olayında, 112 bildirildikten, kişi "iyi" çıktıktan ya da kişiye ulaşıldıktan
   * sonra null (acil teyidi varsa 112 bildirilene kadar sürer).
   */
  call112DeadlineAt: string | null;
}

const NO_DEADLINE = new Set<EventState>(['CONFIRMED_OK', 'DISPATCH']);

/** Kuyruk satırının sıralama ve sayaç için gereken alanları (otomatik atama da aynı kuralı kullanır). */
export function deadlineOf(
  e: Pick<QueueItem, 'type' | 'priority' | 'state' | 'isTest' | 'escalatedAt' | 'emergencyConfirmed' | 'personReached'>,
  pack: RulePack,
): string | null {
  if (NO_DEADLINE.has(e.state) || (e.personReached && !e.emergencyConfirmed)) return null;
  return call112Deadline(
    { isTest: e.isTest, ...(e.escalatedAt ? { escalatedAt: e.escalatedAt } : {}) },
    call112DeadlineSecOf(pack, e),
  );
}

/**
 * operasyon-1 (T-104): P1'ler kendi aralarında 112 sınırına kalan süreye göre (sınırı olmayan sonda); öteki öncelikler
 * geldiği sırada (kuyruk başı bayrağı, yaş). SOS'un 3 dakikası, daha önce açılmış düşmenin 5 dakikasından önce dolabilir.
 * Kuyruğun başına alınan P1 (T-102: acil teyidi verilip bırakılan, otomatik aramada yardım istenen) hepsinden öncedir.
 */
export function byDeadline<T extends { priority: number; headOfQueue: boolean; call112DeadlineAt: string | null }>(
  rows: T[],
): T[] {
  const at = (r: T) => (r.call112DeadlineAt ? Date.parse(r.call112DeadlineAt) : Infinity);
  const p1 = (a: T, b: T) => Number(b.headOfQueue) - Number(a.headOfQueue) || (at(a) === at(b) ? 0 : at(a) - at(b));
  return rows
    .map((r, i) => ({ r, i }))
    .sort((a, b) => a.r.priority - b.r.priority || (a.r.priority === 1 ? p1(a.r, b.r) : 0) || a.i - b.i)
    .map((x) => x.r);
}

export const queueRow = (item: QueueItem, pack: RulePack): QueueRowView => ({
  ...item,
  call112DeadlineAt: deadlineOf(item, pack),
});

export const queueRows = (items: QueueItem[], pack: RulePack): QueueRowView[] =>
  byDeadline(items.map((i) => queueRow(i, pack)));

/** Kuyruk sayfası, sentetik sonda testleri düşülmüş olarak (E5). */
export async function visibleQueue(
  events: Pick<EventService, 'queuePage'>,
  page: { limit: number; offset: number },
  synthetic?: Pick<SyntheticService, 'among'>,
): Promise<{ items: QueueItem[]; total: number }> {
  const q = await events.queuePage(page);
  const hidden = await synthetic?.among(q.items);
  return hidden?.size
    ? { items: q.items.filter((i) => !hidden.has(i.eventId)), total: q.total - hidden.size }
    : { items: q.items, total: q.total };
}
