import { randomUUID } from 'node:crypto';

import type { EventState, EventType } from '@yanimda/contracts';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { OP, World } from './g4-kurulum';

/** g4: açık olaya gelen yeni alarm, yükseltme, çift teslim, iki cihaz, aynı adres (S-B-080 … S-B-091). */
const w = new World();
beforeAll(() => w.open());
beforeEach(() => w.reset());
afterAll(() => w.close());

const ALARMS = ['SOS', 'FALL', 'INACTIVITY'] as const;
/** Konsolu uyaran güncellemeler: operatördeki olaya yeni alarm. */
const newAlarms = async (id: string) =>
  (await w.outbox('event.updated')).filter((p) => p.eventId === id && p.reason === 'NEW_ALARM').map((p) => p.alarm);
/** Alarm dışı ya da henüz sinyali olmayan türde kuyruktaki olay. */
async function queuedEvent(type: EventType, person: string = randomUUID()) {
  if (type === 'TEST') return w.queued('TEST', {}, person);
  await w.h.rows(
    `INSERT INTO event.event (id, protected_person_id, type, priority, state, source_signal_ids, escalated_at)
     VALUES (gen_random_uuid(), $1, $2, $3, 'OPERATOR_QUEUE', ARRAY[$4], now() - interval '5 minutes')`,
    [person, type, type === 'COVERAGE_GAP' || type === 'WATCH_OFF' ? 3 : 4, `g4:${randomUUID()}`],
  );
  return { id: (await w.openEvent(person)).id, person };
}

describe('S-B-080 zincir sürerken yeni alarm', () => {
  const STATES = ['OPERATOR_ASSIGNED', 'CONTACT_CHAIN', 'CONFIRMED_EMERGENCY', 'DISPATCH'] as const;
  it.each(STATES.flatMap((s) => ALARMS.map((a) => [s, a] as const)))(
    'S-B-080: %s + %s → aynı olay, konsol uyarılır, durum ve tür değişmez',
    async (state, alarm) => {
      const { id, person } = await w.inState('SOS', state);
      const s = await w.send(alarm, { protectedPersonId: person });
      expect(await w.eventsOf(person)).toMatchObject([{ id, type: 'SOS', state, priority: 1 }]);
      expect(await newAlarms(id)).toEqual([alarm]);
      const ev = await w.event(id);
      expect(ev.source_signal_ids).toContain(s.idempotencyKey);
      expect(ev.operator_id).toBe(OP);
    },
  );

  it.each([2, 10])('S-B-080: %i kez daha basılır → tek olay, her basış ayrı uyarı, aileye tek ilk haber', async (n) => {
    w.withNotify();
    const { id, person } = await w.inState('SOS', 'CONTACT_CHAIN', await w.familyPerson());
    const before = (await w.planned(id)).length;
    for (let i = 0; i < n; i++) await w.send('SOS', { protectedPersonId: person });
    expect(await w.eventsOf(person)).toHaveLength(1);
    expect(await newAlarms(id)).toHaveLength(n);
    expect((await w.event(id)).source_signal_ids).toHaveLength(n + 1);
    expect(await w.planned(id)).toHaveLength(before);
  });
});

describe('S-B-080 "yardım istedi" cevabı', () => {
  /** Süren otomatik aramada "yardım" sonucu (ön eleme servisi benzetilir). */
  const help = async (id: string) => {
    w.s.events.useScreener({
      prepare: async () => null,
      dial: async () => undefined,
      finish: async () => true,
      abort: async () => undefined,
      hangup: async () => undefined,
    });
    await w.s.events.resolveScreening(id, { status: 'HELP', input: 'DTMF' });
  };
  const helps = async (id: string) =>
    (await w.outbox('event.updated')).filter((p) => p.eventId === id && p.reason === 'HELP_ASKED');
  it.each(['SOS', 'INACTIVITY'])('S-B-080: %s olayında yardım istedi → konsola HELP_ASKED, P1', async (type) => {
    const { id } = await w.claimed(type);
    await help(id);
    expect(await helps(id)).toMatchObject([{ eventId: id, priority: 1 }]);
    await help(id);
    expect(await helps(id)).toHaveLength(1); // yinelenen cevap yeniden çalmaz
  });
});

describe('S-B-081 "iyi" teyitli olaya yeni alarm', () => {
  const FIRST: Record<(typeof ALARMS)[number], EventState> = {
    SOS: 'OPERATOR_QUEUE',
    FALL: 'DEVICE_PROMPT',
    INACTIVITY: 'DEVICE_PROMPT',
  };
  it.each((['CONFIRMED_OK', 'CANCELLED_BY_USER'] as const).flatMap((o) => ALARMS.map((a) => [o, a] as const)))(
    'S-B-081: %s + %s → eski olay sistemce kapanır, yeni olay kendi akışında',
    async (old, alarm) => {
      const { id, person } = await w.inState('SOS', 'CONFIRMED_OK');
      // CANCELLED_BY_USER normalde aynı işlemde kapanır; yarım kalmış satır benzetilir.
      if (old === 'CANCELLED_BY_USER') await w.h.rows(`UPDATE event.event SET state = $2 WHERE id = $1`, [id, old]);
      await w.send(alarm, { protectedPersonId: person });
      expect(await w.event(id)).toMatchObject({ state: 'CLOSED', confirmed_outcome: 'OK' });
      const fresh = await w.openEvent(person);
      expect(fresh).toMatchObject({ type: alarm, state: FIRST[alarm], priority: alarm === 'INACTIVITY' ? 2 : 1 });
      expect((await w.audit(id, 'event.superseded'))[0]).toMatchObject({
        actor_kind: 'SYSTEM',
        data: { by: fresh.id, alarm },
      });
      expect((await w.closeEvent(id, { outcome: 'OK' })).status).toBe(409);
      if (alarm === 'SOS') {
        await w.s.chain.claim(fresh.id, OP);
        expect((await w.escalate(fresh.id)).status).toBe(200); // yeni olayda 112 yolu açık
      }
    },
  );
});

describe("S-B-082 kuyruktaki SOS'a yeniden basılır", () => {
  /** `n`. basışa kadar; basışlar arası `gapSec` sn geçmiş sayılır. */
  async function repeated(n: number, gapSec: number) {
    const { id, person } = await w.queued('SOS');
    const row = async () =>
      ((await w.api<{ items: Record<string, unknown>[] }>('GET', '/queue')).body.items ?? []).find(
        (x) => x.eventId === id,
      )!;
    const before = await row();
    const updates = (await w.outbox('event.updated')).length;
    for (let i = 1; i < n; i++) {
      await w.h.rows(
        `UPDATE event.event SET created_at = created_at - make_interval(secs => $2),
           escalated_at = escalated_at - make_interval(secs => $2) WHERE id = $1`,
        [id, gapSec],
      );
      await w.send('SOS', { protectedPersonId: person });
    }
    return { id, person, before, after: await row(), updates: (await w.outbox('event.updated')).length - updates };
  }
  const CASES = [
    [2, 1],
    [3, 30],
    [10, 1],
    [2, 300],
  ] as const;

  it.each(CASES)(
    'S-B-082: %i basış, %i sn arayla → tek olay, bütün kaynaklar kayıtlı, sıra ve süre korunur',
    async (n, gap) => {
      const r = await repeated(n, gap);
      expect(await w.eventsOf(r.person)).toHaveLength(1);
      expect((await w.event(r.id)).source_signal_ids).toHaveLength(n);
      expect(r.after).toMatchObject({ state: 'OPERATOR_QUEUE', priority: 1 });
      // Tekrar basış 112 sınırını ileri atmaz: sayaç ilk basıştan işler.
      expect(Date.parse(String(r.after.call112DeadlineAt))).toBeLessThanOrEqual(
        Date.parse(String(r.before.call112DeadlineAt)),
      );
    },
  );

  it.each(CASES)('S-B-082: %i basış, %i sn arayla → satırda tekrar sayısı, her basışta NEW_ALARM', async (n, gap) => {
    const r = await repeated(n, gap);
    expect([r.before.repeatCount, r.after.repeatCount]).toEqual([0, n - 1]);
    expect(await newAlarms(r.id)).toEqual(Array(n - 1).fill('SOS'));
  });

  it('S-B-082: aynı basışın yeniden teslimi ve alarm olmayan sinyal tekrar sayılmaz', async () => {
    const person = randomUUID();
    const s = await w.send('SOS', { protectedPersonId: person });
    const { id } = await w.openEvent(person);
    await w.redeliver(s);
    await w.send('OFF_BODY', { protectedPersonId: person });
    const { body } = await w.api<{ items: Record<string, unknown>[] }>('GET', '/queue');
    expect(body.items.find((x) => x.eventId === id)).toMatchObject({ repeatCount: 0 });
    expect(await newAlarms(id)).toEqual([]);
  });

  it('S-B-082: cihazın sorusu cevapsız kalan aynı düşmenin haberi tekrar sayılmaz', async () => {
    const person = randomUUID();
    const s = await w.send('FALL', { protectedPersonId: person });
    await w.expirePrompts(person);
    const { id } = await w.openEvent(person);
    await w.send('FALL', {
      protectedPersonId: person,
      payload: { unconfirmed: true, sourceSignalId: s.idempotencyKey },
    });
    const satir = async () =>
      (await w.api<{ items: Record<string, unknown>[] }>('GET', '/queue')).body.items.find((x) => x.eventId === id)!;
    expect((await satir()).repeatCount).toBe(0);
    expect(await newAlarms(id)).toEqual([]);
    await w.send('FALL', { protectedPersonId: person }); // yeni düşme
    expect((await satir()).repeatCount).toBe(1);
    expect(await newAlarms(id)).toEqual(['FALL']);
  });

  it.each(CASES)('S-B-082: %i basış, %i sn arayla → kuyrukta görünür işaret ya da canlı güncelleme', async (n, gap) => {
    const r = await repeated(n, gap);
    const shape = (x: Record<string, unknown>) => Object.entries(x).filter(([k]) => !/At$|since|age|wait/i.test(k));
    expect(r.updates > 0 || JSON.stringify(shape(r.after)) !== JSON.stringify(shape(r.before))).toBe(true);
  });
});

describe('S-B-083 112 yolundayken yeni alarm', () => {
  it.each([
    ['CONFIRMED_EMERGENCY', 'FALL'],
    ['CONFIRMED_EMERGENCY', 'SOS'],
    ['DISPATCH', 'FALL'],
    ['DISPATCH', 'SOS'],
  ] as const)('S-B-083: %s + %s → olay ve 112 süreci bozulmaz, operatör uyarılır', async (state, alarm) => {
    const { id, person } = await w.inState('SOS', state);
    const chain = await w.steps(id);
    await w.send(alarm, { protectedPersonId: person });
    await w.drain();
    expect(await w.eventsOf(person)).toMatchObject([{ id, state }]);
    expect(await newAlarms(id)).toEqual([alarm]);
    expect(await w.steps(id)).toEqual(chain); // zincir yeniden planlanmaz
    const d = await w.h.rows('SELECT status FROM event.dispatch WHERE event_id = $1', [id]);
    expect(d).toEqual(state === 'DISPATCH' ? [{ status: 'NOTIFIED' }] : []);
    if (state === 'CONFIRMED_EMERGENCY') {
      await w.reach112(id);
      expect((await w.event(id)).state).toBe('DISPATCH');
    }
  });
});

describe('S-B-084 alarm olmayan olaya gerçek alarm', () => {
  const OPEN = ['TEST', 'CALLBACK', 'FOLLOW_UP', 'WATCH_OFF', 'COVERAGE_GAP'] as const;
  const NOTICE = { SOS: 'F-EVT-SOS', FALL: 'F-EVT-FALL', INACTIVITY: 'F-EVT-INACTIVITY' } as const;
  it.each(OPEN.flatMap((o) => ALARMS.map((a) => [o, a] as const)))(
    'S-B-084: kuyruktaki %s + %s → olay o alarma yükselir, gerçek olur, aile haber alır',
    async (open, alarm) => {
      const { id, person } = await queuedEvent(open);
      const since = Date.now();
      await w.send(alarm, { protectedPersonId: person });
      expect(await w.eventsOf(person)).toMatchObject([
        { id, type: alarm, is_test: false, state: 'OPERATOR_QUEUE', priority: alarm === 'INACTIVITY' ? 2 : 1 },
      ]);
      expect((await w.audit(id, 'event.type_upgraded'))[0]!.data).toMatchObject({ from: open, to: alarm });
      expect(await w.notices(id)).toContain(NOTICE[alarm]);
      const [{ at }] = (await w.h.rows<{ at: Date }>('SELECT escalated_at AS at FROM event.event WHERE id = $1', [
        id,
      ])) as [{ at: Date }];
      expect(new Date(at).getTime()).toBeGreaterThanOrEqual(since - 50); // süreler alarmdan başlar
      const v = await w.s.chain.claim(id, OP);
      expect(v.chain!.steps.some((s) => s.kind === 'CALL_112')).toBe(true);
    },
  );
});

describe('S-B-085 test zinciri sürerken SOS', () => {
  const kinds = async (id: string) => (await w.steps(id)).filter((s) => !s.result).map((s) => s.kind);

  it('S-B-085: üstlenmeden önce → üstlenince doğrudan SOS planı', async () => {
    const { id, person } = await w.queued('TEST');
    await w.send('SOS', { protectedPersonId: person });
    await w.s.chain.claim(id, OP);
    const steps = await w.steps(id);
    expect(steps[0]!.kind).toBe('CALL_WATCH');
    expect(steps.at(-1)!.kind).toBe('CALL_112');
    expect(steps.some((s) => s.reason === 'upgraded')).toBe(false);
  });

  it('S-B-085: adım aranırken → bekleyen test adımları düşer, 112 dahil SOS planı gelir', async () => {
    const { id, person } = await w.claimed('TEST');
    expect(await kinds(id)).not.toContain('CALL_112');
    expect((await w.api('POST', `/events/${id}/chain/steps/1/call`)).status).toBe(200);
    await w.send('SOS', { protectedPersonId: person });
    const steps = await w.steps(id);
    expect(steps.filter((s) => s.reason === 'upgraded').length).toBeGreaterThan(0);
    expect(await kinds(id)).toEqual(expect.arrayContaining(['CALL_WATCH', 'CALL_CONTACT', 'CALL_112']));
    // Eski adım numarasıyla gelen sonuç yeni planı ilerletmez.
    expect((await w.result(id, 1, { result: 'REACHED', assessment: 'OK' })).status).toBe(409);
    const cur = (await w.current(id))!;
    expect((await w.result(id, cur.n, { result: 'NO_ANSWER' })).status).toBe(200);
    expect(await w.event(id)).toMatchObject({ type: 'SOS', is_test: false, state: 'CONTACT_CHAIN', operator_id: OP });
  });

  it('S-B-085: CONFIRMED_OK sonrası → test olayı kapanır, SOS yeni olay', async () => {
    const { id, person } = await w.inState('TEST', 'CONFIRMED_OK');
    await w.send('SOS', { protectedPersonId: person });
    const evs = await w.eventsOf(person);
    expect(evs).toHaveLength(2);
    expect(evs.find((e) => e.id === id)).toMatchObject({ state: 'CLOSED', is_test: true });
    expect(evs.find((e) => e.id !== id)).toMatchObject({ type: 'SOS', state: 'OPERATOR_QUEUE', is_test: false });
  });
});

describe('S-B-086 hareketsizlik sorusu sürerken alarm', () => {
  const aborted: string[] = [];
  /** Sesli ön eleme portu: arama hep sürüyor; iptal edilince kaydeder. */
  const screener = {
    prepare: async () => ({ timeoutSec: 120, fresh: true }),
    dial: async () => undefined,
    finish: async () => true,
    abort: async (id: string) => void aborted.push(id),
    hangup: async () => undefined,
  };
  const MOMENTS = ['sessiz soru', '2. sessiz soru (öğrenme modu)', 'sesli ön eleme'] as const;
  it.each(MOMENTS.flatMap((m) => (['FALL', 'SOS'] as const).map((a) => [m, a] as const)))(
    'S-B-086: %s sürerken %s → P1, hemen kuyruk, bekleme zamanlayıcısı kalmaz',
    async (moment, alarm) => {
      aborted.length = 0;
      const learning = moment.startsWith('2.');
      const person = learning
        ? (await w.s.profile.create({ kind: 'FAMILY', id: 'fam-1' }, { displayName: 'Ayşe Y.' }, new Date())).id
        : randomUUID();
      if (moment === 'sesli ön eleme') w.s.events.useScreener(screener);
      await w.send('INACTIVITY', { protectedPersonId: person });
      const { id } = await w.openEvent(person);
      const waiting = () => w.s.timers.pendingIds().filter((x) => x.startsWith(id));
      if (moment !== 'sessiz soru') await w.s.timers.fire(id, 'silent-ask-expire');
      expect(waiting()).toEqual([
        `${id}.${learning ? 'learning-ask-expire' : moment === 'sessiz soru' ? 'silent-ask-expire' : 'voice-screen-expire'}`,
      ]);
      expect((await w.event(id)).state).toBe('DEVICE_PROMPT');

      await w.send(alarm, { protectedPersonId: person });
      expect(await w.eventsOf(person)).toMatchObject([{ id, type: alarm, priority: 1, state: 'OPERATOR_QUEUE' }]);
      expect(waiting()).toEqual([]);
      if (moment === 'sesli ön eleme') expect(aborted).toEqual([id]);
      await w.drain();
      if (alarm === 'FALL') expect((await w.audit(id, 'event.type_upgraded'))[0]!.data).toMatchObject({ to: 'FALL' });
      // Geç gelen soru süresi olayı geri almaz.
      await w.s.timers.fire(id, 'silent-ask-expire');
      expect((await w.event(id)).state).toBe('OPERATOR_QUEUE');
    },
  );
});

describe('S-B-087 düşme ve SOS aynı olayda', () => {
  it.each([
    ['FALL', 'SOS'],
    ['SOS', 'FALL'],
  ] as const)('S-B-087: %s sonra %s → tek olay, tür ilk alarm, P1, kuyrukta', async (first, second) => {
    const person = randomUUID();
    await w.send(first, { protectedPersonId: person });
    await w.send(second, { protectedPersonId: person });
    expect(await w.eventsOf(person)).toMatchObject([{ type: first, priority: 1, state: 'OPERATOR_QUEUE' }]);
    const { id } = await w.openEvent(person);
    expect((await w.event(id)).source_signal_ids).toHaveLength(2);
    expect(w.s.timers.pendingIds().filter((x) => x.startsWith(id))).toEqual([]);
  });
});

describe('S-B-088 aynı sinyal yeniden gelir', () => {
  const sosOf = (person: string, hoursAgo = 0) => ({
    schemaVersion: 1,
    idempotencyKey: `dev-1:${randomUUID()}`,
    deviceId: 'dev-1',
    protectedPersonId: person,
    kind: 'SOS',
    occurredAt: new Date(Date.now() - hoursAgo * 3600_000).toISOString(),
  });

  it.each([2, 10])('S-B-088: %i eşzamanlı kabul → biri kabul, kalanı yinelenen; tek olay', async (n) => {
    const s = sosOf(randomUUID());
    const r = await Promise.all(Array.from({ length: n }, () => w.h.signals.accept([s])));
    expect(r.reduce((a, x) => a + x.accepted, 0)).toBe(1);
    expect(r.reduce((a, x) => a + x.duplicates, 0)).toBe(n - 1);
    await w.drain();
    expect(await w.eventsOf(s.protectedPersonId)).toHaveLength(1);
  });

  it.each([2, 10])('S-B-088: işçi aynı zarfı %i kez teslim eder → tek olay, tek kaynak', async (n) => {
    const person = randomUUID();
    const s = await w.send('SOS', { protectedPersonId: person });
    await Promise.all(Array.from({ length: n - 1 }, () => w.redeliver(s)));
    const evs = await w.eventsOf(person);
    expect(evs).toHaveLength(1);
    expect((await w.event(evs[0]!.id)).source_signal_ids).toEqual([s.idempotencyKey]);
    expect(await newAlarms(evs[0]!.id)).toEqual([]);
  });

  it.each([
    [23, false],
    [25, true],
  ])(
    'S-B-088: %i saat sonra yeniden teslim, olay kapanmış (Redis anahtarı düşmüş: %s) → yeni olay açılmaz',
    async (h, expired) => {
      const s = sosOf(randomUUID(), h);
      expect(await w.h.signals.accept([s])).toMatchObject({ accepted: 1 });
      await w.drain();
      const { id } = await w.openEvent(s.protectedPersonId);
      await w.s.chain.claim(id, OP);
      await w.closeEvent(id, { outcome: 'FALSE_ALARM', note: 'yanlışlıkla' });
      if (expired) await w.h.redis.flushall();
      await w.h.signals.accept([s]);
      await w.drain();
      expect(await w.eventsOf(s.protectedPersonId)).toMatchObject([{ id, state: 'CLOSED' }]);
    },
  );
});

describe('S-B-089 iki cihazdan aynı anda alarm', () => {
  it.each([
    [['SOS', 'SOS']],
    [['SOS', 'FALL']],
    [['FALL', 'SOS']],
    [['SOS', 'SOS', 'SOS', 'SOS', 'SOS']],
    [['SOS', 'FALL', 'SOS', 'FALL', 'SOS']],
  ])('S-B-089: %j → tek açık olay, bütün kaynaklar, P1 kuyrukta', async (kinds) => {
    const person = randomUUID();
    const signals = await Promise.all(
      kinds.map((k, i) => w.send(k, { protectedPersonId: person, deviceId: `g4-cihaz-${i}` })),
    );
    const evs = await w.eventsOf(person);
    expect(evs).toMatchObject([{ priority: 1, state: 'OPERATOR_QUEUE' }]);
    const src = (await w.event(evs[0]!.id)).source_signal_ids;
    expect([...src].sort()).toEqual(signals.map((s) => s.idempotencyKey).sort());
  });
});

describe('S-B-090 kapanıştan hemen sonra yeni SOS', () => {
  it.each([
    ['hemen', 0],
    ['1 sn', 1],
    ['10 dk', 600],
  ])('S-B-090: %s sonra → yeni P1 olay, eskisi kapalı kalır', async (_ad, sec) => {
    const { id, person } = await w.inState('SOS', 'CONFIRMED_OK');
    expect((await w.closeEvent(id, { outcome: 'OK' })).status).toBe(204);
    await w.h.rows(`UPDATE event.event SET closed_at = closed_at - make_interval(secs => $2) WHERE id = $1`, [id, sec]);
    await w.send('SOS', { protectedPersonId: person });
    const evs = await w.eventsOf(person);
    expect(evs).toHaveLength(2);
    expect(evs.find((e) => e.id === id)!.state).toBe('CLOSED');
    expect(evs.find((e) => e.id !== id)).toMatchObject({ type: 'SOS', state: 'OPERATOR_QUEUE', priority: 1 });
  });

  it.each(['kapanış önce', 'SOS önce'])(
    'S-B-090: teyitli olayda kapanışla eşzamanlı SOS (%s) → SOS kaybolmaz',
    async (order) => {
      const { id, person } = await w.inState('SOS', 'CONFIRMED_OK');
      const close = () => w.closeEvent(id, { outcome: 'OK' });
      const sos = () => w.send('SOS', { protectedPersonId: person });
      const [a, b] = order === 'SOS önce' ? [sos, close] : [close, sos];
      await Promise.all([a(), b()]);
      expect((await w.event(id)).state).toBe('CLOSED');
      expect(await w.openEvent(person)).toMatchObject({ type: 'SOS', state: 'OPERATOR_QUEUE', priority: 1 });
    },
  );

  // Karar H22: konsol gördüğü kaynak sayısını (`seenSources`) yollar; sonrasında alarm eklendiyse kapanış 409.
  const yanlislik = { outcome: 'FALSE_ALARM', note: 'yanlışlıkla' };
  it.each([
    ['CONTACT_CHAIN', yanlislik],
    ['CONTACT_CHAIN', { outcome: 'UNREACHABLE' }],
    ['OPERATOR_ASSIGNED', yanlislik],
    ['CONFIRMED_EMERGENCY', { outcome: 'EMERGENCY', notified112: true }],
    ['DISPATCH', { outcome: 'EMERGENCY' }],
  ] as const)('S-B-090: %s, %j kapatılırken bir an önce gelen SOS → 409, olay açık kalır', async (state, govde) => {
    const { id, person } = await w.inState('SOS', state);
    const seenSources = (await w.event(id)).source_signal_ids.length;
    await w.send('SOS', { protectedPersonId: person }); // operatör uyarıyı görmeden kapatma isteği yola çıkmıştır
    const r = await w.closeEvent(id, { ...govde, seenSources });
    expect([r.status, r.body.code]).toEqual([409, 'O-ERR-NEW-ALARM-SINCE']);
    expect(await w.eventsOf(person)).toMatchObject([{ id, state }]);
    expect(await w.alertsOf(id)).toEqual([]);
    // Operatör yeni alarmı gördü: kapanır.
    expect((await w.closeEvent(id, { ...govde, seenSources: seenSources + 1 })).status).toBe(204);
  });

  it('S-B-090: konsolun görmediği kaynak alarm değilse (saat çıkarıldı) kapanış engellenmez', async () => {
    const { id, person } = await w.inState('SOS', 'CONTACT_CHAIN');
    await w.send('OFF_BODY', { protectedPersonId: person });
    await w.closeEvent(id, { ...yanlislik, seenSources: 1 });
    expect((await w.event(id)).state).toBe('CLOSED');
  });

  it('S-B-090: alan yoksa (eski konsol) kapanır; amire O-CLOSE-UNVERIFIED gider', async () => {
    const { id, person } = await w.inState('SOS', 'CONTACT_CHAIN');
    await w.send('SOS', { protectedPersonId: person });
    expect((await w.closeEvent(id, yanlislik)).status).toBe(204);
    expect((await w.event(id)).state).toBe('CLOSED');
    expect(await w.alertsOf(id)).toEqual(['O-CLOSE-UNVERIFIED']);
  });

  it.each([-1, 1.5, 'iki', {}, true])(
    'S-B-090: geçersiz seenSources %j → 400, olay açık kalır',
    async (seenSources) => {
      const { id } = await w.inState('SOS', 'CONTACT_CHAIN');
      expect((await w.closeEvent(id, { ...yanlislik, seenSources })).status).toBe(400);
      expect((await w.event(id)).state).toBe('CONTACT_CHAIN');
    },
  );
});

describe('S-B-091 aynı adreste iki kişi', () => {
  type Card = { sameAddress: { protectedPersonId: string; displayName: string; openEventId: string | null }[] };
  const live = async (line: string, o: { name: string; status?: string; district?: string }) => {
    const id = randomUUID();
    await w.h.rows(
      `INSERT INTO profile.protected_person (id, display_name, address_line, district, city, status)
       VALUES ($1, $2, $3, $4, 'İstanbul', $5)`,
      [id, o.name, line, o.district ?? 'Kadıköy', o.status ?? 'ACTIVE'],
    );
    return id;
  };
  const A = 'Moda Mah. Bahariye Cad. No: 12 D: 4';
  const cardOf = async (person: string) => {
    const { id } = await w.claimed('SOS', {}, person);
    const r = await w.api<Card>('GET', `/events/${id}/person`);
    expect(r.status).toBe(200);
    return { id, same: r.body.sameAddress };
  };

  it.each([
    ['açık yazım', 'Moda Mahallesi Bahariye Caddesi No 12 Daire 4', true],
    ['büyük harf', 'MODA MAH. BAHARİYE CAD. NO:12 D:4', true],
    ['daire farklı', 'Moda Mah. Bahariye Cad. No: 12 D: 5', false],
    ['bina farklı', 'Moda Mah. Bahariye Cad. No: 14 D: 4', false],
  ])('S-B-091: %s → aynı adres: %s', async (_ad, line, match) => {
    const a = await live(A, { name: 'Ayşe' });
    const b = await live(line, { name: 'Mehmet' });
    const { same } = await cardOf(a);
    expect(same).toEqual(match ? [{ protectedPersonId: b, displayName: 'Mehmet', openEventId: null }] : []);
  });

  it('S-B-091: ikinci kişinin açık olayı kartta bağlantı olur; iki olay ayrı kalır', async () => {
    const a = await live(A, { name: 'Ayşe' });
    const b = await live(A, { name: 'Mehmet' });
    const other = await w.queued('FALL', {}, b);
    const { id, same } = await cardOf(a);
    expect(same).toMatchObject([{ protectedPersonId: b, openEventId: other.id }]);
    expect(other.id).not.toBe(id);
    await w.result(id, 1, { result: 'REACHED', assessment: 'OK' });
    expect((await w.closeEvent(id, { outcome: 'OK' })).status).toBe(204);
    expect((await w.event(other.id)).state).toBe('OPERATOR_QUEUE');
  });

  it.each(['SUSPENDED', 'CANCELED'])('S-B-091: %s kişi listede yok', async (status) => {
    const a = await live(A, { name: 'Ayşe' });
    await live(A, { name: 'Mehmet', status });
    expect((await cardOf(a)).same).toEqual([]);
  });
});
