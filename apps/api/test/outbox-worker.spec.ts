import type { Signal } from '@yanimda/contracts';
import { DrizzleQueryError } from 'drizzle-orm/errors';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { safeErrorDetail } from '../src/common/safe-error';
import { createHarness, type Harness, sig } from './support/harness';

/**
 * Denetim bulguları (outbox işçisi):
 *  - MEDIUM: core satırı geçici altyapı hatasında (Postgres bağlantısı/failover, sorgu zaman aşımı) 5 denemede
 *    (~30 sn) DLQ'ya düşüyordu → kısa bir veritabanı kesintisinde FALL `signal.received` kaybolabilirdi. Geçici
 *    hata DLQ bütçesini tüketmez; sınırlı (en çok 30 sn) geri çekilmeyle ~1 saat yeniden denenir. Kalıcı hata
 *    eskisi gibi 5 denemede DLQ. Sıra (kuyruk başı) korunur.
 *  - MEDIUM (PII): last_error'a ham `e.message` yazılıyordu; Drizzle "Failed query ... params: ..." konum/sağlık
 *    değeri içerebilir → yalnız hata adı + kodu saklanır, parametre asla.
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

const transient = () => Object.assign(new Error('Connection terminated unexpectedly'), { code: '08006' });
const outboxRow = async () =>
  (
    await h.rows<{ attempts: number; transient_attempts: number; last_error: string | null; next_attempt_at: Date }>(
      'SELECT attempts, transient_attempts, last_error, next_attempt_at FROM event.outbox WHERE processed_at IS NULL ORDER BY id LIMIT 1',
    )
  )[0];
const dlqCount = async () => Number((await h.rows<{ n: number }>('SELECT count(*)::int n FROM event.outbox_dlq'))[0].n);

describe('OutboxWorker core: geçici hata DLQ bütçesini tüketmez', () => {
  it("FALL geçici hatada 5'ten çok denenir, DLQ'ya düşmez, sırayı korur; düzelince sırayla teslim", async () => {
    const seen: string[] = [];
    let down = true;
    h.bus.subscribe<Signal>('signal.received', (e) => {
      if (down) throw transient();
      seen.push(e.payload.kind);
    });
    await h.signals.accept([sig('FALL'), sig('CANCEL')]);
    let t = Date.now();
    for (let i = 0; i < 20; i++) {
      t += 10 * 60_000; // her tur geri çekilmenin ötesinde
      await h.worker({ now: () => new Date(t) }).drain();
    }
    expect(await dlqCount()).toBe(0);
    expect(seen).toEqual([]); // CANCEL, FALL'dan önce teslim edilmedi
    const row = await outboxRow();
    expect(row).toMatchObject({ attempts: 0, transient_attempts: 20 });
    expect(row.last_error).toContain('08006');

    down = false;
    t += 10 * 60_000;
    expect(await h.worker({ now: () => new Date(t) }).drain()).toBe(2);
    expect(seen).toEqual(['FALL', 'CANCEL']);
  });

  it('geçici hatada geri çekilme 30 sn ile sınırlı (kesinti bitince FALL en geç ~30 sn içinde işlenir)', async () => {
    h.bus.subscribe('signal.received', () => {
      throw transient();
    });
    await h.signals.accept([sig('FALL')]);
    let t = Date.now();
    for (let i = 0; i < 12; i++) {
      t += 10 * 60_000;
      await h.worker({ now: () => new Date(t) }).drain();
    }
    const row = await outboxRow();
    expect(row.next_attempt_at.getTime() - t).toBeLessThanOrEqual(30_000);
    expect(row.next_attempt_at.getTime() - t).toBeGreaterThan(0);
  });

  it('geçici hata da sonsuza dek kuyruğu tıkamaz: transientMaxAttempts sonra DLQ, kuyruk ilerler', async () => {
    const seen: string[] = [];
    h.bus.subscribe<Signal>('signal.received', (e) => {
      if (e.payload.kind === 'BATTERY') throw transient(); // SOS / düşme olaysız DLQ'ya gitmez (aşağıda)
      seen.push(e.payload.kind);
    });
    await h.signals.accept([sig('BATTERY', { value: 50 }), sig('HEARTBEAT')]);
    let t = Date.now();
    for (let i = 0; i < 8; i++) {
      t += 10 * 60_000;
      await h.worker({ now: () => new Date(t), transientMaxAttempts: 8 }).drain();
    }
    const dlq = await h.rows<{ attempts: number; last_error: string }>(
      'SELECT attempts, last_error FROM event.outbox_dlq',
    );
    expect(dlq).toHaveLength(1);
    expect(dlq[0].attempts).toBe(8);
    expect(dlq[0].last_error).toContain('08006');
    expect(seen).toEqual(['HEARTBEAT']);
  });

  it('varsayılan geçici sınırı ~1 saatlik yeniden denemeyi kapsar', async () => {
    h.bus.subscribe('signal.received', () => {
      throw transient();
    });
    await h.signals.accept([sig('FALL')]);
    // Her tur tam geri çekilme süresi kadar sonra: toplam bekleme ≥ 1 saat olana dek DLQ'ya düşmemeli.
    let t = Date.now();
    const start = t;
    while (t - start < 3600_000) {
      await h.worker({ now: () => new Date(t) }).drain();
      const row = await outboxRow();
      expect(row, `${(t - start) / 60_000} dk sonra DLQ'ya düştü`).toBeDefined();
      t = row.next_attempt_at.getTime();
    }
    expect(await dlqCount()).toBe(0);
  });

  it('kalıcı hata eskisi gibi 5 denemede DLQ; önceki geçici hatalar bu bütçeyi tüketmez', async () => {
    let n = 0;
    h.bus.subscribe('signal.received', () => {
      n++;
      if (n <= 3) throw transient();
      throw new TypeError('zehirli mesaj');
    });
    await h.signals.accept([sig('HEARTBEAT')]);
    let t = Date.now();
    for (let i = 0; i < 7; i++) {
      t += 10 * 60_000;
      await h.worker({ now: () => new Date(t) }).drain();
    }
    expect(await dlqCount()).toBe(0); // 3 geçici + 4 kalıcı
    expect(await outboxRow()).toMatchObject({ attempts: 4, transient_attempts: 3 });
    t += 10 * 60_000;
    await h.worker({ now: () => new Date(t) }).drain();
    const dlq = await h.rows<{ attempts: number; last_error: string }>(
      'SELECT attempts, last_error FROM event.outbox_dlq',
    );
    expect(dlq).toEqual([{ attempts: 8, last_error: 'TypeError' }]);
  });
});

describe('OutboxWorker last_error: PII yok', () => {
  const PII = ['41.0123', '29.0456', 'kalp ritmi 182', 'Ayşe'];
  const drizzleErr = () =>
    new DrizzleQueryError(
      'insert into "signal"."signal" ("location", "value", "note") values ($1, $2, $3)',
      ['{"lat":41.0123,"lng":29.0456}', 'kalp ritmi 182', 'Ayşe'],
      Object.assign(new Error('duplicate key value violates unique constraint "signal_idem_uq"'), {
        code: '23505',
        constraint: 'signal_idem_uq',
      }),
    );
  const noPii = (s: string | null | undefined) => {
    expect(s).toBeTruthy();
    for (const p of PII) expect(s).not.toContain(p);
    expect(s).not.toMatch(/Failed query|params/);
  };

  it('safeErrorDetail: hata zinciri adı + kod, parametre/mesaj yok', () => {
    const s = safeErrorDetail(drizzleErr());
    noPii(s);
    expect(s).toContain('DrizzleQueryError');
    expect(s).toContain('23505');
    expect(safeErrorDetail(new Error('Ayşe 41.0123'))).toBe('Error');
    expect(safeErrorDetail('Ayşe')).toBe('string');
    expect(safeErrorDetail(undefined)).toBe('undefined');
  });

  it('core: event.outbox ve outbox_dlq last_error parametre içermez', async () => {
    h.bus.subscribe('signal.received', () => {
      throw drizzleErr();
    });
    await h.signals.accept([sig('HEARTBEAT')]);
    let t = Date.now();
    t += 10 * 60_000;
    await h.worker({ now: () => new Date(t) }).drain();
    noPii((await outboxRow()).last_error);
    for (let i = 0; i < 5; i++) {
      t += 10 * 60_000;
      await h.worker({ now: () => new Date(t) }).drain();
    }
    const [dlq] = await h.rows<{ last_error: string }>('SELECT last_error FROM event.outbox_dlq');
    noPii(dlq.last_error);
  });

  it('side: event.outbox_side last_error parametre içermez', async () => {
    h.bus.subscribe(
      'signal.received',
      () => {
        throw drizzleErr();
      },
      { lane: 'side', name: 'stats' },
    );
    await h.signals.accept([sig('FALL')]);
    await h.worker().drainCore();
    await h.worker().drainSide();
    const [row] = await h.rows<{ last_error: string }>('SELECT last_error FROM event.outbox_side');
    noPii(row.last_error);
  });
});

describe('T-102 E1: bozuk rutin satır aynı kişinin alarmını bekletmez', () => {
  /** `bad` türleri hata verir; işlenen türler sırayla `seen`'e yazılır. */
  const subscribe = (bad: Set<string>, fail: () => Error = transient) => {
    const seen: string[] = [];
    h.bus.subscribe<Signal>('signal.received', (e) => {
      if (bad.has(e.payload.kind)) throw fail();
      seen.push(e.payload.kind);
    });
    return seen;
  };

  it('takılı HEARTBEAT arkasındaki SOS, FALL, CANCEL sırasıyla işlenir; rutin satırlar sırasını bekler', async () => {
    const bad = new Set(['HEARTBEAT']);
    const seen = subscribe(bad);
    await h.signals.accept([sig('HEARTBEAT'), sig('BATTERY', { value: 50 }), sig('FALL'), sig('CANCEL'), sig('SOS')]);
    await h.worker().drain();
    expect(seen).toEqual(['FALL', 'CANCEL', 'SOS']);
    bad.clear();
    await h.worker({ now: () => new Date(Date.now() + 600_000) }).drain();
    expect(seen).toEqual(['FALL', 'CANCEL', 'SOS', 'HEARTBEAT', 'BATTERY']);
  });

  it('takılı FALL arkasındaki CANCEL beklemeye devam eder; INACTIVITY arkasındaki OK de', async () => {
    const seen = subscribe(new Set(['FALL', 'INACTIVITY']));
    await h.signals.accept([sig('FALL'), sig('CANCEL')]);
    await h.signals.accept([
      sig('INACTIVITY', { protectedPersonId: 'pp-2' }),
      sig('OK', { protectedPersonId: 'pp-2' }),
    ]);
    await h.worker().drain();
    expect(seen).toEqual([]);
  });

  it('takılı satırın arkasında toplu turdan çok satır olsa da SOS bulunur', async () => {
    const seen = subscribe(new Set(['HEARTBEAT']));
    await h.signals.accept(Array.from({ length: 12 }, () => sig('HEARTBEAT')));
    await h.signals.accept([sig('SOS')]);
    await h.worker({ batchSize: 5 }).drain();
    expect(seen).toEqual(['SOS']);
  });

  it('takılı sinyal, kişinin olay yayınlarını da bekletmez; yayınlar kendi arasında sıralı kalır', async () => {
    subscribe(new Set(['HEARTBEAT']));
    const topics: string[] = [];
    h.bus.subscribe('event.updated', (e) => void topics.push(String((e.payload as { n: number }).n)));
    await h.signals.accept([sig('HEARTBEAT')]);
    for (const n of [1, 2])
      await h.outbox.publish('event.updated', {
        eventId: `e${n}`,
        type: 'event.updated',
        version: 1,
        occurredAt: new Date().toISOString(),
        countryCode: 'TR',
        subjectUserId: 'pp-1',
        payload: { n },
      });
    await h.worker().drain();
    expect(topics).toEqual(['1', '2']);
  });
});

describe('T-102: işlenemeyen SOS / düşme ham olay olur', () => {
  const alerts = () =>
    h.rows<{ code: string; event_id: string; dedupe_key: string }>(
      "SELECT code, event_id, dedupe_key FROM event.supervisor_alert WHERE code = 'O-ALARM-DLQ'",
    );
  /** Olay açılamadı uyarıları: kişiyi bulduran veriyle. */
  const noEvent = () =>
    h.rows<{ event_id: string; protected_person_id: string | null; at: Date }>(
      "SELECT event_id, protected_person_id, at FROM event.supervisor_alert WHERE code = 'O-ALARM-NO-EVENT' ORDER BY at",
    );
  type Creating = { create(...a: unknown[]): Promise<boolean> };
  const run = async (rounds: number, opts = {}) => {
    let t = Date.now();
    for (let i = 0; i < rounds; i++) {
      t += 10 * 60_000;
      await h.worker({ now: () => new Date(t), ...opts }).drain();
    }
  };
  /** Olay motoru çalışır ama sinyalin karar yolu her seferinde hata verir. */
  const brokenDecision = () => {
    const events = h.events();
    const inner = events as unknown as { onSignal(): Promise<void>; onModuleDestroy(): void; onModuleInit(): void };
    inner.onModuleDestroy();
    inner.onSignal = () => Promise.reject(new Error('bozuk sinyal'));
    inner.onModuleInit();
    return events;
  };

  it.each(['SOS', 'FALL'] as const)(
    '%s DLQ → kuyrukta P1 ham olay + O-ALARM-DLQ; yeniden işlenirse yenisi açılmaz',
    async (kind) => {
      const events = brokenDecision();
      const s = sig(kind, { location: { lat: 41.01, lng: 29.02 } });
      await h.signals.accept([s]);
      await run(5);
      const all = await events.all();
      expect(all).toHaveLength(1);
      expect(all[0]).toMatchObject({ type: kind, state: 'OPERATOR_QUEUE', priority: 1, location: { lat: 41.01 } });
      expect(await dlqCount()).toBe(1);
      expect(await alerts()).toEqual([
        // H13: uyarı anahtarı kişiye göre; iki kişinin cihazı aynı anahtarı üretse de ikinci uyarı yutulmaz.
        { code: 'O-ALARM-DLQ', event_id: all[0]!.id, dedupe_key: `alarm-dlq:pp-1:${s.idempotencyKey}` },
      ]);
      expect(await noEvent()).toEqual([]);
      const [pub] = await h.rows<{ n: number }>(
        "SELECT count(*)::int AS n FROM event.outbox WHERE topic = 'supervisor.alert'",
      );
      expect(pub!.n).toBe(1);

      // DLQ satırı elle yeniden kuyruğa alınırsa: aynı sinyal, aynı olay, tek uyarı.
      await h.pg.exec(
        'INSERT INTO event.outbox (topic, envelope) SELECT topic, envelope FROM event.outbox_dlq; DELETE FROM event.outbox_dlq',
      );
      await run(6);
      expect(await events.all()).toHaveLength(1);
      expect(await alerts()).toHaveLength(1);
    },
  );

  it('rutin sinyal DLQ’ya düşünce olay açılmaz', async () => {
    const events = brokenDecision();
    await h.signals.accept([sig('HEARTBEAT')]);
    await run(5);
    expect(await dlqCount()).toBe(1);
    expect(await events.all()).toEqual([]);
    expect(await alerts()).toEqual([]);
  });

  it('T-113: işlenemeyen hareketsizlik DLQ’ya giderken amire kişiyle birlikte bildirilir; olayı varsa bildirilmez', async () => {
    const events = brokenDecision();
    const s = sig('INACTIVITY', { protectedPersonId: 'pp-still', value: 45 });
    await h.signals.accept([s]);
    await run(6);
    expect(await dlqCount()).toBe(1);
    expect(await events.all()).toEqual([]);
    const told = await noEvent();
    expect(told).toHaveLength(1);
    expect(told[0]).toMatchObject({ event_id: `signal:${s.idempotencyKey}`, protected_person_id: 'pp-still' });

    // Olay önceki denemede açılmış (teslim sonrası hata): operatör zaten görüyor.
    const known = sig('INACTIVITY', { protectedPersonId: 'pp-known', value: 45 });
    await (events as unknown as Creating).create('INACTIVITY', {
      protectedPersonId: 'pp-known',
      sourceId: known.idempotencyKey,
    });
    await h.signals.accept([known]);
    await run(6);
    expect(await dlqCount()).toBe(2);
    expect(await noEvent()).toHaveLength(1);
  });

  it('ham olay da açılamazsa satır elde kalır; uyarı kişiyi taşır ve yinelenir, olay açılınca gerçek olayla ikinci uyarı düşer', async () => {
    const events = brokenDecision();
    const inner = events as unknown as Creating;
    const create = inner.create.bind(events);
    inner.create = () => Promise.reject(new Error('olay tablosu yok'));
    const s = sig('SOS', { protectedPersonId: 'pp-lost' });
    await h.signals.accept([s]);
    await run(7);
    expect(await dlqCount()).toBe(0);
    expect(await alerts()).toEqual([]); // "olay elle açıldı" denmez: olay yok
    const first = await noEvent();
    expect(first.length).toBeGreaterThan(1);
    expect(first[0]).toMatchObject({ event_id: `signal:${s.idempotencyKey}`, protected_person_id: 'pp-lost' });
    const [pub] = await h.rows<{ payload: Record<string, unknown> }>(
      "SELECT envelope -> 'payload' AS payload FROM event.outbox WHERE topic = 'supervisor.alert' ORDER BY id LIMIT 1",
    );
    expect(pub!.payload).toMatchObject({ code: 'O-ALARM-NO-EVENT', protectedPersonId: 'pp-lost' });

    inner.create = create;
    await h.worker({ now: () => new Date(Date.now() + 24 * 3600_000) }).drain();
    const [ev] = await events.all();
    expect(ev).toMatchObject({ type: 'SOS', state: 'OPERATOR_QUEUE' });
    expect(await dlqCount()).toBe(1);
    expect(await alerts()).toEqual([
      { code: 'O-ALARM-DLQ', event_id: ev!.id, dedupe_key: `alarm-dlq:pp-lost:${s.idempotencyKey}` },
    ]);
  });

  it.each([
    ['kalıcı', () => new Error('kalıcı')],
    ['geçici', transient],
  ])(
    '%s hatada deneme sınırı ne kadar aşılırsa aşılsın olaysız DLQ yok; uyarı en çok 5 dakikada bir',
    async (_n, fail) => {
      for (const topic of ['signal.dead', 'signal.received'])
        h.bus.subscribe(topic, () => {
          throw fail();
        });
      await h.signals.accept([sig('SOS')]);
      let t = Date.now();
      for (let i = 0; i < 60; i++) {
        t += 60_000;
        await h.worker({ now: () => new Date(t), transientMaxAttempts: 5 }).drain();
      }
      expect(await dlqCount()).toBe(0);
      expect((await outboxRow())!.next_attempt_at.getTime()).toBe(t + 30_000);
      const n = (await noEvent()).length;
      expect(n).toBeGreaterThanOrEqual(10);
      expect(n).toBeLessThanOrEqual(13);
    },
  );

  it('signal.dead hata vermeden döner ama olay yoksa satır yine elde kalır', async () => {
    h.bus.subscribe('signal.received', () => {
      throw new Error('kalıcı');
    });
    await h.signals.accept([sig('FALL')]);
    await run(8);
    expect(await dlqCount()).toBe(0);
    expect((await noEvent()).length).toBeGreaterThan(0);
  });

  it('elde tutulan alarm kişinin sonraki alarmlarını ve sinyallerini bekletmez', async () => {
    const seen: string[] = [];
    let bad = '';
    h.bus.subscribe<Signal>('signal.received', (e) => {
      if (e.payload.idempotencyKey === bad) throw new Error('bozuk satır');
      seen.push(e.payload.kind);
    });
    const s = sig('SOS');
    bad = s.idempotencyKey;
    await h.signals.accept([s]);
    await run(6);
    await h.signals.accept([sig('FALL'), sig('HEARTBEAT')]);
    await h.worker().drain(); // elde tutulan satır geri çekilmede
    expect(seen).toEqual(['FALL', 'HEARTBEAT']);
    await h.signals.accept([sig('SOS')]);
    await run(1); // elde tutulan satır yine hata verirken
    expect(seen).toEqual(['FALL', 'HEARTBEAT', 'SOS']);
    expect(await dlqCount()).toBe(0);
  });

  it('uyarı yazılamazsa satır yine geri çekilir, başka kişinin alarmı işlenir', async () => {
    const seen: string[] = [];
    h.bus.subscribe<Signal>('signal.received', (e) => {
      if (e.payload.protectedPersonId === 'pp-1') throw new Error('kalıcı');
      seen.push(e.payload.protectedPersonId);
    });
    await h.signals.accept([sig('SOS')]);
    await run(4);
    await h.pg.exec('ALTER TABLE event.supervisor_alert RENAME TO supervisor_alert_x');
    try {
      await run(1);
      await h.signals.accept([sig('SOS', { protectedPersonId: 'pp-2' })]);
      await run(1);
    } finally {
      await h.pg.exec('ALTER TABLE event.supervisor_alert_x RENAME TO supervisor_alert');
    }
    expect(seen).toEqual(['pp-2']);
    expect(await dlqCount()).toBe(0);
  });
});
