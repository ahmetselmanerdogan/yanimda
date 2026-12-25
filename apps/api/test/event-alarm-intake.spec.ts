import type { KafkaEnvelope, Signal } from '@yanimda/contracts';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { signalSideEffectErrors } from '../src/common/alarm-metrics';
import { bus } from '../src/common/bus';
import { InMemoryTimers } from '../src/common/timers/memory-timers';
import { ChainService } from '../src/modules/chain/chain.service';
import { loadProcedures } from '../src/modules/chain/procedures';
import { clockLagSql } from '../src/modules/event/event.repository';
import type { EventService } from '../src/modules/event/event.service';
import { createHarness, type Harness, sig } from './support/harness';

/**
 * T-102 alarm girişi: yan iş hatası alarmı düşürmez, işlenemeyen alarm ham olay olur, koruma kapalıyken yalnız pasif
 * izleme susar, geç ulaşan alarm ve cevap operatöre görünür, sahipsiz acil olay kuyruğa döner.
 */
const PERSON = '00000000-0000-4000-8000-0000000000a1';
const OP = 'op-1';
const OP2 = 'op-2';
let h: Harness;
let timers: InMemoryTimers;
let events: EventService;
let chain: ChainService;
const proc = loadProcedures('TR');

beforeAll(async () => {
  h = await createHarness();
});
beforeEach(async () => {
  await h.reset();
  vi.restoreAllMocks();
  timers = new InMemoryTimers();
  events = h.events(timers);
  chain = new ChainService(h.db, events, proc);
});
afterAll(async () => {
  await h.close();
});

interface Internals {
  protection: { applySignal(s: Signal): Promise<unknown>; settingsOf(p: string): Promise<unknown> };
  fuseLocation(s: Signal): Promise<void>;
  onCoverageUpdate(u: unknown): Promise<void>;
  recordPromptAnswer(s: Signal): Promise<boolean>;
  repo: { clockLagMs(s: Signal): Promise<number | null> };
  create(type: string, s: Record<string, unknown>): Promise<boolean>;
  closeCoverageGap(person: string): Promise<void>;
  closeHeldEvents(person: string): Promise<void>;
}
const inner = () => events as unknown as Internals;
const boom = () => Promise.reject(new Error('Failed query: params: 41.01,29.02'));
const deliver = (s: ReturnType<typeof sig>) =>
  bus.deliver<Signal>('signal.received', { payload: s } as unknown as KafkaEnvelope<Signal>);
const recomputes = () =>
  h.rows<{ steps: string[]; pkey: string }>(
    "SELECT envelope #> '{payload,steps}' AS steps, pkey FROM event.outbox WHERE topic = 'coverage.recompute' ORDER BY id",
  );
const audits = (action: string, entity?: string) =>
  h.rows<{ entity_id: string; data: Record<string, unknown> }>(
    'SELECT entity_id, data FROM audit.log WHERE action = $1 AND ($2::text IS NULL OR entity_id = $2) ORDER BY id',
    [action, entity ?? null],
  );
const alerts = (code: string) =>
  h.rows<{ event_id: string; dedupe_key: string; at: Date }>(
    'SELECT event_id, dedupe_key, at FROM event.supervisor_alert WHERE code = $1 ORDER BY at, id',
    [code],
  );
const errorCount = async (step: string) =>
  (await signalSideEffectErrors.get()).values.find((v) => v.labels.step === step)?.value ?? 0;

/** Kişi + abonelik satırı. SUSPENDED = ödeme bekleme süresi dolmuş (PAST_DUE + graceUntil geçmiş). */
async function person(status: 'ACTIVE' | 'SUSPENDED' | 'CANCELED') {
  await h.pg.query(
    "INSERT INTO profile.protected_person (id, display_name, timezone) VALUES ($1, 'Ayşe Yılmaz', 'Europe/Istanbul')",
    [PERSON],
  );
  await h.pg.query(
    `INSERT INTO profile.subscription (id, protected_person_id, plan, status, started_at, past_due_since, grace_until)
     VALUES (gen_random_uuid(), $1, 'STANDARD', $2, now() - interval '90 days',
             now() - interval '8 days', now() - interval '1 day')`,
    [PERSON, status === 'SUSPENDED' ? 'PAST_DUE' : status],
  );
}

describe('yan iş hatası alarmı düşürmez (sistem-9)', () => {
  it('applySignal hata verirken SOS kuyruğa düşer; sayaç, PII’siz denetim ve yeniden hesap satırı yazılır', async () => {
    const before = await errorCount('applySignal');
    vi.spyOn(inner().protection, 'applySignal').mockImplementation(boom);
    const s = sig('SOS');
    await h.signals.accept([s]);
    await h.worker().drain();
    expect((await events.all()).map((e) => [e.type, e.state, e.priority])).toEqual([['SOS', 'OPERATOR_QUEUE', 1]]);
    expect((await errorCount('applySignal')) - before).toBeGreaterThanOrEqual(1);
    const [a] = await audits('signal.side_effect_failed', s.idempotencyKey);
    expect(a!.data).toMatchObject({ step: 'applySignal', kind: 'SOS' });
    expect(JSON.stringify(a!.data)).not.toContain('41.01');
    // Yeniden hesap kendi sıra anahtarında: kişinin sonraki sinyallerini bekletmez.
    expect((await recomputes())[0]).toMatchObject({ steps: ['applySignal'], pkey: 'recompute:pp-1' });
    const [row] = await h.rows<{ n: number }>(
      "SELECT count(*)::int AS n FROM event.outbox WHERE topic = 'signal.received' AND processed_at IS NULL",
    );
    expect(row!.n).toBe(0);
  });

  it('kapsama, soru cevabı ve ayarlar birlikte bozukken SOS, FALL ve INACTIVITY yine olay açar', async () => {
    vi.spyOn(inner().protection, 'applySignal').mockImplementation(boom);
    vi.spyOn(inner().protection, 'settingsOf').mockImplementation(boom);
    vi.spyOn(inner(), 'recordPromptAnswer').mockImplementation(boom);
    await deliver(sig('SOS', { protectedPersonId: 'pp-s' }));
    await deliver(sig('FALL', { protectedPersonId: 'pp-f' }));
    await deliver(sig('INACTIVITY', { protectedPersonId: 'pp-i', value: 45 }));
    expect((await events.all()).map((e) => [e.type, e.state]).sort()).toEqual([
      ['FALL', 'DEVICE_PROMPT'],
      ['INACTIVITY', 'DEVICE_PROMPT'],
      ['SOS', 'OPERATOR_QUEUE'],
    ]);
    // Süre okunamadı: düşme sorusu kural varsayılanıyla sorulur.
    const fall = (await events.all()).find((e) => e.type === 'FALL')!;
    expect(timers.delayOf(`${fall.id}.prompt-expire`)).toBe(60_000);
  });

  it('applySignal hata verirken alarmı açan cihazın "İyiyim"i yine geçerli, bilinmeyen cihazınki değil', async () => {
    await deliver(sig('FALL', { deviceId: 'saat-1' }));
    vi.spyOn(inner().protection, 'applySignal').mockImplementation(boom);
    await deliver(sig('CANCEL', { deviceId: 'yabanci' }));
    expect((await events.all())[0]!.state).toBe('DEVICE_PROMPT');
    await deliver(sig('CANCEL', { deviceId: 'saat-1' }));
    expect((await events.all())[0]!.state).toBe('CLOSED');
  });

  it('fuseLocation hata verirken olay yaşar, yeniden hesap satırı oluşur ve düzelince konum işlenir', async () => {
    const spy = vi.spyOn(inner(), 'fuseLocation').mockImplementation(boom);
    // Olay zaten açık: konum yalnız fuseLocation ile güncellenir.
    await h.signals.accept([sig('SOS')]);
    await h.worker().drain();
    const at = new Date().toISOString();
    await h.signals.accept([sig('SOS', { occurredAt: at, location: { lat: 41.01, lng: 29.02, source: 'GPS' } })]);
    await h.worker().drainCore();
    const [ev] = await events.all();
    expect(ev).toMatchObject({ type: 'SOS', state: 'OPERATOR_QUEUE' });
    expect(ev!.location).toBeUndefined();
    expect((await recomputes()).map((r) => r.steps)).toEqual([['fuseLocation']]);
    spy.mockRestore();
    await h.worker({ now: () => new Date(Date.now() + 600_000) }).drain();
    expect((await events.get(ev!.id)).location).toMatchObject({ lat: 41.01 });
  });

  it('onCoverageUpdate hata verirse alarm işlenmiş sayılır; kapsama etkisi yeniden hesapta uygulanır', async () => {
    const spy = vi.spyOn(inner(), 'onCoverageUpdate').mockImplementation(boom);
    await h.signals.accept([sig('SOS')]);
    await h.worker().drainCore();
    expect(await events.all()).toHaveLength(1);
    expect((await recomputes()).map((r) => r.steps)).toEqual([['onCoverageUpdate']]);
    spy.mockRestore();
    const again = vi.spyOn(inner(), 'onCoverageUpdate');
    await h.worker({ now: () => new Date(Date.now() + 600_000) }).drain();
    expect(again).toHaveBeenCalled();
    const [u] = again.mock.calls[0] as [{ at: unknown; protectedPersonId: string }];
    expect(u.at).toBeInstanceOf(Date);
    expect(u.protectedPersonId).toBe('pp-1');
  });

  it('rutin sinyalde applySignal hatası eskisi gibi yeniden denenir (yutulmaz)', async () => {
    vi.spyOn(inner().protection, 'applySignal').mockImplementation(boom);
    await expect(deliver(sig('HEARTBEAT'))).rejects.toThrow();
  });

  it('veritabanı alarm anında da yoksa hata fırlatılır (işçi satırı elinde tutar)', async () => {
    vi.spyOn(inner(), 'create').mockImplementation(boom);
    await expect(deliver(sig('SOS'))).rejects.toThrow();
  });
});

describe('ham olay (raiseRaw / raiseInbound)', () => {
  it('kapsama ve ayar okumadan P1 kuyruk; aynı kaynak ikinci kez yeni olay açmaz', async () => {
    vi.spyOn(inner().protection, 'settingsOf').mockImplementation(boom);
    const apply = vi.spyOn(inner().protection, 'applySignal');
    const a = await events.raiseRaw('pp-raw', 'FALL', 'k1', 'işlenemeyen alarm');
    const b = await events.raiseRaw('pp-raw', 'FALL', 'k1', 'işlenemeyen alarm');
    expect(a.created).toBe(true);
    expect(b).toEqual({ eventId: a.eventId, created: false });
    expect(await events.get(a.eventId)).toMatchObject({ type: 'FALL', state: 'OPERATOR_QUEUE', priority: 1 });
    expect(apply).not.toHaveBeenCalled();
  });

  it('kişinin sorudaki düşmesi varken ham düşme / gelen arama soruyu keser', async () => {
    await deliver(sig('FALL', { protectedPersonId: 'pp-q' }));
    const [ev] = await events.all();
    const r = await events.raiseInbound('pp-q', 'inbound:1', 'gelen arama');
    expect(r).toEqual({ eventId: ev!.id, created: false });
    expect(await events.get(ev!.id)).toMatchObject({ type: 'FALL', state: 'OPERATOR_QUEUE', priority: 1 });
    expect(timers.pendingIds()).toEqual([]);
    await deliver(sig('FALL', { protectedPersonId: 'pp-q2' }));
    await events.raiseRaw('pp-q2', 'FALL', 'k2', 'işlenemeyen alarm');
    const second = (await events.all()).find((e) => e.protectedPersonId === 'pp-q2')!;
    expect(second.state).toBe('OPERATOR_QUEUE');
  });
});

describe('abonelik çizgisi (docs/decisions/2026-12-25-koruma-cizgisi.md)', () => {
  const passive = ['WATCH_OFF', 'CONNECTION_LOST', 'COVERAGE_GAP', 'WELFARE_CHECK', 'INACTIVITY', 'HEART_ANOMALY'];

  it.each(['SUSPENDED', 'CANCELED'] as const)('%s: SOS, düşme ve gelen arama açılır', async (status) => {
    await person(status);
    await deliver(sig('SOS', { protectedPersonId: PERSON }));
    const [sos] = await events.all();
    expect(sos).toMatchObject({ type: 'SOS', state: 'OPERATOR_QUEUE' });
    await h.pg.exec('DELETE FROM event.transition; DELETE FROM event.event');
    await deliver(sig('FALL', { protectedPersonId: PERSON }));
    expect((await events.all())[0]).toMatchObject({ type: 'FALL', state: 'DEVICE_PROMPT' });
    await h.pg.exec('DELETE FROM event.transition; DELETE FROM event.event');
    expect((await events.raiseInbound(PERSON, 'inbound:x', 'gelen arama')).created).toBe(true);
  });

  it.each(['SUSPENDED', 'CANCELED'] as const)(
    '%s: pasif olaylar açılmaz, atlama bir kez denetlenir',
    async (status) => {
      await person(status);
      for (const type of passive) {
        const sourceId = `${status}:${type}`;
        expect(await inner().create(type, { protectedPersonId: PERSON, sourceId })).toBe(false);
        expect(await inner().create(type, { protectedPersonId: PERSON, sourceId })).toBe(false);
        expect((await audits('event.passive_skipped', sourceId)).map((a) => a.data)).toEqual([
          { type, reason: 'PROTECTION_OFF' },
        ]);
      }
      await deliver(sig('INACTIVITY', { protectedPersonId: PERSON }));
      await deliver(sig('OFF_BODY', { protectedPersonId: PERSON, occurredAt: '2026-11-10T09:00:00.000Z' }));
      expect(await events.raiseWelfare(PERSON, 'ALL_SILENT', `w:${status}`, new Date(0))).toBe(false);
      expect(
        await events.raiseCallback(PERSON, `wellness:${status}`, 'düzenli arama', { exclusive: true, passive: true }),
      ).toBe(false);
      expect(
        await events.raiseVital('SPO2_LOW', { protectedPersonId: PERSON, sourceId: `v:${status}`, note: 'x' }),
      ).toBe(null);
      expect(await events.all()).toEqual([]);
    },
  );

  it('kişinin istediği geri arama askıda da açılır; etkin abonelikte pasif olay açılır', async () => {
    await person('SUSPENDED');
    await deliver(sig('CALLBACK_REQUEST', { protectedPersonId: PERSON }));
    expect((await events.all()).map((e) => e.type)).toEqual(['CALLBACK']);
    await h.pg.exec(
      "DELETE FROM event.transition; DELETE FROM event.event; UPDATE profile.subscription SET status = 'ACTIVE'",
    );
    expect(await inner().create('WATCH_OFF', { protectedPersonId: PERSON, sourceId: 'w1' })).toBe(true);
  });
});

describe('gecikmiş alarm ve geç cevap', () => {
  it('signalAt cihazdaki basış anıdır; saat ileriyse null; kuyruk satırında da var', async () => {
    const pressed = new Date(Date.now() - 40 * 60_000).toISOString();
    await deliver(
      sig('SOS', { protectedPersonId: 'pp-late', occurredAt: pressed, receivedAt: new Date().toISOString() }),
    );
    const [ev] = await events.all();
    expect(ev!.signalAt).toBe(pressed);
    expect(Date.parse(ev!.createdAt) - Date.parse(ev!.signalAt!)).toBeGreaterThan(39 * 60_000);
    expect(await events.queueItem(ev!.id)).toMatchObject({ signalAt: pressed });
    const ahead = new Date(Date.now() + 5 * 60_000).toISOString();
    await deliver(
      sig('SOS', { protectedPersonId: 'pp-ahead', occurredAt: ahead, receivedAt: new Date().toISOString() }),
    );
    expect((await events.all()).find((e) => e.protectedPersonId === 'pp-ahead')!.signalAt).toBeNull();
  });

  /** Cihazın önceki gönderimleri: her biri `lagMin` dk gecikmeyle alınmış görünür (saat kayması). */
  const history = async (person: string, lagMin: number, n = 3) => {
    for (let i = 1; i <= n; i++)
      await h.pg.query(
        `INSERT INTO signal.signal (time, device_id, protected_person_id, kind, payload, idempotency_key, received_at)
         VALUES ($1, 'dev-1', $2, 'HEARTBEAT', '{}', $3, $4)`,
        [
          new Date(Date.now() - (i * 5 + lagMin) * 60_000),
          person,
          `hist:${person}:${i}`,
          new Date(Date.now() - i * 5 * 60_000),
        ],
      );
  };
  const minutesLate = async (person: string, occurredMinAgo: number) => {
    const now = Date.now();
    await deliver(
      sig('SOS', {
        protectedPersonId: person,
        occurredAt: new Date(now - occurredMinAgo * 60_000).toISOString(),
        receivedAt: new Date(now).toISOString(),
      }),
    );
    const at = (await events.all()).find((e) => e.protectedPersonId === person)!.signalAt;
    return at === null ? null : Math.round((now - Date.parse(at)) / 60_000);
  };

  it('cihaz saati geri: taze alarm gecikmiş görünmez, tamponda bekleyenin gerçek gecikmesi görünür', async () => {
    await history('pp-slow', 30);
    expect(await minutesLate('pp-slow', 30)).toBe(0);
    await history('pp-slow-late', 30);
    expect(await minutesLate('pp-slow-late', 50)).toBe(20);
  });

  it('cihaz saati ileri: tamponda bekleyen alarmın gecikmesi gizlenmez', async () => {
    await history('pp-fast', -30);
    expect(await minutesLate('pp-fast', 0)).toBe(30);
    await history('pp-fast-late', -30);
    expect(await minutesLate('pp-fast-late', -30)).toBe(0);
  });

  it('cihaz saati doğruysa (ya da geçmiş okunamıyorsa) gönderilen an olduğu gibi yazılır', async () => {
    await history('pp-ok', 0);
    expect(await minutesLate('pp-ok', 40)).toBe(40);
    vi.spyOn(inner().repo, 'clockLagMs').mockImplementation(boom);
    expect(await minutesLate('pp-err', 40)).toBe(40);
  });

  it.each([
    ['hiç yanıt vermiyor', () => new Promise<number | null>(() => undefined)],
    ['hata veriyor', boom],
  ])('saat sapması sorgusu %s → SOS yine hemen açılır, gecikmiş anın kuşkulu olduğu yazılır', async (_ad, lag) => {
    vi.spyOn(inner().repo, 'clockLagMs').mockImplementation(lag);
    const started = Date.now();
    expect(await minutesLate('pp-1', 40)).toBe(40);
    expect(Date.now() - started).toBeLessThan(3000);
    expect((await events.all())[0]).toMatchObject({
      type: 'SOS',
      state: 'OPERATOR_QUEUE',
      priority: 1,
      notes: [{ code: 'O-NOTE-CLOCK-UNSURE' }],
    });
  });

  it('50.000 sinyallik cihaz geçmişinde sapma sorgusu dizinden okur', async () => {
    await h.pg.exec(`
      INSERT INTO signal.signal (time, device_id, protected_person_id, kind, payload, idempotency_key, received_at)
      SELECT t, 'dev-1', 'pp-uzun', 'HEARTBEAT', '{}', 'uzun:' || i, t + interval '1 second'
      FROM (SELECT i, now() - make_interval(mins => i) AS t FROM generate_series(1, 50000) i) x;
      ANALYZE signal.signal;`);
    const s = sig('SOS', { protectedPersonId: 'pp-uzun', receivedAt: new Date().toISOString() }) as unknown as Signal;
    const r = (await h.db.execute(sql`EXPLAIN ${clockLagSql(s)}`)) as unknown as { rows: { 'QUERY PLAN': string }[] };
    const plan = r.rows.map((x) => x['QUERY PLAN']).join('\n');
    expect(plan).toContain('signal_person_time');
    expect(plan).not.toContain('Seq Scan');
    expect(await minutesLate('pp-uzun', 0)).toBe(0);
  });

  it('alarm olmayan olay SOS’a yükselince signalAt SOS’un basış anı olur', async () => {
    await deliver(sig('CALLBACK_REQUEST'));
    const pressed = new Date(Date.now() - 1000).toISOString();
    await deliver(sig('SOS', { occurredAt: pressed }));
    expect((await events.all())[0]).toMatchObject({ type: 'SOS', signalAt: pressed });
  });

  it('kuyruğa düştükten sonra gelen "İyiyim" olayı kapatmaz: denetime yazılır, olaya bir not düşer', async () => {
    const fall = sig('FALL');
    await deliver(fall);
    const [ev] = await events.all();
    await timers.fire(ev!.id, 'prompt-expire');
    await deliver(sig('CANCEL', { payload: { sourceSignalId: fall.idempotencyKey } }));
    await deliver(sig('OK'));
    const after = await events.get(ev!.id);
    expect(after.state).toBe('OPERATOR_QUEUE');
    expect(after.notes).toEqual([{ code: 'O-NOTE-LATE-OK', at: expect.any(String) }]);
    expect(await audits('event.late_answer', ev!.id)).toHaveLength(2);
    // Başka düşmenin cevabı not düşürmez.
    await deliver(sig('CANCEL', { payload: { sourceSignalId: 'baska' } }));
    expect((await audits('event.answer_ignored', ev!.id)).map((a) => a.data.reason)).toEqual(['OTHER_EVENT']);
  });
});

describe('cihazın kendi sorusu (S-A-006, S-A-033)', () => {
  it('ilk düşme sunucuya ulaşmadıysa cevapsız düşme doğrudan kuyruğa düşer', async () => {
    await deliver(sig('FALL', { payload: { unconfirmed: true, sourceSignalId: 'ulasmayan' } }));
    expect((await events.all())[0]).toMatchObject({ type: 'FALL', state: 'OPERATOR_QUEUE' });
  });

  it('çevrimdışı beklemiş düşme + cevapsız düşme birlikte gelince 60 sn yeniden beklenmez', async () => {
    const t0 = Date.now() - 40 * 60_000;
    const fall = sig('FALL', { occurredAt: new Date(t0).toISOString() });
    await deliver(fall);
    expect((await events.all())[0]!.state).toBe('DEVICE_PROMPT');
    await deliver(
      sig('FALL', {
        occurredAt: new Date(t0 + 60_000).toISOString(),
        payload: { unconfirmed: true, sourceSignalId: fall.idempotencyKey },
      }),
    );
    const all = await events.all();
    expect(all.map((e) => e.state)).toEqual(['OPERATOR_QUEUE']);
    expect(timers.pendingIds()).toEqual([]);
  });

  it('süre dolmadan gelen cevapsız düşme sunucunun sorusunu kesmez', async () => {
    const fall = sig('FALL');
    await deliver(fall);
    await deliver(sig('FALL', { payload: { unconfirmed: true, sourceSignalId: fall.idempotencyKey } }));
    expect((await events.all()).map((e) => e.state)).toEqual(['DEVICE_PROMPT']);
  });

  it('INACTIVITY unanswered: soru yok; ön eleme varsa ona, yoksa kuyruğa. Alan yoksa 120 sn soru', async () => {
    await deliver(sig('INACTIVITY', { protectedPersonId: 'pp-a', value: 45, payload: { unanswered: true } }));
    expect((await events.all())[0]!.state).toBe('OPERATOR_QUEUE');
    const dial = vi.fn(async () => undefined);
    events.useScreener({
      prepare: async () => ({ timeoutSec: 120, fresh: true }),
      dial,
      finish: async () => true,
      abort: async () => undefined,
      hangup: async () => undefined,
    });
    await deliver(sig('INACTIVITY', { protectedPersonId: 'pp-b', value: 45, payload: { unanswered: true } }));
    const b = (await events.all()).find((e) => e.protectedPersonId === 'pp-b')!;
    expect(b.state).toBe('DEVICE_PROMPT');
    expect(dial).toHaveBeenCalledWith(b.id);
    expect(timers.pendingIds()).toEqual([`${b.id}.voice-screen-expire`]);
    await deliver(sig('INACTIVITY', { protectedPersonId: 'pp-c', value: 45 }));
    const c = (await events.all()).find((e) => e.protectedPersonId === 'pp-c')!;
    expect(timers.delayOf(`${c.id}.silent-ask-expire`)).toBe(120_000);
  });
});

describe('sahipsiz acil olay', () => {
  const emergency = async (now = new Date()) => {
    await deliver(sig('SOS'));
    const [ev] = await events.all();
    await chain.claim(ev!.id, OP, now);
    await chain.stepResult(ev!.id, 1, OP, { result: 'REACHED', assessment: 'EMERGENCY' }, now);
    return ev!.id;
  };

  it('112 aranmadan kilidi dolan acil olay kuyruğun başına döner; üstlenen teyidi ve 112 adımını devralır', async () => {
    const t0 = new Date();
    const id = await emergency(t0);
    await deliver(sig('SOS', { protectedPersonId: 'pp-older' }));
    await h.pg.query("UPDATE event.event SET created_at = created_at - interval '1 hour' WHERE id <> $1", [id]);
    const later = new Date(t0.getTime() + 400_000);
    expect(await events.releaseExpiredLocks(later)).toBe(1);
    expect(await events.releaseExpiredLocks(later)).toBe(0);
    expect(await events.get(id)).toMatchObject({ state: 'OPERATOR_QUEUE', headOfQueue: true, operatorId: undefined });
    expect((await events.queue())[0]!.id).toBe(id);
    expect(await alerts('O-LOCK-LOST')).toHaveLength(1);
    const taken = await chain.claim(id, OP2, later);
    expect(taken.event).toMatchObject({ state: 'CONFIRMED_EMERGENCY', operatorId: OP2 });
    await expect(chain.close(id, OP2, { outcome: 'OK', note: 'iyi' }, later)).rejects.toMatchObject({ status: 409 });
    expect((await events.get(id)).state).toBe('CONFIRMED_EMERGENCY');
  });

  it('otomatik atanan acil olay kabul edilince teyitli duruma döner; cevapsız atama kuyruğa iade edilir', async () => {
    const t0 = new Date();
    const id = await emergency(t0);
    const later = new Date(t0.getTime() + 400_000);
    await events.releaseExpiredLocks(later);
    expect(await events.assignAuto(id, OP2, async () => true, later)).toBe(true);
    expect((await events.get(id)).state).toBe('OPERATOR_ASSIGNED');
    expect(await events.revokeAssignment(id, OP2, later)).toBe(true);
    expect((await events.queue())[0]).toMatchObject({ id, headOfQueue: true });
    await events.assignAuto(id, OP2, async () => true, later);
    expect((await chain.claim(id, OP2, later)).event.state).toBe('CONFIRMED_EMERGENCY');
  });

  it('kilidi olmayan acil olay da (amir bırakmış / eski sürüm) kuyruğa döner', async () => {
    const id = await emergency();
    await h.pg.query('UPDATE event.event SET lock_until = NULL WHERE id = $1', [id]);
    expect(await events.releaseExpiredLocks()).toBe(1);
    expect((await events.get(id)).state).toBe('OPERATOR_QUEUE');
    const again = await emergency2(id);
    expect(again.state).toBe('OPERATOR_QUEUE');
  });
  /** Amir acil olayı geri alırsa da operatörsüz beklemez. */
  const emergency2 = async (id: string) => {
    await chain.claim(id, OP2);
    return events.unclaim(id, 'sup-1');
  };

  it.each(['WATCH_OFF', 'COVERAGE_GAP', 'CONNECTION_LOST', 'CALLBACK'])(
    'acil teyitli %s kuyruğa dönünce sistem kapatmaz: saat takılsa, kapsama dönse, hastane modu ya da pencere dolsa da',
    async (type) => {
      const t0 = new Date();
      await inner().create(type, { protectedPersonId: 'pp-1', sourceId: `src-${type}` });
      const [ev] = await events.all();
      const id = ev!.id;
      if (ev!.state === 'DEVICE_PROMPT') await timers.fire(id, 'watch-off-operator');
      await chain.claim(id, OP, t0);
      await chain.stepResult(id, 1, OP, { result: 'REACHED', assessment: 'EMERGENCY' }, t0);
      const later = new Date(t0.getTime() + 400_000);
      expect(await events.releaseExpiredLocks(later)).toBe(1);
      // Üstlenme hedefi ve sıra artık P1: arkadaki SOS'lardan önce görülür.
      expect(await events.get(id)).toMatchObject({ type, state: 'OPERATOR_QUEUE', headOfQueue: true, priority: 1 });
      const [raised] = await audits('event.priority_raised', id);
      expect(raised!.data).toMatchObject({ to: 1, reason: 'EMERGENCY_CONFIRMED' });

      await deliver(sig('ON_BODY'));
      await deliver(sig('CHARGE_START'));
      await inner().closeCoverageGap('pp-1');
      await inner().closeHeldEvents('pp-1');
      expect(await events.closeBySystem(id, 'SUPPRESSED', 'düzenli arama penceresi doldu')).toBe(false);
      expect((await events.get(id)).state).toBe('OPERATOR_QUEUE');
      expect((await chain.claim(id, OP2, later)).event.state).toBe('CONFIRMED_EMERGENCY');
    },
  );

  it('acil teyidi olmayan kuyruktaki WATCH_OFF saat takılınca eskisi gibi kapanır', async () => {
    await inner().create('WATCH_OFF', { protectedPersonId: 'pp-1', sourceId: 'src-w' });
    const [ev] = await events.all();
    await timers.fire(ev!.id, 'watch-off-operator');
    await deliver(sig('ON_BODY'));
    expect(await events.get(ev!.id)).toMatchObject({ state: 'CLOSED', confirmedOutcome: 'OK' });
  });

  it('DISPATCH sahipsiz kaldıkça O-LOCK-LOST dakikada bir yinelenir; üstlenince durur', async () => {
    const t0 = new Date();
    const id = await emergency(t0);
    await h.pg.query("UPDATE event.event SET state = 'DISPATCH' WHERE id = $1", [id]);
    const at = (sec: number) => new Date(t0.getTime() + 400_000 + sec * 1000);
    for (const sec of [0, 30, 60, 90, 120]) await events.releaseExpiredLocks(at(sec));
    expect((await alerts('O-LOCK-LOST')).map((a) => (a.at.getTime() - at(0).getTime()) / 1000)).toEqual([0, 60, 120]);
    expect((await events.get(id)).state).toBe('DISPATCH');
    await chain.claim(id, OP2, at(130));
    await events.releaseExpiredLocks(at(200));
    expect(await alerts('O-LOCK-LOST')).toHaveLength(3);
  });
});

describe('kapanış denetimi', () => {
  const claimed = async (kind = 'SOS') => {
    await deliver(sig(kind));
    const [ev] = await events.all();
    if (ev!.state === 'DEVICE_PROMPT') await timers.fire(ev!.id, 'prompt-expire');
    await chain.claim(ev!.id, OP);
    return ev!.id;
  };

  it('gerçek P1 kişiyle konuşulmadan "iyi" kapanmaz: gerekçe ister; gerekçeyle kapanır ve amire kayıt düşer', async () => {
    const id = await claimed();
    for (const outcome of ['OK', 'FALSE_ALARM'])
      await expect(chain.close(id, OP, { outcome })).rejects.toMatchObject({
        status: 400,
        response: { code: 'O-ERR-CLOSE-REASON' },
      });
    await chain.close(id, OP, { outcome: 'OK', note: 'komşusu yanında, iyi' });
    expect((await events.get(id)).state).toBe('CLOSED');
    expect((await alerts('O-CLOSE-UNVERIFIED')).map((a) => a.event_id)).toEqual([id]);
    const [a] = await audits('event.closed_unverified', id);
    expect(a!.data).toEqual({ type: 'SOS', outcome: 'OK' }); // gerekçe metni denetime yazılmaz
  });

  it('kişiye ulaşıldıysa gerekçe istenmez, amire kayıt düşmez', async () => {
    const id = await claimed('FALL');
    await chain.stepResult(id, 1, OP, { result: 'REACHED', assessment: 'OK' });
    await chain.close(id, OP, { outcome: 'OK' });
    expect(await alerts('O-CLOSE-UNVERIFIED')).toEqual([]);
  });

  it('gerçek olay TEST sonucuyla kapanamaz (400)', async () => {
    const id = await claimed();
    await expect(chain.close(id, OP, { outcome: 'TEST', note: 'deneme' })).rejects.toMatchObject({
      status: 400,
      response: { code: 'O-ERR-CLOSE-NOT-TEST' },
    });
    expect((await events.get(id)).state).toBe('OPERATOR_ASSIGNED');
  });
});

describe('alarm–cevap birleşimleri (E5)', () => {
  it('SOS sonrası CANCEL iptal etmez', async () => {
    await deliver(sig('SOS'));
    await deliver(sig('CANCEL'));
    expect((await events.all()).map((e) => [e.type, e.state])).toEqual([['SOS', 'OPERATOR_QUEUE']]);
  });

  it('açık SOS varken TEST sinyali olayı teste çevirmez, önceliğini düşürmez', async () => {
    await deliver(sig('SOS'));
    await deliver(sig('TEST'));
    expect((await events.all()).map((e) => [e.type, e.isTest, e.priority])).toEqual([['SOS', false, 1]]);
  });

  it('şarjdaki saatten SOS P1 açar', async () => {
    await deliver(sig('CHARGE_START', { device: { charging: true, batteryPct: 40 } }));
    await deliver(sig('SOS', { device: { charging: true, onWrist: false } }));
    expect((await events.all()).map((e) => [e.type, e.state, e.priority])).toEqual([['SOS', 'OPERATOR_QUEUE', 1]]);
  });

  it('[CANCEL, FALL] ters sıra: önce gelen iptal sonraki düşmeyi yutmaz, soru sorulur', async () => {
    const fall = sig('FALL');
    const cancel = sig('CANCEL', { payload: { sourceSignalId: fall.idempotencyKey } });
    await h.signals.accept([cancel, fall]);
    await h.worker().drain();
    expect((await events.all()).map((e) => [e.type, e.state])).toEqual([['FALL', 'DEVICE_PROMPT']]);
  });
});

describe('T-113: çevrimdışı saat hareketsizliği ve kendi "İyiyim"ini birlikte getirdi', () => {
  const t0 = () => Date.now() - 30 * 60_000;
  /** Hareketsizlik `at` anında, cevap `after` ms sonra; ikisi de 30 dk sonra birlikte ulaşır. */
  async function together(after: number, answer: Record<string, unknown> = {}, kind = 'INACTIVITY') {
    const at = t0();
    const alarm = sig(kind, { value: 45, occurredAt: new Date(at).toISOString() });
    const ok = sig('OK', {
      occurredAt: new Date(at + after).toISOString(),
      payload: { sourceSignalId: alarm.idempotencyKey },
      ...answer,
    });
    await h.signals.accept([alarm, ok]);
    await h.worker().drain();
    return (await events.all())[0]!;
  }

  it('soru süresi (120 sn) + 2 dk içindeki kendi cevabı olayı kapatır', async () => {
    const ev = await together(90_000);
    expect(ev).toMatchObject({ state: 'CLOSED', cancelledByDeviceId: 'dev-1' });
    expect((await audits('event.answer_accepted', ev.id)).map((a) => a.data.reason)).toEqual(['OFFLINE_CANCEL']);
  });

  it.each([
    ['süre + 2 dk’dan sonra', 5 * 60_000, {}],
    ['alarmdan önce', -60_000, {}],
    ['kaynağı belirtilmemiş', 90_000, { payload: {} }],
    ['başka alarmın cevabı', 90_000, { payload: { sourceSignalId: 'baska' } }],
    ['başka cihazdan', 90_000, { deviceId: 'dev-2' }],
  ])('%s gelen cevap olayı kapatmaz', async (_ad, after, answer) => {
    const ev = await together(after, answer);
    expect(ev.state).toBe('DEVICE_PROMPT');
    expect(await audits('event.answer_ignored', ev.id)).toHaveLength(1);
  });

  it('SOS’a hiç uygulanmaz', async () => {
    expect(await together(90_000, {}, 'SOS')).toMatchObject({ type: 'SOS', state: 'OPERATOR_QUEUE' });
  });

  it('cevap olayı açan alarma ait olmalı: olaya sonradan eklenen hareketsizliğin cevabı kapatmaz', async () => {
    const at = t0();
    const first = sig('INACTIVITY', { value: 45, occurredAt: new Date(at - 60_000).toISOString() });
    const second = sig('INACTIVITY', { value: 46, occurredAt: new Date(at).toISOString() });
    const ok = sig('OK', {
      occurredAt: new Date(at + 60_000).toISOString(),
      payload: { sourceSignalId: second.idempotencyKey },
    });
    await h.signals.accept([first, second, ok]);
    await h.worker().drain();
    expect((await events.all()).map((e) => [e.state, e.sourceSignalIds.length])).toEqual([['DEVICE_PROMPT', 2]]);
  });
});
