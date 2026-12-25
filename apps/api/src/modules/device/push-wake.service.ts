import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
  Optional,
} from '@nestjs/common';
import { and, eq, isNotNull, isNull, lt, or, sql } from 'drizzle-orm';
import type { Redis } from 'ioredis';

import { safeError } from '../../common/safe-error';
import { DB, type Db } from '../../db/client';
import { device } from '../../db/schema';
import { DEFAULT_PHONE_WAKE, phoneWakeOf, RULES, type RulesProvider } from '../event/rules.loader';
import { FCM } from '../notify/fcm-client';
import { REDIS } from '../signal/idempotency.store';
import { RESTORE_WINDOW_MS } from './device-lifecycle';
import { PUSH, type PushPort } from './push.port';

/**
 * Tarama aralığı (PUSH_WAKE_MS, 0 = kapalı); 2 dakikadan uzun ayar 2 dakika sayılır. T-103 (E5): kapsama 15 dk sessiz
 * telefonu çevrimdışı sayar; 7 dk sessizlik + 2 dk tarama = uyandırma en geç 9. dakikada denenir ve yanıta 6 dk kalır.
 */
export const DEFAULT_WAKE_MS = 2 * 60_000;
/**
 * Süreler kural paketindedir (`coverage.phoneWake`). iosStaleMin (7): bu süre içinde sinyal göndermiş iPhone uyandırılmaz.
 * androidStaleMin (15): ön plan servisi kendi başına çalışır, sessizlik üreticinin servisi durdurduğunu gösterir
 * (cihaz-10); önden değil, sessizlik kesinleşince yüksek öncelikli veri mesajı gider. retryMin (15): yanıt vermeyen
 * telefon bu süre dolmadan yeniden denenmez. minGapMin (7): yanıt veren telefonda da iki uyandırma arası en az süre.
 * Apple arka plan push'unu (saatte birkaç taneden fazlasını) ve Google yüksek öncelikli mesajı kısabilir; varsayılanlar
 * gerçek cihazda ölçülmedi — kısılma görülürse iosStaleMin / minGapMin paketten büyütülür.
 */
const MIN_MS = 60_000;

/**
 * T-073/T-053: iOS uygulaması arka planda sürekli çalışamaz; Android'de üretici pil kısıtı servisi durdurabilir. Sunucu
 * sessiz telefonlara uyandırma push'u gönderir; uygulama canlılık sinyali ve hareketsizlik denetimini yapar. FCM
 * yapılandırılmamışsa Android sessizce atlanır. Birden çok API örneğinde tek örnek gönderir (Redis kilidi). Olay
 * motoru cihaz bilmez; bu cihaz modülündedir.
 */
@Injectable()
export class PushWakeService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly log = new Logger('PushWake');
  private timer?: NodeJS.Timeout;
  /** Redis yokken (tek süreç) son uyandırma anları. */
  private readonly local = new Map<string, number>();

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(PUSH) private readonly push: PushPort,
    @Optional() @Inject(REDIS) private readonly redis?: Pick<Redis, 'set' | 'get'>,
    @Optional() @Inject(FCM) private readonly fcm?: unknown,
    @Optional() @Inject(RULES) private readonly rules?: RulesProvider,
  ) {}

  private get times() {
    return this.rules ? phoneWakeOf(this.rules.current()) : DEFAULT_PHONE_WAKE;
  }

  private get everyMs() {
    return Math.min(Number(process.env.PUSH_WAKE_MS ?? DEFAULT_WAKE_MS), DEFAULT_WAKE_MS);
  }

  onApplicationBootstrap() {
    const every = this.everyMs;
    if (!(every > 0)) return;
    const tick = () =>
      void this.tick(every)
        .catch((e) => this.log.warn(`Uyandırma turu: ${safeError(e)}`))
        .finally(() => (this.timer = setTimeout(tick, every)));
    this.timer = setTimeout(tick, every);
  }

  onModuleDestroy() {
    clearTimeout(this.timer);
  }

  private async tick(every: number) {
    if (this.redis) {
      try {
        if ((await this.redis.set('push:wake:lock', '1', 'PX', Math.max(1000, every - 1000), 'NX')) !== 'OK') return;
      } catch {
        // Redis yoksa yine gönder: çift uyandırma zararsız, hiç uyandırmamak değil
      }
    }
    await this.clearRetiredTokens(new Date());
    await this.wakeStale(new Date());
  }

  /** T-103: devralınan cihazın push token'ı yalnız geri alma süresince (24 sa) saklanır; dolunca silinir. */
  async clearRetiredTokens(now = new Date()): Promise<number> {
    const rows = await this.db
      .update(device)
      .set({ pushToken: null, pushUpdatedAt: now })
      .where(and(isNotNull(device.pushToken), lt(device.revokedAt, new Date(now.getTime() - RESTORE_WINDOW_MS))))
      .returning({ id: device.id });
    return rows.length;
  }

  /** Sessiz telefonları uyandırır; gönderilen sayısı. */
  async wakeStale(now = new Date()): Promise<number> {
    const t = this.times;
    const stale = (kind: string, provider: string, ms: number) =>
      and(
        eq(device.kind, kind),
        eq(device.pushProvider, provider),
        or(isNull(device.lastSeenAt), lt(device.lastSeenAt, new Date(now.getTime() - ms))),
      );
    const rows = await this.db
      .select({ id: sql<string>`${device.id}::text`, kind: device.kind, lastSeenAt: device.lastSeenAt })
      .from(device)
      .where(
        and(
          isNull(device.revokedAt),
          isNotNull(device.pushToken),
          or(
            stale('IOS_PHONE', 'APNS', t.iosStaleMin * MIN_MS),
            this.fcm ? stale('ANDROID_PHONE', 'FCM', t.androidStaleMin * MIN_MS) : undefined,
          ),
        ),
      );
    let sent = 0;
    for (const r of rows) {
      if (!(await this.due(r.id, r.lastSeenAt, now))) continue;
      await this.push.send({
        deviceId: r.id,
        priority: r.kind === 'ANDROID_PHONE' ? 'high' : 'normal',
        data: { type: 'WAKE' },
        ttlSec: t.retryMin * 60,
      });
      sent++;
    }
    if (sent) this.log.log(`Uyandırma: ${sent} telefon`);
    return sent;
  }

  /** Son uyandırmadan bu yana yeterince beklendi mi (yanıt geldiyse minGapMin, gelmediyse retryMin); öyleyse kaydeder. */
  private async due(id: string, lastSeenAt: Date | null, now: Date): Promise<boolean> {
    const key = `push:wake:${id}`;
    let last = this.local.get(id) ?? 0;
    try {
      last = Math.max(last, Number((await this.redis?.get(key)) ?? 0));
    } catch {
      // yerel kayıt geçerli
    }
    const { retryMin, minGapMin } = this.times;
    const answered = !!lastSeenAt && lastSeenAt.getTime() > last;
    if (now.getTime() - last < (answered ? minGapMin : retryMin) * MIN_MS) return false;
    this.local.set(id, now.getTime());
    await this.redis
      ?.set(key, String(now.getTime()), 'PX', Math.max(retryMin, minGapMin) * MIN_MS)
      .catch(() => undefined);
    return true;
  }
}
