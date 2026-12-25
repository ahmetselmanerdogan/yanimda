import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Redis } from 'ioredis';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, inject, it, vi } from 'vitest';

import { configureHttpSecurity } from '../src/common/http-security';
import type { OutboxWorker } from '../src/common/outbox.worker';
import { ProblemFilter } from '../src/common/problem.filter';
import { RateLimiter } from '../src/common/rate-limit';
import { BoundedRedis, REDIS_PAUSE_MS } from '../src/common/redis';
import { BullTimers } from '../src/common/timers/bull-timers';
import { CompanionService } from '../src/modules/device/companion.service';
import { DeviceService } from '../src/modules/device/device.service';
import { EnrollmentService } from '../src/modules/device/enrollment.service';
import type { EventService } from '../src/modules/event/event.service';
import { ProtectionService } from '../src/modules/event/protection.service';
import { loadRulePack, staticRules } from '../src/modules/event/rules.loader';
import { FamilyGateway } from '../src/modules/family/family.gateway';
import { QueueGateway } from '../src/modules/queue/queue.gateway';
import { IdempotencyStore, REDIS } from '../src/modules/signal/idempotency.store';
import { SignalController } from '../src/modules/signal/signal.controller';
import { SignalService } from '../src/modules/signal/signal.service';
import { createHarness, type Harness, sig } from './support/harness';
import { type SilentRedis, silentRedis } from './support/silent-redis';

/**
 * T-113 denetim 1: Redis bağlı görünüyor ama cevap vermiyor (donmuş süreç, paketi yutan ağ). Kopuk Redis'te komut hemen
 * hata verir; sessiz Redis'te süresiz beklerdi: SOS veritabanına hiç yazılmaz, outbox şeritleri yayında kilitlenirdi.
 */
const ready = (r: Redis) => new Promise<void>((ok) => (r.status === 'ready' ? ok() : r.once('ready', () => ok())));
const took = async (fn: () => Promise<unknown>) => {
  const t0 = Date.now();
  await fn();
  return Date.now() - t0;
};

const fakes: SilentRedis[] = [];
const clients: Redis[] = [];
const fake = async (o?: { handshakeOnly?: boolean }) => {
  const f = await silentRedis(o);
  fakes.push(f);
  return f;
};
const client = async (f: SilentRedis) => {
  const r = new BoundedRedis(f.url);
  r.on('error', () => undefined);
  clients.push(r);
  await ready(r);
  return r;
};
afterEach(async () => {
  for (const c of clients.splice(0)) c.disconnect();
  for (const f of fakes.splice(0)) await f.close();
});

describe.each([
  ['tümden susan', false],
  ['her bağlantıda el sıkışıp susan', true],
])('BoundedRedis, %s Redis', (_ad, handshakeOnly) => {
  let redis: BoundedRedis;
  let f: SilentRedis;
  beforeEach(async () => {
    f = await fake({ handshakeOnly });
    redis = await client(f);
    if (!handshakeOnly) f.mute();
  });

  it('komut 1 sn içinde hata verir; ardından gelenler beklemez', async () => {
    const first = await took(() => expect(redis.set('a', '1')).rejects.toThrow('Command timed out'));
    expect(first).toBeGreaterThan(900);
    expect(first).toBeLessThan(1500);
    expect(
      await took(async () => {
        for (let i = 0; i < 20; i++) await redis.get(`k${i}`).catch(() => undefined);
        await redis
          .multi()
          .incr('x')
          .ttl('x')
          .exec()
          .catch(() => undefined);
      }),
    ).toBeLessThan(300);
  });

  it('20 alarmlık partinin bütün tekillik işlemleri toplam 2 sn’yi aşmaz; hız sınırı açık kalır', async () => {
    const idem = new IdempotencyStore(redis);
    expect(
      await took(async () => {
        for (let i = 0; i < 20; i++) {
          expect(await idem.claim('dev', `k${i}`)).toBe('unavailable');
          await idem.complete('dev', `k${i}`);
        }
        expect((await new RateLimiter(redis).hit('signals', 'd', 600, 60)).allowed).toBe(true);
      }),
    ).toBeLessThan(2000);
  });
});

describe.skipIf(!inject('redisTestUrl'))('BoundedRedis, gerçek Redis', () => {
  it('donan Redis çözülünce kendiliğinden yeniden kullanılır', async () => {
    const real = new Redis(inject('redisTestUrl')!);
    const redis = new BoundedRedis(inject('redisTestUrl')!);
    clients.push(real, redis);
    redis.on('error', () => undefined);
    await ready(redis);
    const key = `t113:${Date.now()}`;
    await redis.set(key, '1', 'EX', 60);
    await real.call('CLIENT', 'PAUSE', '1800', 'ALL');
    await expect(redis.get(key)).rejects.toThrow('Command timed out');
    await vi.waitFor(async () => expect(await redis.get(key)).toBe('1'), {
      timeout: REDIS_PAUSE_MS + 5000,
      interval: 200,
    });
    // MULTI de aynı bağlantıda sırası bozulmadan çalışır.
    expect(await redis.multi().set(key, '5').incr(key).ttl(key).exec()).toEqual([
      [null, 'OK'],
      [null, 6],
      [null, -1],
    ]);
    await redis.del(key);
  }, 25_000);
});

describe('HTTP → sinyal → outbox → olay, sessiz Redis', () => {
  let h: Harness;
  let events: EventService;
  let worker: OutboxWorker;
  let base: string;
  let stop: (() => Promise<void>)[] = [];
  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => {
    await h.close();
  });
  afterEach(async () => {
    for (const s of stop.reverse()) await s();
    stop = [];
  });

  async function start(handshakeOnly: boolean) {
    await h.reset();
    const f = await fake({ handshakeOnly });
    const redis = await client(f);
    const timers = new BullTimers({ url: f.url, prefix: 'sessiz' });
    stop.push(() => timers.close());
    const rules = staticRules(loadRulePack());
    const enrollment = new EnrollmentService(
      h.db,
      redis,
      new ProtectionService(h.db, h.outbox),
      rules,
      'sessiz-redis-test-sirri-en-az-32-karakter',
      h.outbox,
    );
    const signals = new SignalService(h.db, new IdempotencyStore(redis), h.outbox, new DeviceService(h.db));
    events = h.events(timers);
    await timers.start();
    const ws = createServer();
    await new Promise<void>((r) => ws.listen(0, '127.0.0.1', r));
    const gateways = [
      new QueueGateway(events, {} as never, redis, undefined, undefined, { SUPERVISOR_PUSH_MS: '0' }),
      new FamilyGateway({ view: async () => null } as never, {} as never, redis),
    ];
    for (const g of gateways) g.attach(ws);
    stop.push(async () => {
      for (const g of gateways) await g.close();
      await new Promise((r) => ws.close(r));
    });
    @Module({
      controllers: [SignalController],
      providers: [
        { provide: SignalService, useValue: signals },
        { provide: EnrollmentService, useValue: enrollment },
        { provide: CompanionService, useValue: new CompanionService(h.db, redis, h.outbox, enrollment, rules) },
        { provide: REDIS, useValue: redis },
      ],
    })
    class SilentModule {}
    const app = await NestFactory.create(SilentModule, { logger: false });
    configureHttpSecurity(app, {});
    app.setGlobalPrefix('v1');
    app.useGlobalFilters(new ProblemFilter());
    await app.listen(0, '127.0.0.1');
    stop.push(() => app.close());
    base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}/v1/signals`;
    worker = h.worker({ pollMs: 100 });
    worker.start();
    stop.push(async () => {
      worker.stop();
      await worker.drain();
    });
    if (!handshakeOnly) f.mute();
  }
  const post = (body: unknown) =>
    fetch(base, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
  const state = async (person: string) => (await events.all()).find((e) => e.protectedPersonId === person)?.state;

  it.each([
    ['tümden susan', false],
    ['her bağlantıda el sıkışıp susan', true],
  ])('%s Redis: SOS yazılır, olay kuyruğa düşer; sonraki SOS ve düşme de gecikmez', async (_ad, handshakeOnly) => {
    await start(handshakeOnly);
    const sos = sig('SOS', { protectedPersonId: 'pp-1' });
    expect(await took(async () => expect((await post([sos])).status).toBe(202))).toBeLessThan(2500);
    await vi.waitFor(async () => expect(await state('pp-1')).toBe('OPERATOR_QUEUE'), { timeout: 4000, interval: 50 });

    // Partide 10 kişi: her sinyal ve her yayın ayrı ayrı beklemez.
    const batch = Array.from({ length: 10 }, (_, i) => sig(i % 2 ? 'FALL' : 'SOS', { protectedPersonId: `pp-b${i}` }));
    expect(await took(async () => expect((await post(batch)).status).toBe(202))).toBeLessThan(2500);
    await vi.waitFor(
      async () => {
        const all = await events.all();
        expect(all).toHaveLength(11);
        expect(all.filter((e) => e.state === 'OPERATOR_QUEUE')).toHaveLength(6);
        expect(all.filter((e) => e.state === 'DEVICE_PROMPT')).toHaveLength(5);
      },
      { timeout: 8000, interval: 50 },
    );
    // Aynı SOS yeniden gönderilir: Redis yokken tekrarı veritabanı yakalar.
    expect(await (await post([sos])).json()).toMatchObject({ accepted: 0, duplicates: 1 });
  });
});

describe('canlı yayın çekirdek teslimi bekletmez', () => {
  it.each(['queue', 'family'] as const)('%s: yayın sözü hiç bitmese de abonelik 1 sn içinde döner', async (kind) => {
    const h = await createHarness();
    try {
      const redis = {
        status: 'ready',
        publish: vi.fn(() => new Promise<number>(() => undefined)),
      } as unknown as Redis;
      const ws = createServer();
      const g =
        kind === 'queue'
          ? new QueueGateway(h.events(), {} as never, redis, undefined, undefined, { SUPERVISOR_PUSH_MS: '0' })
          : new FamilyGateway({ view: async () => null } as never, {} as never, redis);
      g.attach(ws);
      expect(await took(() => h.bus.deliver('event.created', { payload: { id: 'e1' } } as never))).toBeLessThan(1000);
      expect(redis.publish).toHaveBeenCalledOnce();
      await g.close();
    } finally {
      await h.close();
    }
  });
});

describe('BullTimers, sessiz Redis', () => {
  it('ilk kurulum sınırlı bekler, sonrakiler ve iptaller beklemez; yerel yedek yine tetikler', async () => {
    const f = await fake();
    const t = new BullTimers({ url: f.url, prefix: 'sus', addTimeoutMs: 500 });
    const got: string[] = [];
    t.on('prompt-expire', async (j) => void got.push(j.eventId));
    await t.start();
    await vi.waitFor(() => expect(f.commands).toContain('info'));
    f.mute();
    expect(await took(() => t.schedule('ev-0', 'prompt-expire', 700))).toBeLessThan(1200);
    expect(
      await took(async () => {
        for (let i = 1; i <= 5; i++) await t.schedule(`ev-${i}`, 'prompt-expire', 100);
        for (let i = 6; i <= 10; i++) await t.cancel(`ev-${i}`, 'prompt-expire');
      }),
    ).toBeLessThan(200);
    await vi.waitFor(() => expect(got.sort()).toEqual(['ev-0', 'ev-1', 'ev-2', 'ev-3', 'ev-4', 'ev-5']), {
      timeout: 3000,
    });
    await t.close();
  }, 30_000);
});
