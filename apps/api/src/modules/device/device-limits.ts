import { ConflictException } from '@nestjs/common';
import { type DeviceCategory, type DeviceTier, type NotifyRequest, TOPICS } from '@yanimda/contracts';
import { t } from '@yanimda/messages';
import { eq } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';

import type { OutboxBus } from '../../common/outbox';
import type { Db, Tx } from '../../db/client';
import { deviceModel, protectedPerson } from '../../db/schema';
import { DEFAULT_TIER, isWearable } from '../event/coverage';
import { activeDevices, countDevices } from '../event/coverage.service';
import { DEFAULT_TIMEZONE } from '../event/night';
import { localParts } from '../report/daily-summary';

/**
 * T-085 (S1.7) kişi başına cihaz sınırları: en çok 6 etkin cihaz, en çok 3 alarm sınıfı (A) giyilebilir, tam 1 yaşlı
 * telefonu (sesli arama yolu tek ve net kalsın; kayıtta "en çok 1" denetlenir). Kaldırılmış (revoked) ve emekli
 * (retired) cihazlar sayılmaz. Fiyat paketine bağlanması kararı açık (S10.2).
 */
export const DEVICE_LIMITS = { total: 6, alarmWearables: 3, phones: 1 } as const;

export interface DeviceClass {
  modelId: string | null;
  category: DeviceCategory;
  tier: DeviceTier;
}

/** Cihaz türünün kataloğdaki kategori ve sınıfı; katalog satırı yoksa türden türetilir. */
export async function classOf(tx: Pick<Db, 'select'>, kind: string): Promise<DeviceClass> {
  const [m] = await tx
    .select({ id: deviceModel.id, category: deviceModel.category, tier: deviceModel.tier })
    .from(deviceModel)
    .where(eq(deviceModel.id, kind));
  if (m) return { modelId: m.id, category: m.category as DeviceCategory, tier: m.tier as DeviceTier };
  const category: DeviceCategory = kind.endsWith('PHONE') ? 'PHONE' : 'WATCH';
  return { modelId: null, category, tier: DEFAULT_TIER[category] };
}

/** Sınır aşımı: problem gövdesinde katalog kodu F-DEVICE-LIMIT (409). */
export class DeviceLimitError extends ConflictException {
  constructor(readonly protectedPersonId: string) {
    super({ message: t('F-DEVICE-LIMIT', 'tr'), code: 'F-DEVICE-LIMIT' });
  }
}

/**
 * Kişi satırını kilitler (S-C-082): aynı anda gelen iki kayıt birbirini görmeden sınırı aşamaz. NO KEY UPDATE: kişiye
 * başvuran satır eklemeleri (sinyal, olay) beklemez. Cihaz satırlarından ÖNCE alınır (kilit sırası: kişi → cihaz →
 * kapsama).
 */
export async function lockPerson(tx: Pick<Tx, 'select'>, protectedPersonId: string): Promise<void> {
  await tx
    .select({ id: protectedPerson.id })
    .from(protectedPerson)
    .where(eq(protectedPerson.id, protectedPersonId))
    .for('no key update');
}

const exceeds = (c: ReturnType<typeof countDevices>, cls: DeviceClass) =>
  c.total + 1 > DEVICE_LIMITS.total ||
  (cls.category === 'PHONE' && c.phones + 1 > DEVICE_LIMITS.phones) ||
  (cls.tier === 'A' && isWearable(cls) && c.alarmWearables + 1 > DEVICE_LIMITS.alarmWearables);

/** Yeni cihaz eklenince sınır aşılıyor mu (transaction içinde çağrılır; `deviceId` yeniden kayıtta hariç tutulur). */
export async function assertDeviceLimits(
  tx: Pick<Tx, 'select'>,
  protectedPersonId: string,
  cls: DeviceClass,
  deviceId: string,
): Promise<void> {
  await lockPerson(tx, protectedPersonId);
  if (exceeds(countDevices(await activeDevices(tx, protectedPersonId, deviceId)), cls))
    throw new DeviceLimitError(protectedPersonId);
}

/**
 * T-103 (cihaz-13) aile eşleştirme koduyla gelen yeni cihaza yer açar: sınır doluysa aynı kategorideki etkin cihaz
 * emekli edilecek demektir (yaşlının yeni telefonu eskisinin yerine geçer; 4. saat en uzun süredir görülmeyeninin).
 * Sınır dolu değilse boş — ikinci saat birincisini düşürmez. Aynı kategoriden yer açılamıyorsa DeviceLimitError.
 */
export async function devicesToReplace(
  tx: Pick<Tx, 'select'>,
  protectedPersonId: string,
  cls: DeviceClass,
  deviceId: string,
): Promise<string[]> {
  await lockPerson(tx, protectedPersonId);
  let rows = await activeDevices(tx, protectedPersonId, deviceId);
  const out: string[] = [];
  const same = rows
    .filter((d) => d.category === cls.category)
    .sort((a, b) => (a.lastSeenAt?.getTime() ?? 0) - (b.lastSeenAt?.getTime() ?? 0));
  while (exceeds(countDevices(rows), cls)) {
    const oldest = same.shift();
    if (!oldest) throw new DeviceLimitError(protectedPersonId);
    out.push(oldest.id);
    rows = rows.filter((d) => d.id !== oldest.id);
  }
  return out;
}

/** Kişinin yerel günü (YYYY-MM-DD): "günde bir" bildirimlerin tekillik anahtarı (H59; UTC günü TR'de 03:00'te değişir). */
export async function personDay(db: Pick<Db, 'select'>, protectedPersonId: string, now: Date): Promise<string> {
  const [p] = await db
    .select({ timezone: protectedPerson.timezone })
    .from(protectedPerson)
    .where(eq(protectedPerson.id, protectedPersonId));
  return localParts(now, p?.timezone ?? DEFAULT_TIMEZONE).day;
}

/**
 * Aileye F-DEVICE-LIMIT (kişinin yerel günü başına bir kez; dağıtım T-053). Reddedilen kaydın transaction'ı dışında
 * yazılır.
 */
export async function notifyDeviceLimit(
  db: Pick<Db, 'select'>,
  outbox: Pick<OutboxBus, 'publish'>,
  protectedPersonId: string,
  now: Date,
) {
  const payload: NotifyRequest = {
    code: 'F-DEVICE-LIMIT',
    audience: 'FAMILY',
    protectedPersonId,
    dedupeKey: `device-limit:${protectedPersonId}:${await personDay(db, protectedPersonId, now)}`,
  };
  await outbox.publish(TOPICS.notifyRequested, {
    eventId: uuidv7(),
    type: TOPICS.notifyRequested,
    version: 1,
    occurredAt: now.toISOString(),
    countryCode: process.env.COUNTRY_CODE ?? 'TR',
    subjectUserId: protectedPersonId,
    payload,
  });
}
