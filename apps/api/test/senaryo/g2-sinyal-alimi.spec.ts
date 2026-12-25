import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { configureHttpSecurity } from '../../src/common/http-security';
import { configureServerTimeouts } from '../../src/common/http-server';
import { ProblemFilter } from '../../src/common/problem.filter';
import { alarmBatch, RateLimiter, rateLimitInterceptor } from '../../src/common/rate-limit';
import { CompanionService } from '../../src/modules/device/companion.service';
import { DeviceService } from '../../src/modules/device/device.service';
import { EnrollmentService } from '../../src/modules/device/enrollment.service';
import type { EventService } from '../../src/modules/event/event.service';
import { ProtectionService } from '../../src/modules/event/protection.service';
import { loadRulePack, staticRules } from '../../src/modules/event/rules.loader';
import { IdempotencyStore, REDIS } from '../../src/modules/signal/idempotency.store';
import { SignalController } from '../../src/modules/signal/signal.controller';
import { SignalService } from '../../src/modules/signal/signal.service';
import { createHarness, type Harness, sig } from '../support/harness';
import { cihazEkle, dk, KISI, kisiEkle, olaylar, sayaclariKapat, yeniSayac } from './g2-destek';

/** g2 — sinyal alımı: sıra, tekillik, bozuk parti, hız sınırı, veritabanı kesintisi (S-A-093 … 101). */
let h: Harness;
let events: EventService;
beforeAll(async () => {
  h = await createHarness();
});
beforeEach(async () => {
  await h.reset();
  await kisiEkle(h);
  events = h.events(yeniSayac());
});
afterAll(async () => {
  await sayaclariKapat();
  await h.close();
});

const CIHAZ = '0190c000-0000-7000-8000-00000000d093';
const s = (kind: string, extra: Record<string, unknown> = {}) =>
  sig(kind, { protectedPersonId: KISI, deviceId: 'saat', ...extra });
const isle = () => h.worker().drain();
const satir = async () => (await h.rows<{ n: number }>('SELECT count(*)::int AS n FROM signal.signal'))[0]!.n;
/** Redis erişilemez: yalnız veritabanı tekilliği. */
const redissiz = () => {
  const hata = () => Promise.reject(new Error('ECONNREFUSED'));
  return new SignalService(
    h.db,
    new IdempotencyStore({ set: hata, get: hata, del: hata } as never),
    h.outbox,
    new DeviceService(h.db),
  );
};

describe('Sıra', () => {
  it.each(
    [1 / 60, 10].flatMap((gecikme) => [
      { gecikme, yeni: 'ON_BODY', eski: 'OFF_BODY', eskiEk: {}, alan: 'on_wrist', deger: true },
      {
        gecikme,
        yeni: 'BATTERY',
        yeniEk: { value: 60 },
        eski: 'BATTERY',
        eskiEk: { value: 12 },
        alan: 'battery_pct',
        deger: 60,
      },
      { gecikme, yeni: 'CHARGE_END', eski: 'CHARGE_START', eskiEk: {}, alan: 'charging_since', deger: null },
    ]),
  )('S-A-093: $gecikme dk eski $eski, $yeni sonrasında gelir → $alan ezilmez, iki sinyal de yazılır', async (c) => {
    await cihazEkle(h, CIHAZ);
    const simdi = new Date();
    await h.signals.accept([
      s(c.yeni, { deviceId: CIHAZ, occurredAt: simdi.toISOString(), ...('yeniEk' in c ? c.yeniEk : {}) }),
    ]);
    await isle();
    await h.signals.accept([
      s(c.eski, { deviceId: CIHAZ, occurredAt: dk(simdi, -c.gecikme).toISOString(), ...c.eskiEk }),
    ]);
    await isle();
    const [d] = await h.rows<Record<string, unknown>>('SELECT * FROM device.device WHERE id = $1', [CIHAZ]);
    expect(d![c.alan]).toBe(c.deger);
    expect(await satir()).toBe(2);
    expect((await olaylar(events)).filter((e) => e.type === 'WATCH_OFF')).toEqual([]);
    const [g] = await new ProtectionService(h.db, h.outbox).coverage.devices(KISI, simdi);
    if (c.eski === 'OFF_BODY') expect(g).toMatchObject({ onBody: true });
    if (c.eski === 'CHARGE_START') expect(g).toMatchObject({ charging: false });
    if (c.eski === 'BATTERY') expect(g).toMatchObject({ batteryPct: 60 });
  });
});

describe('Tekillik', () => {
  it.each(
    [2, 10].flatMap((n) => [
      { n, redis: 'açık' },
      { n, redis: 'kapalı' },
    ]),
  )('S-A-094: aynı SOS eşzamanlı $n istekte (Redis $redis) → 1 satır, 1 olay, hata yok', async ({ n, redis }) => {
    const sos = s('SOS');
    const alici = redis === 'açık' ? h.signals : redissiz();
    const r = await Promise.all(Array.from({ length: n }, () => alici.accept([sos])));
    expect(r.reduce((t, x) => t + x.accepted, 0)).toBe(1);
    expect(r.reduce((t, x) => t + x.duplicates, 0)).toBe(n - 1);
    expect(await satir()).toBe(1);
    await isle();
    const o = await olaylar(events);
    expect(o.map((e) => [e.type, e.sourceSignalIds.length])).toEqual([['SOS', 1]]);
  });

  it.each([
    { ad: '1 sn', fark: 1 / 60, tekrar: true },
    { ad: '23 sa 59 dk', fark: 1439, tekrar: true },
    { ad: '24 sa 1 dk', fark: 1441, tekrar: false },
  ])('S-A-095: Redis kapalı, aynı anahtar $ad farklı zamanla → tekrar: $tekrar; olay tek', async ({ fark, tekrar }) => {
    const alici = redissiz();
    const simdi = new Date();
    const ilk = s('SOS', { occurredAt: dk(simdi, -fark).toISOString() });
    expect(await alici.accept([ilk])).toMatchObject({ accepted: 1 });
    expect(await alici.accept([{ ...ilk, occurredAt: simdi.toISOString() }])).toMatchObject({
      accepted: tekrar ? 0 : 1,
      duplicates: tekrar ? 1 : 0,
    });
    await isle();
    expect(await satir()).toBe(tekrar ? 1 : 2);
    const o = await olaylar(events);
    expect(o).toHaveLength(1);
    expect(o[0]).toMatchObject({ type: 'SOS', priority: 1, state: 'OPERATOR_QUEUE' });
  });

  it.each([
    { ad: 'aynı', fark: 0, kabul: 0 },
    { ad: '1 sn farklı', fark: 1 / 60, kabul: 1 },
  ])('S-A-096: Redis anahtarı düşmüş, olay kapanmış, occurredAt $ad → kabul $kabul; yeni olay yok', async (c) => {
    const ilk = s('SOS');
    await h.signals.accept([ilk]);
    await isle();
    const [e] = await olaylar(events);
    await events.claim(e!.id, 'op-1');
    await events.closeByOperator(e!.id, 'op-1', 'OK', 'görüşüldü');
    await h.redis.del(`idem:d:${ilk.deviceId}:${ilk.idempotencyKey}`);
    const yine = { ...ilk, occurredAt: dk(new Date(ilk.occurredAt), c.fark).toISOString() };
    expect(await h.signals.accept([yine])).toMatchObject({ accepted: c.kabul, duplicates: 1 - c.kabul });
    await isle();
    expect(await satir()).toBe(1 + c.kabul);
    expect((await olaylar(events)).map((x) => [x.id, x.state])).toEqual([[e!.id, 'CLOSED']]);
  });

  const KISI2 = '0190c000-0000-7000-8000-0000000000a2';
  const ikiCihaz = async (a: string, b: string, alici = h.signals) => {
    const t = new Date().toISOString();
    await alici.accept([s('SOS', { deviceId: 'cihaz-a', idempotencyKey: a, occurredAt: t })]);
    await alici.accept([
      s('SOS', {
        deviceId: 'cihaz-b',
        protectedPersonId: KISI2,
        idempotencyKey: b,
        occurredAt: dk(new Date(t), 0.1).toISOString(),
      }),
    ]);
    await isle();
    return (await olaylar(events)).map((e) => e.protectedPersonId).sort();
  };
  it('S-A-097: istemci biçimli anahtarlarla (cihaz kimliği içerir) iki kişinin SOS’u da olay açar', async () => {
    const ms = Date.now();
    expect(await ikiCihaz(`cihaz-a:${ms}:SOS:000001`, `cihaz-b:${ms}:SOS:000001`)).toEqual([KISI, KISI2]);
  });
  // Karar H13: tekillik cihaza (olayda kişiye) göre; eskiden ikinci kişinin SOS'u "tekrar" sayılıp kayboluyordu.
  it.each([{ redis: 'açık' }, { redis: 'kapalı' }])(
    'S-A-097: iki cihaz aynı kısa anahtarı üretse de (Redis $redis) iki SOS da olay açar',
    async ({ redis }) => {
      const alici = redis === 'açık' ? h.signals : redissiz();
      expect(await ikiCihaz('ortakanahtar01', 'ortakanahtar01', alici)).toEqual([KISI, KISI2]);
    },
  );
});

describe('Bozuk parti', () => {
  const bozuk: Record<string, () => unknown> = {
    'eksik occurredAt': () => ({ ...s('SOS'), occurredAt: undefined }),
    'eksik anahtar': () => ({ ...s('SOS'), idempotencyKey: undefined }),
    'ek alan (source)': () => ({ ...s('SOS'), source: { kind: 'WEAROS_WATCH' } }),
    'yanlış tip (value metin)': () => ({ ...s('BATTERY'), value: '12' }),
    'yanlış tip (deviceId sayı)': () => ({ ...s('SOS'), deviceId: 7 }),
    'bilinmeyen tür': () => s('UNKNOWN'),
    null: () => null,
    metin: () => 'SOS',
  };
  it.each(Object.keys(bozuk).map((ad) => ({ ad })))(
    'S-A-098: [$ad, SOS, $ad] → SOS yazılır ve olay açar; ikisi sırasıyla reddedilir',
    async ({ ad }) => {
      const sos = s('SOS');
      const r = await h.signals.accept([bozuk[ad]!(), sos, bozuk[ad]!()] as never);
      expect(r).toMatchObject({ accepted: 1, duplicates: 0 });
      expect(r.rejected.map((x) => [x.index, x.reason])).toEqual([
        [0, 'SCHEMA_INVALID'],
        [2, 'SCHEMA_INVALID'],
      ]);
      await isle();
      expect((await olaylar(events)).map((e) => [e.type, e.sourceSignalIds])).toEqual([['SOS', [sos.idempotencyKey]]]);
    },
  );
});

describe('HTTP: POST /v1/signals', () => {
  let taban: string;
  let kapat: () => Promise<void>;
  beforeEach(async () => {
    const kurallar = staticRules(loadRulePack());
    const kayit = new EnrollmentService(
      h.db,
      h.redis as never,
      new ProtectionService(h.db, h.outbox),
      kurallar,
      'g2-senaryo-test-sirri-en-az-32-karakter',
      h.outbox,
    );
    @Module({
      controllers: [SignalController],
      providers: [
        { provide: SignalService, useValue: h.signals },
        { provide: EnrollmentService, useValue: kayit },
        {
          provide: CompanionService,
          useValue: new CompanionService(h.db, h.redis as never, h.outbox, kayit, kurallar),
        },
        { provide: REDIS, useValue: h.redis },
      ],
    })
    class TestModulu {}
    const app = await NestFactory.create(TestModulu, { logger: false, rawBody: true });
    configureHttpSecurity(app, {});
    app.setGlobalPrefix('v1');
    app.useGlobalFilters(new ProblemFilter());
    configureServerTimeouts(app.getHttpServer(), {}); // main.ts ile aynı: 5 sn boşta kapanan bağlantı ECONNRESET verir (S-B-001)
    await app.listen(0, '127.0.0.1');
    taban = `http://127.0.0.1:${(app.getHttpServer().address() as { port: number }).port}/v1/signals`;
    kapat = () => app.close();
    return async () => kapat();
  });
  const post = (body: unknown, tur = 'application/json') =>
    fetch(taban, {
      method: 'POST',
      headers: { 'content-type': tur },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });

  it.each([
    { ad: 'boş dizi', govde: [], tur: 'application/json', kod: 400 },
    { ad: 'nesne', govde: {}, tur: 'application/json', kod: 400 },
    { ad: 'tek sinyal, dizi değil', govde: sig('SOS'), tur: 'application/json', kod: 400 },
    { ad: 'tümü geçersiz', govde: [{ kind: 'SOS' }, 7], tur: 'application/json', kod: 400, red: 2 },
    { ad: 'bozuk JSON', govde: '[{"kind":', tur: 'application/json', kod: 400 },
    { ad: 'text/plain', govde: JSON.stringify([sig('SOS')]), tur: 'text/plain', kod: 415 },
    { ad: 'form', govde: 'kind=SOS', tur: 'application/x-www-form-urlencoded', kod: 415 },
  ])('S-A-099: $ad → $kod problem+json, hiçbir şey yazılmaz', async ({ govde, tur, kod, red }) => {
    const r = await post(govde, tur);
    expect(r.status).toBe(kod);
    expect(r.headers.get('content-type')).toContain('application/problem+json');
    const b = (await r.json()) as { status: number; rejected?: { reason: string }[] };
    expect(b.status).toBe(kod);
    if (red) expect(b.rejected!.map((x) => x.reason)).toEqual(Array(red).fill('SCHEMA_INVALID'));
    expect(await satir()).toBe(0);
    expect(await h.rows('SELECT 1 FROM event.outbox')).toEqual([]);
  });

  it.each([
    { ad: '1 deneme sonra', deneme: 1 },
    { ad: '5 deneme sonra', deneme: 5 },
  ])('S-A-101: veritabanı yazamıyorken SOS → 503 + Retry-After; $ad düzelince 202, tek olay', async ({ deneme }) => {
    const sos = s('SOS');
    await h.pg.exec('ALTER TABLE event.outbox RENAME TO outbox_kapali');
    try {
      for (let i = 0; i < deneme; i++) {
        const r = await post([sos]);
        expect(r.status).toBe(503);
        expect(Number(r.headers.get('retry-after'))).toBeGreaterThan(0);
      }
    } finally {
      await h.pg.exec('ALTER TABLE event.outbox_kapali RENAME TO outbox');
    }
    expect(await satir()).toBe(0);
    const r = await post([sos]);
    expect([r.status, await r.json()]).toEqual([202, { accepted: 1, duplicates: 0, rejected: [] }]);
    expect(await (await post([sos])).json()).toMatchObject({ accepted: 0, duplicates: 1 });
    await isle();
    expect((await olaylar(events)).map((e) => [e.type, e.sourceSignalIds.length])).toEqual([['SOS', 1]]);
  });
});

describe('Hız sınırı', () => {
  const secenek = {
    name: 'signals',
    limit: 600,
    windowSec: 60,
    by: 'device' as const,
    exempt: (r: unknown) => alarmBatch((r as { body?: unknown }).body),
  };
  const kur = () => {
    const baslik: Record<string, string> = {};
    const icpt = rateLimitInterceptor(new RateLimiter(h.redis as never), secenek);
    const istek = async (kinds: string[], deviceId = 'd1') => {
      const req = { device: { deviceId }, ip: '10.0.0.1', headers: {}, body: kinds.map((kind) => ({ kind })) };
      const ctx = {
        switchToHttp: () => ({
          getRequest: () => req,
          getResponse: () => ({ setHeader: (k: string, v: string) => (baslik[k] = v) }),
        }),
      };
      try {
        await icpt.intercept(ctx as never, { handle: () => 'ok' } as never);
        return 202;
      } catch (e) {
        return (e as { status: number }).status;
      }
    };
    return { istek, baslik };
  };
  it('S-A-100: uçtaki seçenek 600 istek / 60 sn, cihaz başına', () => {
    const meta = Reflect.getMetadata('yanimda:rate-limit', SignalController.prototype.post) as typeof secenek;
    expect(meta).toMatchObject({ name: 'signals', limit: 600, windowSec: 60, by: 'device' });
    expect(meta.exempt({ body: [{ kind: 'HEARTBEAT' }, { kind: 'SOS' }] })).toBe(true);
  });
  it('S-A-100: 600. istek geçer, 601. istek 429 + Retry-After; alarm türleri muaf, rutin türler değil', async () => {
    const { istek, baslik } = kur();
    for (let i = 0; i < 600; i++) expect(await istek(['HEARTBEAT'])).toBe(202);
    expect(await istek(['HEARTBEAT'])).toBe(429);
    expect(Number(baslik['Retry-After'])).toBeGreaterThan(0);
    for (const k of ['SOS', 'FALL', 'INACTIVITY', 'CANCEL', 'OK', 'CALLBACK_REQUEST']) {
      expect([k, await istek([k])]).toEqual([k, 202]);
      expect([k, await istek(['HEARTBEAT', k])]).toEqual([k, 202]);
    }
    for (const k of ['TEST', 'OFF_BODY', 'BATTERY', 'LOCATION']) expect([k, await istek([k])]).toEqual([k, 429]);
    expect(await istek(['HEARTBEAT'], 'd2')).toBe(202); // başka cihaz etkilenmez
  });
});
