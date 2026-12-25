import { type NotifyRequest, TOPICS } from '@yanimda/contracts';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';

import type { OutboxBus } from '../../common/outbox';
import type { Db, Tx } from '../../db/client';
import { device, vendorLink } from '../../db/schema';
import { BRIDGED_MODELS } from './adapters/ble-bridged.adapter';

/** T-103 (cihaz-13): yeni cihazla değiştirilen cihaz bu süre içinde geri alınabilir. */
export const RESTORE_WINDOW_MS = 24 * 3600_000;

/**
 * Cihazları emekli eder (çağıranın transaction'ında): token 401, sınırlara sayılmaz, geçmiş silinmez; üretici bağlantısı
 * kapanır. `replacedBy` verilirse devralma: geri alınabilsin diye push token'ı ve `enrolledAt` korunur (geri açılınca
 * cihazın elindeki token yeniden geçerli). Kaldırılmışken push gitmez (device-push `revoked_at` süzer); süre dolunca
 * token silinir (PushWakeService.clearRetiredTokens).
 * Zaten kaldırılmış cihazlara dokunmaz; gerçekten emekli edilenleri döner.
 */
export async function retireDevices(tx: Tx, ids: string[], now: Date, replacedBy: string | null): Promise<string[]> {
  if (!ids.length) return [];
  const rows = await tx
    .update(device)
    .set({ revokedAt: now, retiredAt: now, replacedBy, ...(replacedBy ? {} : { pushToken: null }) })
    .where(and(inArray(device.id, ids), isNull(device.revokedAt)))
    .returning({ id: device.id });
  // T-085 OEM (S9.4): ortak cihazının üretici bağlantısı ve bulut belirteci de anında geçersiz.
  await tx
    .update(vendorLink)
    .set({ status: 'REVOKED', revokedAt: now, tokenEnc: null })
    .where(and(inArray(vendorLink.deviceId, ids), eq(vendorLink.status, 'ACTIVE')));
  return rows.map((r) => r.id);
}

/** Bu telefon(lar) üzerinden bağlı etkin BLE cihazlar (telefon giderse köprüleri de gider, S4.8). */
export async function bridgedOf(tx: Pick<Tx, 'select'>, phoneIds: string[]): Promise<string[]> {
  if (!phoneIds.length) return [];
  const rows = await tx
    .select({ id: device.id })
    .from(device)
    .where(
      and(inArray(device.bridgeDeviceId, phoneIds), inArray(device.kind, BRIDGED_MODELS), isNull(device.revokedAt)),
    );
  return rows.map((r) => r.id);
}

/**
 * S-C-088: kişinin açık P1 / P2 olayı var mı (deneme olayı sayılmaz) — varken cihaz kaldırılmaz ve devralınmaz.
 * `from` verilirse yalnız bu cihazlardan birinin bildirdiği (kaynağı olduğu) olay sayılır.
 */
export async function hasOpenUrgentEvent(
  q: Pick<Db, 'execute'>,
  protectedPersonId: string,
  from?: string[],
): Promise<boolean> {
  const source = from
    ? sql`AND EXISTS (SELECT 1 FROM unnest(source_device_ids) d WHERE d = ANY(${sql.param(from)}::text[]))`
    : sql``;
  const r = (await q.execute(sql`
    SELECT 1 FROM event.event
    WHERE protected_person_id = ${protectedPersonId} AND state <> 'CLOSED' AND priority <= 2 AND NOT is_test ${source}
    LIMIT 1`)) as unknown as { rows: unknown[] };
  return r.rows.length > 0;
}

/** Aileye bildirim (tüm üyeler), çağıranın transaction'ında outbox'a. */
export async function notifyFamily(
  outbox: Pick<OutboxBus, 'publish'>,
  tx: Tx,
  req: Omit<NotifyRequest, 'audience'>,
  now: Date,
): Promise<void> {
  const payload: NotifyRequest = { ...req, audience: 'FAMILY' };
  await outbox.publish(
    TOPICS.notifyRequested,
    {
      eventId: uuidv7(),
      type: TOPICS.notifyRequested,
      version: 1,
      occurredAt: now.toISOString(),
      countryCode: process.env.COUNTRY_CODE ?? 'TR',
      subjectUserId: req.protectedPersonId,
      payload,
    },
    tx,
  );
}
