import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { Logger } from '@nestjs/common';
import type { KafkaEnvelope, Signal } from '@yanimda/contracts';
import Ajv2020 from 'ajv/dist/2020';
import addFormats from 'ajv-formats';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { down, migrate } from '../src/db/migrate';
import { createHarness, type Harness, sig } from './support/harness';

/**
 * T-010 · D-01 Sinyal alımı kalıcı. Kabul:
 *  - 1 sinyal → 1 signal.signal + 1 event.outbox satırı (tek transaction)
 *  - işçi çalışınca abonelere ulaşır; işçi öldürülüp yeniden başlatılınca kayıp yok (10 sinyal / 10 teslim)
 *  - aynı key → duplicates=1 (Redis; Redis yoksa/kaybolursa veritabanı tekil indeksi)
 */
let h: Harness;
beforeAll(async () => {
  h = await createHarness();
});
beforeEach(async () => {
  await h.reset();
});
afterAll(async () => {
  await h.close();
});

const count = async (table: string) =>
  Number((await h.rows<{ n: number }>(`SELECT count(*)::int n FROM ${table}`))[0].n);

describe('POST /v1/signals → kalıcı kayıt', () => {
  it('1 sinyal → 1 signal satırı + 1 outbox satırı (signal.received)', async () => {
    const s = sig('FALL', { value: 1, location: { lat: 41, lng: 29 } });
    expect(await h.signals.accept([s])).toEqual({ accepted: 1, duplicates: 0, rejected: [] });

    const [row] = await h.rows<{ kind: string; idempotency_key: string; device_id: string; time: Date }>(
      'SELECT kind, idempotency_key, device_id, time FROM signal.signal',
    );
    expect(row).toMatchObject({ kind: 'FALL', idempotency_key: s.idempotencyKey, device_id: 'dev-1' });
    expect(new Date(row.time).toISOString()).toBe(s.occurredAt);

    const outbox = await h.rows<{ topic: string; envelope: KafkaEnvelope<Signal>; processed_at: Date | null }>(
      'SELECT topic, envelope, processed_at FROM event.outbox',
    );
    expect(outbox).toHaveLength(1);
    expect(outbox[0].topic).toBe('signal.received');
    expect(outbox[0].processed_at).toBeNull();
    expect(outbox[0].envelope.payload.idempotencyKey).toBe(s.idempotencyKey);
    expect(outbox[0].envelope.payload.receivedAt).toBeTruthy();
  });

  it('T-100: cihaz saati ileri → olay anı alım anına çekilir; Redis kaybında bile tekrar çift yazılmaz', async () => {
    const ahead = new Date(Date.now() + 3 * 86_400_000).toISOString();
    const s = sig('SOS', { occurredAt: ahead });
    expect(await h.signals.accept([s])).toMatchObject({ accepted: 1 });
    const [row] = await h.rows<{ time: Date; received_at: Date }>('SELECT time, received_at FROM signal.signal');
    expect(new Date(row!.time).getTime()).toBe(new Date(row!.received_at).getTime());
    await h.redis.flushall();
    expect(await h.signals.accept([s])).toMatchObject({ accepted: 0, duplicates: 1 });
    // 1 dk'ya kadar fark olağandır: cihazın kendi anı korunur.
    const near = sig('SOS', { occurredAt: new Date(Date.now() + 30_000).toISOString() });
    await h.signals.accept([near]);
    const rows = await h.rows<{ time: Date }>('SELECT time FROM signal.signal ORDER BY time');
    expect(rows.map((r) => new Date(r.time).toISOString())).toContain(near.occurredAt);
  });

  it('T-100: API yazım sırasında ölmüş (Redis anahtarı "pending") → SOS yeniden denemede bekletilmez, bir kez yazılır', async () => {
    const s = sig('SOS');
    await h.redis.set(`idem:d:${s.deviceId}:${s.idempotencyKey}`, 'pending', 'EX', 60);
    expect(await h.signals.accept([s])).toMatchObject({ accepted: 1, duplicates: 0 });
    expect(await h.signals.accept([s])).toMatchObject({ accepted: 0, duplicates: 1 });
    // Eş zamanlı kopyalar: biri yazar, hiçbiri hata almaz.
    const t = sig('SOS');
    const r = await Promise.all([1, 2, 3, 4].map(() => h.signals.accept([t])));
    expect(r.reduce((n, x) => n + x.accepted, 0)).toBe(1);
    expect(await count('signal.signal')).toBe(2);
    expect(await count('event.outbox')).toBe(2);
  });

  it('outbox zarfı kafka-envelope şemasına uyar (v2.0 Kafka geçişi için)', async () => {
    await h.signals.accept([sig('SOS')]);
    const [{ envelope }] = await h.rows<{ envelope: unknown }>('SELECT envelope FROM event.outbox');
    const ajv = new Ajv2020({ allErrors: true });
    addFormats(ajv);
    const schemaPath = join(__dirname, '../../../packages/contracts/schemas/kafka-envelope.schema.json');
    const validate = ajv.compile(JSON.parse(readFileSync(schemaPath, 'utf8')));
    expect(validate(envelope), JSON.stringify(validate.errors)).toBe(true);
  });

  it('şemaya uymayan sinyal yalnız kendisi reddedilir; partinin geri kalanı yazılır (sinyal başına kabul)', async () => {
    const fall = sig('FALL');
    const bad = { ...sig('FALL'), kind: 'NOPE' };
    expect(await h.signals.accept([fall, bad])).toEqual({
      accepted: 1,
      duplicates: 0,
      rejected: [{ index: 1, idempotencyKey: bad.idempotencyKey, reason: 'SCHEMA_INVALID' }],
    });
    expect(await h.rows('SELECT idempotency_key FROM signal.signal')).toEqual([
      { idempotency_key: fall.idempotencyKey },
    ]);
    expect(await count('event.outbox')).toBe(1);
  });

  it('SOS, önündeki ve arkasındaki geçersiz sinyallere rağmen yazılır; sıra korunur', async () => {
    const sos = sig('SOS');
    const r = await h.signals.accept([{ nope: 1 }, null, sos, { ...sig('HEARTBEAT'), occurredAt: 'dün' }]);
    expect(r).toEqual({
      accepted: 1,
      duplicates: 0,
      rejected: [
        { index: 0, reason: 'SCHEMA_INVALID' },
        { index: 1, reason: 'SCHEMA_INVALID' },
        { index: 3, idempotencyKey: expect.any(String), reason: 'SCHEMA_INVALID' },
      ],
    });
    const [{ envelope }] = await h.rows<{ envelope: KafkaEnvelope<Signal> }>('SELECT envelope FROM event.outbox');
    expect(envelope.payload).toMatchObject({ kind: 'SOS', idempotencyKey: sos.idempotencyKey });
  });

  it('partideki her sinyal geçersizse 400 ve gövdede rejected; hiçbir şey yazılmaz', async () => {
    const bad = { ...sig('FALL'), kind: 'NOPE' };
    await expect(h.signals.accept([bad, { x: 1 }])).rejects.toMatchObject({
      status: 400,
      response: {
        rejected: [
          { index: 0, idempotencyKey: bad.idempotencyKey, reason: 'SCHEMA_INVALID' },
          { index: 1, reason: 'SCHEMA_INVALID' },
        ],
      },
    });
    expect(await count('signal.signal')).toBe(0);
    expect(await count('event.outbox')).toBe(0);
  });

  it('reddedilen sinyal ile tekrarlar birlikte sayılır', async () => {
    const sos = sig('SOS');
    await h.signals.accept([sos]);
    const hb = sig('HEARTBEAT');
    expect(await h.signals.accept([sos, { ...sig('FALL'), kind: 'NOPE' }, hb, hb])).toEqual({
      accepted: 1,
      duplicates: 2,
      rejected: [{ index: 1, idempotencyKey: expect.any(String), reason: 'SCHEMA_INVALID' }],
    });
    expect(await count('signal.signal')).toBe(2);
  });

  it("ret log'u yalnız neden kodu ve sayı içerir (PII yok)", async () => {
    const logged: string[] = [];
    const spy = vi.spyOn(Logger.prototype, 'warn').mockImplementation((m: unknown) => void logged.push(String(m)));
    const bad = { ...sig('FALL', { protectedPersonId: 'pp-gizli-7', location: { lat: 41.0123, lng: 29 } }), kind: 'X' };
    await h.signals.accept([sig('SOS'), bad]);
    spy.mockRestore();
    expect(logged.join('\n')).toContain('SCHEMA_INVALID=1');
    for (const secret of ['pp-gizli-7', '41.0123', bad.idempotencyKey]) expect(logged.join('\n')).not.toContain(secret);
  });

  it('boş parti / dizi olmayan gövde 400', async () => {
    await expect(h.signals.accept([])).rejects.toMatchObject({ status: 400 });
    await expect(h.signals.accept({} as never)).rejects.toMatchObject({ status: 400 });
  });
});

describe('Idempotency', () => {
  it('aynı key aynı partide iki kez → duplicates=1', async () => {
    const s = sig('HEARTBEAT');
    expect(await h.signals.accept([s, s])).toEqual({ accepted: 1, duplicates: 1, rejected: [] });
    expect(await count('signal.signal')).toBe(1);
    expect(await count('event.outbox')).toBe(1);
  });

  it('aynı key ayrı isteklerde → duplicates=1', async () => {
    const s = sig('SOS');
    await h.signals.accept([s]);
    expect(await h.signals.accept([s])).toEqual({ accepted: 0, duplicates: 1, rejected: [] });
    expect(await count('event.outbox')).toBe(1);
  });

  it('Redis anahtarı kaybolsa da (flush/yeniden başlatma) veritabanı tekrarı yakalar', async () => {
    const s = sig('FALL');
    await h.signals.accept([s]);
    await h.redis.flushall();
    expect(await h.signals.accept([s])).toEqual({ accepted: 0, duplicates: 1, rejected: [] });
    expect(await count('signal.signal')).toBe(1);
    expect(await count('event.outbox')).toBe(1);
  });

  it('Redis erişilemezse sinyal yine kabul edilir (kayıp yok), tekrar veritabanında yakalanır', async () => {
    const s = sig('SOS');
    h.redis.set = (() => Promise.reject(new Error('ECONNREFUSED'))) as never;
    h.redis.get = (() => Promise.reject(new Error('ECONNREFUSED'))) as never;
    h.redis.del = (() => Promise.reject(new Error('ECONNREFUSED'))) as never;
    expect(await h.signals.accept([s])).toEqual({ accepted: 1, duplicates: 0, rejected: [] });
    expect(await h.signals.accept([s])).toEqual({ accepted: 0, duplicates: 1, rejected: [] });
    expect(await count('event.outbox')).toBe(1);
  });

  it('Redis erişilemezken aynı key farklı occurredAt ile gelirse de tekrar sayılır (24 saat penceresi)', async () => {
    const s = sig('SOS');
    h.redis.set = (() => Promise.reject(new Error('ECONNREFUSED'))) as never;
    h.redis.get = (() => Promise.reject(new Error('ECONNREFUSED'))) as never;
    h.redis.del = (() => Promise.reject(new Error('ECONNREFUSED'))) as never;
    expect(await h.signals.accept([s])).toEqual({ accepted: 1, duplicates: 0, rejected: [] });
    const later = { ...s, occurredAt: new Date(Date.parse(s.occurredAt) + 5_000).toISOString() };
    expect(await h.signals.accept([later])).toEqual({ accepted: 0, duplicates: 1, rejected: [] });
    // eş zamanlı iki farklı zamanlı tekrar da tek satır kalır
    const a = { ...s, occurredAt: new Date(Date.parse(s.occurredAt) + 7_000).toISOString() };
    const b = { ...s, occurredAt: new Date(Date.parse(s.occurredAt) + 9_000).toISOString() };
    await Promise.all([h.signals.accept([a]), h.signals.accept([b])]);
    expect(await count('signal.signal')).toBe(1);
    expect(await count('event.outbox')).toBe(1);
  });

  it('anahtar 24 saat tutulur', async () => {
    const s = sig('HEARTBEAT');
    await h.signals.accept([s]);
    const ttl = await h.redis.ttl(`idem:d:${s.deviceId}:${s.idempotencyKey}`);
    expect(ttl).toBeGreaterThan(86400 - 5);
    expect(ttl).toBeLessThanOrEqual(86400);
  });

  it('veritabanı yazımı başarısızsa 503 döner ve anahtar bırakılır (cihaz yeniden dener, kayıp yok)', async () => {
    const s = sig('FALL');
    await h.pg.exec('ALTER TABLE event.outbox RENAME TO outbox_off');
    await expect(h.signals.accept([s])).rejects.toMatchObject({ status: 503 });
    expect(await h.redis.get(`idem:d:${s.deviceId}:${s.idempotencyKey}`)).toBeNull();
    expect(await count('signal.signal')).toBe(0); // signal insert de geri alındı (tek transaction)
    await h.pg.exec('ALTER TABLE event.outbox_off RENAME TO outbox');
    expect(await h.signals.accept([s])).toEqual({ accepted: 1, duplicates: 0, rejected: [] });
  });

  it("hata log'larında PII yok (konum, kişi, anahtar, payload)", async () => {
    const s = sig('FALL', { location: { lat: 41.0123, lng: 29.0456 }, protectedPersonId: 'pp-gizli-42' });
    const logged: string[] = [];
    const spies = (['log', 'warn', 'error'] as const).map((m) =>
      vi.spyOn(Logger.prototype, m).mockImplementation((msg: unknown) => void logged.push(String(msg))),
    );
    await h.pg.exec('ALTER TABLE event.outbox RENAME TO outbox_off');
    await expect(h.signals.accept([s])).rejects.toMatchObject({ status: 503 });
    await h.pg.exec('ALTER TABLE event.outbox_off RENAME TO outbox');
    spies.forEach((sp) => sp.mockRestore());
    expect(logged.length).toBeGreaterThan(0);
    for (const secret of ['41.0123', '29.0456', 'pp-gizli-42', s.idempotencyKey, 'params'])
      expect(logged.join('\n')).not.toContain(secret);
  });

  it('aynı sinyal eş zamanlı iki istekte yalnız bir kez yazılır', async () => {
    const s = sig('SOS');
    const results = await Promise.allSettled([h.signals.accept([s]), h.signals.accept([s])]);
    const ok = results.filter((r) => r.status === 'fulfilled').map((r) => (r as PromiseFulfilledResult<never>).value);
    expect(ok.reduce((n, r: { accepted: number }) => n + r.accepted, 0)).toBe(1);
    for (const r of results) if (r.status === 'rejected') expect((r.reason as { status: number }).status).toBe(503); // "işleniyor, tekrar dene"
    expect(await count('signal.signal')).toBe(1);
  });
});

describe('Cihaz durumu (sinyalle aynı transaction)', () => {
  beforeEach(async () => {
    await h.pg.exec(`
      INSERT INTO profile.protected_person (id, display_name) VALUES ('00000000-0000-0000-0000-000000000001', 'demo');
      INSERT INTO device.device (id, protected_person_id, kind)
      VALUES ('00000000-0000-0000-0000-00000000d001', '00000000-0000-0000-0000-000000000001', 'WEAROS_WATCH');`);
  });
  const deviceId = '00000000-0000-0000-0000-00000000d001';
  const device = async () =>
    (
      await h.rows<{ last_seen_at: Date; battery_pct: number; on_wrist: boolean; connectivity: string }>(
        'SELECT last_seen_at, battery_pct, on_wrist, connectivity FROM device.device',
      )
    )[0];

  it('last_seen_at, battery_pct, on_wrist güncellenir', async () => {
    const s = sig('HEARTBEAT', { deviceId, device: { batteryPct: 63, onWrist: true, connectivity: 'BLE' } });
    await h.signals.accept([s]);
    const d = await device();
    expect(d).toMatchObject({ battery_pct: 63, on_wrist: true, connectivity: 'BLE' });
    expect(new Date(d.last_seen_at).toISOString()).toBe(s.occurredAt);
  });

  it('geç gelen (tamponlanmış) eski sinyal yeni durumu ezmez', async () => {
    const now = Date.now();
    await h.signals.accept([
      sig('HEARTBEAT', { deviceId, occurredAt: new Date(now).toISOString(), device: { batteryPct: 40 } }),
    ]);
    await h.signals.accept([
      sig('HEARTBEAT', { deviceId, occurredAt: new Date(now - 60_000).toISOString(), device: { batteryPct: 90 } }),
    ]);
    expect((await device()).battery_pct).toBe(40);
  });

  it('BATTERY değeri ve OFF_BODY/ON_BODY cihaz durumuna yansır', async () => {
    const t = Date.now();
    await h.signals.accept([
      sig('BATTERY', { deviceId, value: 18, occurredAt: new Date(t).toISOString() }),
      sig('OFF_BODY', { deviceId, occurredAt: new Date(t + 1000).toISOString() }),
    ]);
    expect(await device()).toMatchObject({ battery_pct: 18, on_wrist: false });
    await h.signals.accept([sig('ON_BODY', { deviceId, occurredAt: new Date(t + 2000).toISOString() })]);
    expect((await device()).on_wrist).toBe(true);
  });

  it('kayıtlı olmayan cihaz sinyali yine kabul edilir', async () => {
    expect(await h.signals.accept([sig('SOS', { deviceId: 'bilinmeyen' })])).toEqual({
      accepted: 1,
      duplicates: 0,
      rejected: [],
    });
  });
});

describe('OutboxWorker', () => {
  it('işlenmemiş satırları sırayla abonelere verir ve işaretler', async () => {
    const seen: string[] = [];
    h.bus.subscribe<Signal>('signal.received', (e) => {
      seen.push(e.payload.kind);
    });
    await h.signals.accept([sig('FALL'), sig('CANCEL'), sig('HEARTBEAT')]);
    expect(await h.worker().drain()).toBe(3);
    expect(seen).toEqual(['FALL', 'CANCEL', 'HEARTBEAT']);
    expect(await count('event.outbox WHERE processed_at IS NULL')).toBe(0);
    expect(await h.worker().drain()).toBe(0); // ikinci kez teslim yok
  });

  it('işçi öldürülüp yeniden başlatılınca kayıp yok: 10 sinyal → 10 teslim', async () => {
    const delivered = new Set<string>();
    h.bus.subscribe<Signal>('signal.received', (e) => {
      delivered.add(e.payload.idempotencyKey);
    });
    const batch = Array.from({ length: 10 }, (_, i) => sig('FALL', { protectedPersonId: `pp-${i}` }));

    // 1) işçi çalışıyor, 4. teslimde süreç "ölüyor" (handler fırlatır, transaction yarıda kalır)
    let calls = 0;
    const crashing = h.bus.subscribe<Signal>('signal.received', () => {
      if (++calls === 4) throw new Error('süreç öldü');
    });
    await h.signals.accept(batch);
    const w1 = h.worker();
    await w1.drain();
    w1.stop();
    crashing();

    // 2) yeni işçi (yeniden başlatma) kalanları teslim eder
    const w2 = h.worker({ now: () => new Date(Date.now() + 60_000) });
    await w2.drain();
    expect(delivered.size).toBe(10);
    expect(await count('event.outbox WHERE processed_at IS NULL')).toBe(0);
    expect(await count('event.outbox_dlq')).toBe(0);
  });

  it('başarısız satır sırayı korur: arkasındakiler önce teslim edilmez', async () => {
    const seen: string[] = [];
    let fail = true;
    h.bus.subscribe<Signal>('signal.received', (e) => {
      if (e.payload.kind === 'FALL' && fail) throw new Error('geçici');
      seen.push(e.payload.kind);
    });
    await h.signals.accept([sig('FALL'), sig('CANCEL')]);
    await h.worker().drain();
    expect(seen).toEqual([]); // CANCEL, FALL'dan önce işlenmez
    fail = false;
    await h.worker({ now: () => new Date(Date.now() + 60_000) }).drain();
    expect(seen).toEqual(['FALL', 'CANCEL']);
  });

  it('5 denemede başarısız satır outbox_dlq tablosuna taşınır, kuyruk ilerler', async () => {
    const seen: string[] = [];
    h.bus.subscribe<Signal>('signal.received', (e) => {
      if (e.payload.kind === 'BATTERY') throw new Error('zehirli mesaj'); // SOS / düşme olaysız DLQ'ya gitmez
      seen.push(e.payload.kind);
    });
    await h.signals.accept([sig('BATTERY', { value: 50 }), sig('HEARTBEAT')]);
    let t = Date.now();
    for (let i = 0; i < 5; i++) {
      t += 10 * 60_000;
      await h.worker({ now: () => new Date(t) }).drain();
    }
    const dlq = await h.rows<{ topic: string; attempts: number; last_error: string }>(
      'SELECT topic, attempts, last_error FROM event.outbox_dlq',
    );
    expect(dlq).toEqual([{ topic: 'signal.received', attempts: 5, last_error: 'Error' }]); // mesaj değil: PII olabilir
    expect(seen).toEqual(['HEARTBEAT']);
    expect(await count('event.outbox WHERE processed_at IS NULL')).toBe(0);
  });

  it('geri çekilme süresi dolmadan yeniden denenmez', async () => {
    let calls = 0;
    h.bus.subscribe('signal.received', () => {
      calls++;
      throw new Error('x');
    });
    await h.signals.accept([sig('SOS')]);
    const w = h.worker();
    await w.drain();
    await w.drain();
    expect(calls).toBe(1);
  });

  it('ölü işçinin kirası dolmadan başka işçi teslim etmez; dolunca devralır (tek aktif işçi)', async () => {
    const seen: string[] = [];
    h.bus.subscribe<Signal>('signal.received', (e) => {
      seen.push(e.payload.kind);
    });
    await h.signals.accept([sig('SOS')]);
    await h.pg.exec(
      "INSERT INTO event.outbox_lease (id, owner, until) VALUES (1, 'olu-isci', now() + interval '1 hour')",
    );
    expect(await h.worker().drain()).toBe(0);
    expect(seen).toEqual([]);
    await h.pg.exec("UPDATE event.outbox_lease SET until = now() - interval '1 second'");
    expect(await h.worker().drain()).toBe(1);
    expect(seen).toEqual(['SOS']);
  });

  it("abone kendi transaction'ını açabilir (işçi bağlantı tutmaz; tek bağlantıda kilitlenme yok)", async () => {
    h.bus.subscribe('signal.received', async () => {
      await h.db.transaction(async (tx) => {
        await tx.execute(sql`SELECT 1`);
      });
    });
    await h.signals.accept([sig('SOS')]);
    expect(await h.worker().drain()).toBe(1);
  });

  it('sinyal kabulü işçiyi hemen uyandırır (1 sn yoklamayı beklemez)', async () => {
    const got = new Promise<string>((resolve) =>
      h.bus.subscribe<Signal>('signal.received', (e) => resolve(e.payload.kind)),
    );
    const w = h.worker({ pollMs: 60_000 });
    w.start();
    await h.signals.accept([sig('SOS')]);
    expect(await got).toBe('SOS');
    w.stop();
  });
});

describe('OutboxWorker side şeridi (inceleme bulgusu 3)', () => {
  it('bozuk side abonesi core teslimi (SOS) bekletmez; side kendi kuyruğunda yeniden denenir', async () => {
    const core: string[] = [];
    const side: string[] = [];
    let broken = true;
    h.bus.subscribe<Signal>('signal.received', (e) => {
      core.push(e.payload.kind);
    });
    h.bus.subscribe<Signal>(
      'signal.received',
      (e) => {
        if (broken) throw new Error('istatistik db yok');
        side.push(e.payload.kind);
      },
      { lane: 'side', name: 'stats' },
    );
    await h.signals.accept([sig('FALL'), sig('SOS')]);
    expect(await h.worker().drainCore()).toBe(2);
    expect(core).toEqual(['FALL', 'SOS']);
    expect(await count('event.outbox WHERE processed_at IS NULL')).toBe(0);
    expect(await count('event.outbox_side WHERE processed_at IS NULL')).toBe(2);

    expect(await h.worker().drainSide()).toBe(0); // FALL satırı başarısız; SOS satırı aynı abonede beklemede
    expect(side).toEqual([]);
    broken = false;
    expect(await h.worker({ now: () => new Date(Date.now() + 60_000) }).drainSide()).toBe(2);
    expect(side).toEqual(['FALL', 'SOS']); // abone başına sıra korunur
  });

  it('side abonesi tıkanınca diğer side abone ilerler; maxAttempts sonra dead_at (abone DLQ)', async () => {
    const ok: string[] = [];
    h.bus.subscribe(
      'signal.received',
      () => {
        throw new Error('zehirli');
      },
      { lane: 'side', name: 'bad' },
    );
    h.bus.subscribe<Signal>(
      'signal.received',
      (e) => {
        ok.push(e.payload.kind);
      },
      { lane: 'side', name: 'good' },
    );
    await h.signals.accept([sig('SOS')]);
    await h.worker().drainCore();
    let t = Date.now();
    for (let i = 0; i < 5; i++) {
      t += 10 * 60_000;
      await h.worker({ now: () => new Date(t) }).drainSide();
    }
    expect(ok).toEqual(['SOS']);
    const dead = await h.rows<{ handler: string; attempts: number; last_error: string }>(
      'SELECT handler, attempts, last_error FROM event.outbox_side WHERE dead_at IS NOT NULL',
    );
    expect(dead).toEqual([{ handler: 'bad', attempts: 5, last_error: 'Error' }]);
  });

  it('yeniden teslim edilen core satırı side satırını ikinci kez yazmaz', async () => {
    h.bus.subscribe('signal.received', () => undefined, { lane: 'side', name: 'once' });
    await h.signals.accept([sig('SOS')]);
    await h.worker().drainCore();
    await h.pg.exec('UPDATE event.outbox SET processed_at = NULL');
    await h.worker().drainCore();
    expect(await count("event.outbox_side WHERE handler = 'once'")).toBe(1);
  });

  it('yavaş side abonesi core döngüsünü bekletmez (ayrı döngü)', async () => {
    let release!: () => void;
    const slow = new Promise<void>((r) => (release = r));
    const got: string[] = [];
    h.bus.subscribe('signal.received', () => slow, { lane: 'side', name: 'slow' });
    h.bus.subscribe<Signal>('signal.received', (e) => {
      got.push(e.payload.kind);
    });
    const w = h.worker({ pollMs: 60_000 });
    w.start();
    await h.signals.accept([sig('FALL')]);
    await vi.waitFor(() => expect(got).toEqual(['FALL']));
    await h.signals.accept([sig('SOS')]); // side FALL'da asılıyken
    await vi.waitFor(() => expect(got).toEqual(['FALL', 'SOS']));
    release();
    w.stop();
  });
});

describe('Migration geri alınabilir (X-05)', () => {
  it('down → up temiz çalışır', async () => {
    await down(h.exec, 99); // tüm migration'lar
    expect(
      await h.rows("SELECT 1 FROM information_schema.tables WHERE table_schema='event' AND table_name='outbox'"),
    ).toEqual([]);
    await migrate(h.exec);
    expect(await h.signals.accept([sig('SOS')])).toEqual({ accepted: 1, duplicates: 0, rejected: [] });
  });
});
