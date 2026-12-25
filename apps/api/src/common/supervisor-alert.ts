import { type KafkaEnvelope, type SupervisorAlert, TOPICS } from '@yanimda/contracts';
import { v7 as uuidv7 } from 'uuid';

import type { Tx } from '../db/client';
import { supervisorAlert } from '../db/schema';
import type { OutboxBus } from './outbox';

/** Tekilleştirme anahtarlı amir uyarısı. `code` katalog anahtarıdır; metin ve kişisel veri taşımaz. */
export type KeyedAlert = SupervisorAlert & { dedupeKey: string };

/**
 * Amir uyarısını bir kez yazar: önce kalıcı kayıt (event.supervisor_alert, dedupe_key tekil), yalnız ilk kez
 * yazılırsa aynı transaction'da outbox'a yayın (konsol canlı ekranı, web push). Aynı anahtar ikinci kez gelirse
 * hiçbir şey yapmaz. İlk kez yazıldıysa true; çağıran commit'ten sonra `notifyCommitted` der.
 */
export async function raiseSupervisorAlert(
  tx: Tx,
  outbox: Pick<OutboxBus, 'publish'>,
  alert: KeyedAlert,
  countryCode = process.env.COUNTRY_CODE ?? 'TR',
): Promise<boolean> {
  const ins = await tx
    .insert(supervisorAlert)
    .values({
      id: uuidv7(),
      dedupeKey: alert.dedupeKey,
      code: alert.code,
      eventId: alert.eventId,
      eventType: alert.eventType,
      operatorId: alert.operatorId ?? null,
      protectedPersonId: alert.protectedPersonId ?? null,
      persistent: alert.persistent ?? false,
      at: new Date(alert.at),
    })
    .onConflictDoNothing()
    .returning({ id: supervisorAlert.id });
  if (!ins.length) return false;
  const envelope: KafkaEnvelope<KeyedAlert> = {
    eventId: uuidv7(),
    type: TOPICS.supervisorAlert,
    version: 1,
    occurredAt: alert.at,
    countryCode,
    subjectUserId: alert.eventId ?? 'system',
    payload: alert,
  };
  await outbox.publish(TOPICS.supervisorAlert, envelope, tx);
  return true;
}
