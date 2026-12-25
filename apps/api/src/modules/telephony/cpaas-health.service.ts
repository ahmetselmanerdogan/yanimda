import { Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit, Optional } from '@nestjs/common';

import { cpaasUp } from '../../common/alarm-metrics';
import { OutboxBus } from '../../common/outbox';
import { safeError } from '../../common/safe-error';
import { raiseSupervisorAlert } from '../../common/supervisor-alert';
import { DB, type Db } from '../../db/client';
import { twilioConfigFromEnv } from './twilio';

/** `status()` veren token. Metin olarak da enjekte edilir (`GET /v1/ops/status` isteğe bağlı okur). */
export const CPAAS_HEALTH = 'CPAAS_HEALTH';
export const CPAAS_HEALTH_OPTIONS = Symbol('CPAAS_HEALTH_OPTIONS');
export type CpaasStatus = 'up' | 'down' | 'unknown';
export interface CpaasHealth {
  status(): CpaasStatus;
}
/** Sağlayıcı çalışıyorsa çözülür, çalışmıyorsa hata fırlatır. */
export type CpaasProbe = () => Promise<void>;
export interface CpaasHealthOptions {
  /** null: yoklanacak sağlayıcı yok (kapalı) → `unknown`. */
  probe: CpaasProbe | null;
  /** Yoklama aralığı (ms); 0 = zamanlayıcı yok (testler check() çağırır). */
  everyMs: number;
}

const PROBE_TIMEOUT_MS = 10_000;
/** Bu kadar art arda başarısızlıkta "çalışmıyor" (tek ağ hıçkırığı uyarı üretmesin). */
const DOWN_AFTER = 2;
/** Kesinti sürerken uyarının yinelenme aralığı. */
const REMIND_MS = 3600_000;
/** Birden çok API sunucusu aynı kesintiyi ayrı ayrı görür: uyarı bu pencerede tekildir. */
const DEDUPE_MS = 10 * 60_000;

/**
 * Hesap yoklaması. Twilio: hesap kaydını okur (arama ya da SMS yapmaz); erişim, kimlik bilgisi ve hesabın askıda
 * olması tek istekte görülür. Sahte sağlayıcı her zaman çalışır.
 */
export function probeFromEnv(env: NodeJS.ProcessEnv = process.env, http: typeof fetch = fetch): CpaasProbe | null {
  const kind = env.CPAAS_PROVIDER || (env.NODE_ENV === 'production' ? 'off' : 'fake');
  if (kind === 'fake') return async () => undefined;
  if (kind !== 'twilio') return null;
  const cfg = twilioConfigFromEnv(env);
  if (!cfg) return null;
  const url = `${cfg.apiBase ?? 'https://api.twilio.com'}/2010-04-01/Accounts/${cfg.accountSid}.json`;
  const authorization = `Basic ${Buffer.from(`${cfg.accountSid}:${cfg.authToken}`).toString('base64')}`;
  return async () => {
    const r = await http(url, { headers: { authorization }, signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const { status } = (await r.json()) as { status?: string };
    if (status !== 'active') throw new Error('hesap etkin değil');
  };
}

/**
 * T-102 (sistem-10) telefon sağlayıcısının sağlığı. 60 sn'de bir yoklar; art arda iki başarısızlıkta amire
 * O-CPAAS-DOWN (kesinti sürdükçe saatte bir) ve `yanimda_cpaas_up` 0. Alarm yolu buna bağlı değildir: yoklama yalnız
 * bilgi verir, arama denemeleri sürer.
 */
@Injectable()
export class CpaasHealthService implements CpaasHealth, OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('CpaasHealth');
  private readonly opts: CpaasHealthOptions;
  private state: CpaasStatus = 'unknown';
  private failures = 0;
  private alertedAt?: number;
  private timer?: NodeJS.Timeout;

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(OutboxBus) private readonly outbox: OutboxBus,
    @Optional() @Inject(CPAAS_HEALTH_OPTIONS) opts?: CpaasHealthOptions,
  ) {
    this.opts = opts ?? { probe: probeFromEnv(), everyMs: Number(process.env.CPAAS_HEALTH_MS ?? 60_000) };
  }

  status(): CpaasStatus {
    return this.state;
  }

  onModuleInit() {
    if (!this.opts.probe || !(this.opts.everyMs > 0)) return;
    const tick = () => void this.check().catch((e) => this.log.error(`Yoklama: ${safeError(e)}`));
    this.timer = setInterval(tick, this.opts.everyMs);
    this.timer.unref();
    tick(); // açılışta beklemeden
  }
  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  async check(now = new Date()): Promise<CpaasStatus> {
    if (!this.opts.probe) return this.state;
    try {
      await this.opts.probe();
      if (this.state === 'down') this.log.log('Telefon sağlayıcısı yeniden çalışıyor');
      this.failures = 0;
      this.alertedAt = undefined;
      this.set('up');
    } catch (e) {
      this.failures++;
      this.log.warn(`Telefon sağlayıcısı yoklaması başarısız (${this.failures}): ${safeError(e)}`);
      if (this.failures >= DOWN_AFTER) {
        this.set('down');
        await this.alert(now);
      }
    }
    return this.state;
  }

  private set(s: CpaasStatus) {
    this.state = s;
    cpaasUp.set(s === 'up' ? 1 : s === 'down' ? 0 : -1);
  }

  private async alert(now: Date) {
    if (this.alertedAt !== undefined && now.getTime() - this.alertedAt < REMIND_MS) return;
    try {
      const first = await this.db.transaction((tx) =>
        raiseSupervisorAlert(tx, this.outbox, {
          code: 'O-CPAAS-DOWN',
          eventId: 'partner:cpaas', // olaysız sistem uyarısı (ortak sağlığı uyarılarıyla aynı biçim)
          eventType: 'PARTNER',
          at: now.toISOString(),
          dedupeKey: `cpaas-down:${Math.floor(now.getTime() / DEDUPE_MS)}`,
        }),
      );
      this.alertedAt = now.getTime(); // yazılamadıysa sonraki turda yeniden
      if (first) this.outbox.notifyCommitted();
    } catch (e) {
      this.log.error(`Telefon kesintisi uyarısı yazılamadı: ${safeError(e)}`);
    }
  }
}
