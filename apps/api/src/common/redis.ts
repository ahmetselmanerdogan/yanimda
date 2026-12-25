import { type Command, Redis } from 'ioredis';

/** Tek Redis komutunun en uzun bekleyişi. Aşılınca çağıran yedeğine düşer (veritabanı tekilliği, yerel yayın). */
export const REDIS_COMMAND_TIMEOUT_MS = 1000;
/** Zaman aşımından sonra Redis'in hiç sorulmadığı süre. */
export const REDIS_PAUSE_MS = 5000;
const TIMED_OUT = 'Command timed out'; // ioredis'in kendi iletisi; problem.filter geçici hata sayar (503)

/** Söz `ms` içinde bitmezse reddeder; geç gelen ret işlenmemiş kalmaz. */
export function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  p.catch(() => undefined);
  let timer: NodeJS.Timeout;
  return Promise.race([
    p,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Redis zaman aşımı')), ms);
      timer.unref();
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * Uygulamanın Redis istemcisi (BullMQ hariç). Kopuk bağlantıda komut hemen hata verir; "bağlı ama sessiz" Redis'te
 * (süreç donmuş, ağ paketi yutuyor) süresiz beklerdi ve SOS hiç yazılmazdı. Üç sınır:
 *  - komut en çok REDIS_COMMAND_TIMEOUT_MS bekler;
 *  - cevap gelmeyen soket kapatılıp yeniden bağlanılır (yarı açık bağlantı dakikalarca "hazır" görünmesin);
 *  - bir zaman aşımından sonra REDIS_PAUSE_MS boyunca komutlar beklemeden hata alır: bir partinin her sinyali ve her
 *    yayın ayrı ayrı 1 sn beklemesin. Süre dolunca Redis kendiliğinden yeniden denenir.
 */
export class BoundedRedis extends Redis {
  private paused = false;

  constructor(url: string) {
    super(url, {
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false, // Redis yoksa komut hemen hata verir → veritabanı tekilliğine düşülür
      commandTimeout: REDIS_COMMAND_TIMEOUT_MS,
      socketTimeout: REDIS_COMMAND_TIMEOUT_MS,
    });
  }

  override sendCommand(command: Command, stream?: Parameters<Redis['sendCommand']>[1]): unknown {
    // El sıkışma komutları (durum henüz 'ready' değil) geçer: yoksa yeniden bağlanılamazdı. `paused` yalnız zamanlayıcıyla
    // değişir; bir MULTI'nin komutları aynı anda gönderildiği için ya hepsi gider ya hiçbiri.
    if (this.paused && this.status === 'ready') {
      command.reject(new Error(TIMED_OUT));
      return command.promise;
    }
    command.promise.catch((e: unknown) => {
      if ((e as Error | undefined)?.message === TIMED_OUT) this.pause();
    });
    return super.sendCommand(command, stream);
  }

  private pause() {
    if (this.paused) return;
    this.paused = true;
    setTimeout(() => (this.paused = false), REDIS_PAUSE_MS).unref();
  }
}
