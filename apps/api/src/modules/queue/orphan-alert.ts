import type { EventState } from '@yanimda/contracts';

import type { OutboxBus } from '../../common/outbox';
import type { Db } from '../../db/client';
import type { EventRecord } from '../event/event.repository';
import { raiseAlert } from '../metrics/alert-writer';

/** Teyitli olay elden bırakılınca herkes uyarılır: 112 yolundaki iş yarım kalabilir. */
const CONFIRMED = new Set<EventState>(['CONFIRMED_OK', 'CONFIRMED_EMERGENCY', 'DISPATCH']);
export const isConfirmed = (s: EventState) => CONFIRMED.has(s);

/** Teyitli olay sahipsiz bırakıldı (devir, kabul edilmeyen teklif) → O-LOCK-LOST; ilk üstlenen devralır. */
export async function alertOrphan(
  db: Db,
  outbox: OutboxBus | undefined,
  ev: Pick<EventRecord, 'id' | 'type'>,
  previousOperatorId: string,
  now: Date,
): Promise<void> {
  if (!outbox) return;
  await raiseAlert(
    db,
    outbox,
    {
      dedupeKey: `handover-missed:${ev.id}:${now.toISOString()}`,
      code: 'O-LOCK-LOST',
      eventId: ev.id,
      eventType: ev.type,
      operatorId: previousOperatorId,
    },
    now,
  );
  outbox.notifyCommitted();
}
