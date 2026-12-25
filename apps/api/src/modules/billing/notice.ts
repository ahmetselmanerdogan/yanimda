import { type KafkaEnvelope, type NotifyRequest, TOPICS } from '@yanimda/contracts';
import { v7 as uuidv7 } from 'uuid';

import type { OutboxBus } from '../../common/outbox';
import type { Tx } from '../../db/client';
import type { Notice } from './lifecycle';

/** Aile bildirimini işlemle aynı transaction'da outbox'a yazar (`notify.requested`). */
export async function publishNotice(
  outbox: Pick<OutboxBus, 'publish'>,
  tx: Tx,
  personId: string,
  n: Notice,
  now: Date,
  countryCode = 'TR',
): Promise<void> {
  const payload: NotifyRequest = {
    code: n.code,
    audience: 'FAMILY',
    protectedPersonId: personId,
    dedupeKey: n.dedupeKey,
    ...(n.vars ? { vars: n.vars } : {}),
  };
  const env: KafkaEnvelope<NotifyRequest> = {
    eventId: uuidv7(),
    type: TOPICS.notifyRequested,
    version: 1,
    occurredAt: now.toISOString(),
    countryCode,
    subjectUserId: personId,
    payload,
  };
  await outbox.publish(TOPICS.notifyRequested, env, tx);
}

/** Gündüz mü (09:00–20:00, kişinin saat diliminde): acil olmayan hatırlatmalar gece gitmez. */
export function daytime(now: Date, timeZone: string): boolean {
  let hour: number;
  try {
    hour = Number(new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', hourCycle: 'h23' }).format(now));
  } catch {
    return true;
  }
  return hour >= 9 && hour < 20;
}
