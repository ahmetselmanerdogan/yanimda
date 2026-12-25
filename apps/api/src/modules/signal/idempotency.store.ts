import { Logger } from '@nestjs/common';
import type { Redis } from 'ioredis';

import { safeError } from '../../common/safe-error';

export const REDIS = Symbol('REDIS');

/**
 * D-01 idempotency: Redis `SET idem:d:<cihaz>:<key> NX EX`. Anahtar cihaza göredir (H13): iki cihaz aynı anahtarı üretse
 * de biri diğerinin SOS'unu "tekrar" saydırmaz.
 *
 * Yayın geçişi: önceki sürüm (ve güncelleme sırasında yanında çalışan eski kopya) `idem:<key>` yazar. Orada kayıt varsa
 * kime ait olduğu bilinmez; `pending` dönülür ve kararı veritabanı verir (aynı cihazın sinyali → tekrar, başkasınınki →
 * yazılır). Eski anahtarlar 24 saatte düşer; bu okuma bir sonraki sürümde kaldırılabilir.
 *
 * Kayıp sıfır için iki aşamalı: önce kısa ömürlü "pending" (60 sn) alınır, veritabanı commit'inden sonra
 * 24 saatlik "done" yazılır; yazım başarısızsa anahtar silinir. `pending` dönerse (aynı sinyal
 * yazılıyor veya süreç commit öncesi öldü) ve Redis erişilemezse (`unavailable`) sinyal yine yazılır; tekrarı
 * veritabanının tekil indeksi (idempotency_key, time) yakalar.
 */
export type ClaimResult = 'claimed' | 'duplicate' | 'pending' | 'unavailable';

export const IDEM_TTL_SEC = 24 * 3600;
export const PENDING_TTL_SEC = 60;

export class IdempotencyStore {
  private readonly log = new Logger('Idempotency');

  constructor(private readonly redis: Pick<Redis, 'set' | 'get' | 'del'>) {}

  private k(deviceId: string, key: string) {
    return `idem:d:${deviceId}:${key}`;
  }

  async claim(deviceId: string, key: string): Promise<ClaimResult> {
    const k = this.k(deviceId, key);
    try {
      if ((await this.redis.set(k, 'pending', 'EX', PENDING_TTL_SEC, 'NX')) === 'OK')
        return (await this.redis.get(`idem:${key}`)) === null ? 'claimed' : 'pending';
      return (await this.redis.get(k)) === 'pending' ? 'pending' : 'duplicate';
    } catch (e) {
      this.log.warn(`Redis erişilemiyor, veritabanı tekilliğine düşülüyor: ${safeError(e)}`);
      return 'unavailable';
    }
  }

  async complete(deviceId: string, key: string): Promise<void> {
    await this.redis.set(this.k(deviceId, key), 'done', 'EX', IDEM_TTL_SEC).catch(() => undefined);
  }

  async release(deviceId: string, key: string): Promise<void> {
    await this.redis.del(this.k(deviceId, key)).catch(() => undefined);
  }
}
