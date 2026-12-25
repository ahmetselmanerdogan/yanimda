import type { KafkaEnvelope, Signal } from '@yanimda/contracts';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { bus } from '../src/common/bus';
import { InMemoryTimers } from '../src/common/timers/memory-timers';
import type { TimerKind } from '../src/common/timers/timers';
import { ChainService } from '../src/modules/chain/chain.service';
import { DispatchService } from '../src/modules/chain/dispatch.service';
import { loadProcedures } from '../src/modules/chain/procedures';
import type { EventService } from '../src/modules/event/event.service';
import { createHarness, type Harness, sig } from './support/harness';

/**
 * T-113 denetim 2, 4, 5, 6: zamanlayıcı işi iki kez, erken ya da hiç çalışmasa da sonuç aynı; Redis olay satırının
 * kilidi altında beklenmez.
 */
const OP = 'op-1';
const PERSON = '01960000-0000-7000-8000-0000000000e1';
const MIN = 60_000;
const HOUR = 60 * MIN;
/** Saatin çıkarıldığı an gündüz olmalı: gece penceresinde (23.00 sonrası) OFF_BODY olay üretmez. */
const DAY = '2026-11-08T11:00:00Z'; // 14:00 İstanbul
let h: Harness;
let timers: ProbeTimers;
let events: EventService;
let chain: ChainService;
let dispatch: DispatchService;

/** Kurulum sırasında veritabanı boşta mı? PGlite tek bağlantıdır: açık transaction varken ikinci sorgu bekler. */
class ProbeTimers extends InMemoryTimers {
  readonly insideTx: string[] = [];
  readonly data = new Map<string, Record<string, unknown> | undefined>();
  probe = false;
  override async schedule(id: string, kind: TimerKind, ms: number, data?: Record<string, unknown>) {
    this.data.set(kind, data);
    if (this.probe) {
      const free = h.rows('SELECT 1').then(() => true);
      if (!(await Promise.race([free, new Promise((r) => setTimeout(() => r(false), 150))]))) this.insideTx.push(kind);
    }
    await super.schedule(id, kind, ms, data);
  }
}

beforeAll(async () => {
  h = await createHarness();
});
beforeEach(async () => {
  await h.reset();
  timers = new ProbeTimers();
  events = h.events(timers);
  chain = new ChainService(h.db, events, loadProcedures('TR'));
  dispatch = new DispatchService(h.db, h.outbox, timers);
});
afterAll(async () => {
  await h.close();
});

const deliver = (s: ReturnType<typeof sig>) =>
  bus.deliver<Signal>('signal.received', { payload: s } as unknown as KafkaEnvelope<Signal>);
const audits = async (action: string, id: string) =>
  (await h.rows('SELECT 1 FROM audit.log WHERE action = $1 AND entity_id = $2', [action, id])).length;
const alertCodes = async (id: string) =>
  (
    await h.rows<{ code: string }>(
      `SELECT envelope #>> '{payload,code}' AS code FROM event.outbox
       WHERE topic = 'supervisor.alert' AND envelope #>> '{payload,eventId}' = $1 ORDER BY id`,
      [id],
    )
  ).map((r) => r.code);
const learning = () =>
  h.pg.query(
    `INSERT INTO profile.protected_person (id, display_name, timezone, learning_mode_until)
     VALUES ($1, 'Test Kişi', 'Europe/Istanbul', now() + interval '10 days')`,
    [PERSON],
  );
const screener = () => {
  let fresh = true;
  events.useScreener({
    prepare: async () => {
      const r = fresh ? { timeoutSec: 120, fresh: true } : null; // olay başına bir ön eleme
      fresh = false;
      return r;
    },
    dial: async () => undefined,
    finish: async () => true,
    abort: async () => undefined,
    hangup: async () => undefined,
  });
};

describe('bekleme işleri iki kez çalışırsa', () => {
  it('silent-ask-expire: ikinci çalışma yeni soruyu uzatmaz, erken yükseltmez', async () => {
    await learning();
    await deliver(sig('INACTIVITY', { protectedPersonId: PERSON, value: 45 }));
    const [ev] = await events.all();
    const data = timers.data.get('silent-ask-expire');
    await timers.fire(ev!.id, 'silent-ask-expire');
    const until = (await events.get(ev!.id)).devicePromptUntil;
    expect(until).not.toBe(ev!.devicePromptUntil);
    await timers.fire(ev!.id, 'silent-ask-expire', data); // yerel yedek: aynı iş
    expect(await events.get(ev!.id)).toMatchObject({ state: 'DEVICE_PROMPT', devicePromptUntil: until });
    expect(await audits('event.prompt_repeated', ev!.id)).toBe(1);
    await timers.fire(ev!.id, 'learning-ask-expire'); // yeni sorunun kendi işi
    expect((await events.get(ev!.id)).state).toBe('OPERATOR_QUEUE');
  });

  it('watch-off-operator: kişi "iyiyim" dedi, bekleme uzadı; eski iş olayı erken operatöre düşürmez', async () => {
    screener();
    await deliver(sig('OFF_BODY', { occurredAt: DAY }));
    const [ev] = await events.all();
    const data = timers.data.get('watch-off-operator');
    await timers.fire(ev!.id, 'watch-off-operator');
    await timers.fire(ev!.id, 'watch-off-operator', data);
    expect((await events.get(ev!.id)).state).toBe('DEVICE_PROMPT');
    await events.resolveScreening(ev!.id, { status: 'OK', input: '1' });
    const until = (await events.get(ev!.id)).devicePromptUntil;
    await timers.fire(ev!.id, 'watch-off-operator', data);
    expect(await events.get(ev!.id)).toMatchObject({ state: 'DEVICE_PROMPT', devicePromptUntil: until });
    await timers.schedule(ev!.id, 'watch-off-operator', HOUR, timers.data.get('watch-off-operator'));
    await timers.fire(ev!.id, 'watch-off-operator'); // uzayan beklemenin kendi işi
    expect((await events.get(ev!.id)).state).toBe('OPERATOR_QUEUE');
  });

  it('bitiş anı taşımayan iş (önceki sürüm) eskisi gibi yükseltir', async () => {
    await deliver(sig('FALL'));
    const [ev] = await events.all();
    await timers.cancel(ev!.id, 'prompt-expire');
    await timers.fire(ev!.id, 'prompt-expire');
    expect((await events.get(ev!.id)).state).toBe('OPERATOR_QUEUE');
  });
});

/** SOS → 112 arandı; süreç satırı açılmadan. */
async function toDispatch(person = PERSON) {
  await deliver(sig('SOS', { protectedPersonId: person }));
  const ev = (await events.all()).find((e) => e.protectedPersonId === person)!;
  await chain.claim(ev.id, OP);
  await chain.escalate112(ev.id, OP, { reason: 'sessiz hat' });
  const run = (await chain.get(ev.id)).chain!;
  await chain.stepResult(ev.id, run.steps.find((s) => s.kind === 'CALL_112' && !s.result)!.n, OP, {
    result: 'REACHED',
  });
  return ev.id;
}

describe('112 takibi (dispatch-check)', () => {
  const check = (id: string, at: number) => dispatch.check({ eventId: id, kind: 'dispatch-check' }, new Date(at));

  it.each(['NOTIFIED', 'ON_SCENE'] as const)('%s: erken ya da ikinci çalışma sayacı artırmaz', async (stage) => {
    const id = await toDispatch();
    const t0 = Date.now();
    await dispatch.open(id, OP, new Date(t0));
    if (stage === 'ON_SCENE') await dispatch.update(id, { kind: 'OPERATOR', id: OP }, { status: 'ON_SCENE' });
    const gap = stage === 'ON_SCENE' ? 60 : 15;
    const code = stage === 'ON_SCENE' ? 'O-DISPATCH-OPEN' : 'O-DISPATCH-REMIND';
    await timers.cancel(id, 'dispatch-check');
    await check(id, t0 + (gap - 5) * MIN); // erken
    expect([(await dispatch.get(id))!.checks, await alertCodes(id)]).toEqual([0, []]);
    expect(timers.delayOf(`${id}.dispatch-check`)! / MIN).toBeCloseTo(5, -1); // kalan süreye yeniden kuruldu
    await check(id, t0 + (gap + 1) * MIN);
    await check(id, t0 + (gap + 1) * MIN + 15_000); // öbür kopyanın yedeği
    expect([(await dispatch.get(id))!.checks, await alertCodes(id)]).toEqual([1, [code]]);
  });

  it('süreç satırı hiç açılmamış 112 olayı taramada açılır; test olayı ve açık süreç değişmez', async () => {
    const id = await toDispatch(); // olay yayını DLQ'ya düştü: open() hiç çağrılmadı
    expect(await dispatch.get(id)).toBeNull();
    await dispatch.recover();
    const [t] = await h.rows<{ at: Date }>(
      "SELECT at FROM event.transition WHERE event_id = $1 AND to_state = 'DISPATCH'",
      [id],
    );
    expect(await dispatch.get(id)).toMatchObject({
      status: 'NOTIFIED',
      notifiedBy: OP,
      notifiedAt: new Date(t!.at).toISOString(),
    });
    expect(timers.pendingIds()).toContain(`${id}.dispatch-check`);
    expect(await dispatch.openMissing()).toBe(0);
    const test = await toDispatch('01960000-0000-7000-8000-0000000000e2');
    await h.pg.query('UPDATE event.event SET is_test = true WHERE id = $1', [test]);
    expect(await dispatch.openMissing()).toBe(0);
  });
});

describe('takip araması (follow-up) işi kaybolursa', () => {
  const followUps = async () => (await events.all()).filter((e) => e.type === 'FOLLOW_UP');
  const closed = async (hours: number) => {
    await deliver(sig('SOS'));
    const ev = (await events.all()).find((e) => e.state !== 'CLOSED')!;
    await events.claim(ev.id, OP);
    await events.closeByOperator(ev.id, OP, 'EMERGENCY', '112', hours);
    await timers.cancel(ev.id, 'follow-up'); // Redis verisi silindi
    return ev.id;
  };
  const at = (ms: number) => new Date(Date.now() + ms);

  it('vadesi geçince tarama açar; yinelenen, eş zamanlı tarama ve geç gelen iş ikinciyi açmaz', async () => {
    const id = await closed(24);
    expect(await events.recoverFollowUps(at(23 * HOUR))).toBe(0);
    expect(await followUps()).toHaveLength(0);
    await Promise.all([events.recoverFollowUps(at(25 * HOUR)), events.recoverFollowUps(at(25 * HOUR))]);
    await events.recoverFollowUps(at(25 * HOUR));
    await timers.fire(id, 'follow-up');
    const fu = await followUps();
    expect(fu.map((e) => [e.state, e.priority, e.sourceSignalIds])).toEqual([
      ['OPERATOR_QUEUE', 4, [`follow-up:${id}`]],
    ]);
    // Takip kapandıktan sonra da yeniden açılmaz.
    await events.claim(fu[0]!.id, OP);
    await events.closeByOperator(fu[0]!.id, OP, 'OK', 'iyi');
    expect(await events.recoverFollowUps(at(26 * HOUR))).toBe(0);
    expect(await followUps()).toHaveLength(1);
  });

  it('günler önce unutulmuş plan (T-113 öncesi) ve test olayı açılmaz', async () => {
    const id = await closed(24);
    expect(await events.recoverFollowUps(at((24 + 73) * HOUR))).toBe(0);
    await h.pg.query('UPDATE event.event SET is_test = true WHERE id = $1', [id]);
    expect(await events.recoverFollowUps(at(25 * HOUR))).toBe(0);
  });

  it('sorgu kapanan olaylardan başlar, denetim kaydını baştan sona taramaz', async () => {
    await h.pg.exec(`
      INSERT INTO audit.log (actor_kind, action, entity_type, entity_id, data)
      SELECT 'SYSTEM', 'event.transition', 'event', gen_random_uuid()::text, '{}' FROM generate_series(1, 20000);
      ANALYZE audit.log;`);
    const { overdueFollowUpsSql } = await import('../src/modules/event/event.repository');
    const { sql } = await import('drizzle-orm');
    const r = (await h.db.execute(sql`EXPLAIN ${overdueFollowUpsSql(new Date())}`)) as unknown as {
      rows: { 'QUERY PLAN': string }[];
    };
    expect(r.rows.map((x) => x['QUERY PLAN']).join('\n')).not.toMatch(/Seq Scan on log/);
  });
});

describe('saat hatırlatması (watch-off-remind) işi kaybolursa', () => {
  const sent = async () =>
    (await h.rows("SELECT 1 FROM event.outbox WHERE envelope #>> '{payload,code}' = 'P-WATCH-OFF-2H'")).length;

  it('vakti geçince tarama bir kez hatırlatır; geç gelen iş ikinciyi göndermez, kapanan olaya hatırlatılmaz', async () => {
    await deliver(sig('OFF_BODY', { occurredAt: DAY }));
    const [ev] = await events.all();
    await timers.cancel(ev!.id, 'watch-off-remind');
    const at = (min: number) => new Date(Date.now() + min * MIN);
    expect(await events.recoverWatchReminders(at(119))).toBe(0);
    expect(await events.recoverWatchReminders(at(123))).toBe(1);
    expect(await events.recoverWatchReminders(at(124))).toBe(0);
    await timers.fire(ev!.id, 'watch-off-remind');
    expect(await sent()).toBe(1);

    await h.reset();
    events = h.events(timers);
    await deliver(sig('OFF_BODY', { occurredAt: DAY }));
    await deliver(sig('ON_BODY'));
    expect(await events.recoverWatchReminders(at(123))).toBe(0);
    expect(await sent()).toBe(0);
  });
});

describe('zamanlayıcı kurulumu commit’ten sonra', () => {
  it('düşme sorusu, saat bekleme, ön eleme, takip ve 112 takibi kurulurken transaction açık değildir', async () => {
    timers.probe = true;
    await deliver(sig('FALL', { protectedPersonId: 'pp-fall' }));
    await deliver(sig('OFF_BODY', { protectedPersonId: 'pp-off', occurredAt: DAY }));
    await learning();
    await deliver(sig('INACTIVITY', { protectedPersonId: PERSON, value: 45 }));
    const by = async (p: string) => (await events.all()).find((e) => e.protectedPersonId === p)!.id;
    await timers.fire(await by(PERSON), 'silent-ask-expire');
    screener();
    await timers.fire(await by('pp-off'), 'watch-off-operator');
    await events.resolveScreening(await by('pp-off'), { status: 'OK', input: '1' });
    const id = await toDispatch('01960000-0000-7000-8000-0000000000e3');
    await dispatch.open(id, OP);
    await dispatch.open(id, OP); // outbox tekrarı
    await chain.close(id, OP, { outcome: 'EMERGENCY', followUpAfterHours: 24 });
    expect([...timers.data.keys()].sort()).toEqual(
      [
        'dispatch-check',
        'follow-up',
        'learning-ask-expire',
        'prompt-expire',
        'silent-ask-expire',
        'voice-screen-expire',
        'watch-off-operator',
        'watch-off-remind',
      ].sort(),
    );
    expect(timers.insideTx).toEqual([]);
  });

  it('commit ile kurulum arasında çöken sürecin sorusunu tarama yükseltir', async () => {
    timers.schedule = async () => undefined; // kurulum hiç olmadı
    await deliver(sig('FALL'));
    await h.pg.query("UPDATE event.event SET device_prompt_until = now() - interval '1 minute'");
    expect(await events.recoverOverdue()).toBe(1);
    expect((await events.all())[0]!.state).toBe('OPERATOR_QUEUE');
  });

  it('bekleme işlerinin iptali birlikte yapılır: yavaş Redis süreleri toplanmaz', async () => {
    await deliver(sig('FALL'));
    timers.cancel = () => new Promise((r) => setTimeout(r, 150));
    const t0 = Date.now();
    await deliver(sig('CANCEL'));
    expect(Date.now() - t0).toBeLessThan(450); // sıralı olsaydı 6 × 150
  });
});
