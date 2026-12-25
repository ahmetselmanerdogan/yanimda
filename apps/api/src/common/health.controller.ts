import { Controller, Get, Header, Inject, Optional, ServiceUnavailableException } from '@nestjs/common';
import type { Redis } from 'ioredis';
import type { Pool } from 'pg';

import { PG_POOL } from '../db/client';
import { REDIS } from '../modules/signal/idempotency.store';

export const HEALTH_ENV = Symbol('HEALTH_ENV');
/** Canlıya çıkmak için gerekenler; kod, değer değil. */
export type LiveRequirement = 'cpaas' | 'inboundNumber' | 'webpush' | 'legalTexts' | 'supportPhone';

/** T-102 (icerik-19): canlıda eksik kalan yapılandırma. Yer tutucu değer eksik sayılır. */
export function liveMissing(env: NodeJS.ProcessEnv = process.env): LiveRequirement[] {
  const phone = (v: string | undefined) => !!v && /\d{3}/.test(v) && !/0{6}/.test(v.replace(/\D/g, ''));
  const ready: Record<LiveRequirement, boolean> = {
    cpaas: !['', 'off', 'fake'].includes(env.CPAAS_PROVIDER ?? ''),
    inboundNumber: phone(env.CPAAS_INBOUND_NUMBER),
    webpush: !!env.VAPID_PUBLIC_KEY && !!env.VAPID_PRIVATE_KEY,
    legalTexts: !!env.KVKK_NOTICE_VERSION && !env.KVKK_NOTICE_VERSION.startsWith('taslak'),
    supportPhone: phone(env.SUPPORT_PHONE),
  };
  return (Object.keys(ready) as LiveRequirement[]).filter((k) => !ready[k]);
}

/**
 * T-083 izleme: kimliksiz canlılık ve hazırlık. Yanıtta sürüm, adres veya hata ayrıntısı yok.
 * - GET /v1/health: süreç HTTP'ye yanıt veriyor (bağımlılıklara bakmaz; yeniden başlatma kararı).
 * - GET /v1/ready: veritabanı yoksa 503 (trafik bu örneğe gelmesin). Redis yoksa 200 "degraded": sinyal alımı
 *   veritabanı tekilliğine düşer (D-01); Redis kesintisinde tüm örnekler hazırlıktan çıkıp hizmet tümden durmasın.
 *   LIVE_MODE=on iken canlı için eksik yapılandırma `missing` listesinde ve durum "degraded". Yanıt yine 200: eksik bir
 *   destek numarası yüzünden alarm yolu kapanmaz.
 */
@Controller()
export class HealthController {
  constructor(
    @Inject(PG_POOL) private readonly pool: Pick<Pool, 'query'>,
    @Inject(REDIS) private readonly redis: Pick<Redis, 'ping'>,
    @Optional() @Inject(HEALTH_ENV) private readonly env: NodeJS.ProcessEnv = process.env,
  ) {}

  @Get('health')
  @Header('Cache-Control', 'no-store')
  health() {
    return { status: 'ok' };
  }

  @Get('ready')
  @Header('Cache-Control', 'no-store')
  async ready() {
    const db = await this.pool.query('SELECT 1').then(
      () => true,
      () => false,
    );
    if (!db) throw new ServiceUnavailableException();
    const redis = await this.redis.ping().then(
      () => true,
      () => false,
    );
    const missing = this.env.LIVE_MODE === 'on' ? liveMissing(this.env) : undefined;
    return {
      status: redis && !missing?.length ? 'ok' : 'degraded',
      db: 'ok',
      redis: redis ? 'ok' : 'down',
      ...(missing ? { missing } : {}),
    };
  }
}
