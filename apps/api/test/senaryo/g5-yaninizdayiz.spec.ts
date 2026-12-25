import type { KafkaEnvelope, Signal } from '@yanimda/contracts';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { bus } from '../../src/common/bus';
import { FieldCipher } from '../../src/common/field-cipher';
import { InMemoryTimers } from '../../src/common/timers/memory-timers';
import { ChainService } from '../../src/modules/chain/chain.service';
import { DispatchService } from '../../src/modules/chain/dispatch.service';
import { loadProcedures } from '../../src/modules/chain/procedures';
import type { EventService } from '../../src/modules/event/event.service';
import { NotifyService } from '../../src/modules/notify/notify.service';
import type { Actor } from '../../src/modules/profile/contacts';
import { ProfileService } from '../../src/modules/profile/profile.service';
import { FakeProvider } from '../../src/modules/telephony/fake-cpaas';
import { WellnessService } from '../../src/modules/wellness/wellness.service';
import { createHarness, type Harness, sig } from '../support/harness';

/** S-B-117…123: düzenli "yanınızdayız" aramaları ve hareketsiz 24 saat → yerinde kontrol. */
const KEYS = `k1:${Buffer.alloc(32, 7).toString('base64')}`;
const OWNER: Actor = { kind: 'FAMILY', id: 'fam-owner' };
const OP = 'op-1';
const DAY = 86_400_000;
const PLAN_AT = new Date('2026-11-11T05:00:00Z'); // Çarşamba 08:00 İstanbul

let h: Harness;
let timers: InMemoryTimers;
let events: EventService;
let profile: ProfileService;
let wellness: WellnessService;
let chain: ChainService;
beforeAll(async () => {
  h = await createHarness();
});
beforeEach(async () => {
  await h.reset();
  timers = new InMemoryTimers();
  events = h.events(timers);
  profile = new ProfileService(h.db, new FieldCipher(KEYS), undefined, null);
  wellness = new WellnessService(h.db, h.outbox, events, profile);
  wellness.subscribe(bus);
  chain = new ChainService(h.db, events, loadProcedures('TR'));
});
afterAll(async () => {
  await h.close();
});

const person = async () => (await profile.create(OWNER, { displayName: 'Ayşe Y.', timezone: 'Europe/Istanbul' })).id;
const deliver = (kind: string, id: string) =>
  bus.deliver<Signal>('signal.received', {
    payload: sig(kind, { protectedPersonId: id }),
  } as unknown as KafkaEnvelope<Signal>);
const outbox = async (topic: string) =>
  (
    await h.rows<{ p: { code: string; audience?: string } }>(
      "SELECT envelope->'payload' AS p FROM event.outbox WHERE topic = $1 ORDER BY id",
      [topic],
    )
  ).map((r) => (r.p.audience ? `${r.p.audience}:${r.p.code}` : r.p.code));
const plan = (id: string, body: Record<string, unknown> = {}) =>
  wellness.setPlan(
    OWNER,
    id,
    { frequency: 'DAILY', localTime: '11:00', channel: 'BOTH', windowMin: 60, ...body },
    PLAN_AT,
  );
const pending = async (id: string) => (await wellness.checks({ personId: id, status: ['SCHEDULED'] }))[0]!;
/** Bekleyen dönemin vadesinde tarar; dönemi döner. */
async function sweepDue(id: string) {
  const c = await pending(id);
  const at = new Date(Date.parse(c.dueAt) + 1000);
  await wellness.sweep(at);
  return { at, check: (await wellness.checks({ personId: id })).find((x) => x.id === c.id)! };
}
async function closeUnreachable(eventId: string) {
  await chain.claim(eventId, OP);
  await chain.stepResult(eventId, 1, OP, { result: 'NO_ANSWER' });
  await chain.close(eventId, OP, { outcome: 'UNREACHABLE' });
  await h.worker().drain();
}
const movement = (id: string, kind: string, at: Date, value: number | null = null) =>
  h.pg.query(
    `INSERT INTO signal.signal (time, device_id, protected_person_id, kind, value, payload, idempotency_key)
     VALUES ($1, 'watch', $2, $3, $4, '{}', gen_random_uuid()::text)`,
    [at, id, kind, value],
  );
const missed = (id: string, outcome: string, at: Date) =>
  h.pg.query(
    `INSERT INTO event.check_call (id, protected_person_id, due_at, window_until, channel, status, completed_at, outcome, attempts)
     VALUES (gen_random_uuid(), $1, $2, $2, 'CALL', 'MISSED', $2, $3, 1)`,
    [id, at, outcome],
  );

describe('S-B-117 zamanı gelen arama', () => {
  it.each(
    (['CALL', 'NOTIFY', 'BOTH'] as const).flatMap((channel) =>
      (
        [
          ['DAILY', 1],
          ['WEEKLY', 7],
          ['BIWEEKLY', 14],
        ] as const
      ).map(([frequency, days]) => [channel, frequency, days] as const),
    ),
  )('S-B-117: kanal %s, sıklık %s → sonraki dönem %s gün sonra', async (channel, frequency, days) => {
    const id = await person();
    await plan(id, { channel, frequency });
    const { at, check } = await sweepDue(id);
    expect((await outbox('notify.requested')).filter((c) => c === 'ELDER:P-WELLNESS')).toHaveLength(
      channel === 'CALL' ? 0 : 1,
    );
    if (channel === 'NOTIFY') {
      expect(check).toMatchObject({ status: 'NOTIFIED', eventId: null });
      expect(await events.all()).toEqual([]);
    } else {
      expect(check.status).toBe('IN_PROGRESS');
      const [q] = await events.queue();
      expect(q).toMatchObject({ id: check.eventId, type: 'CALLBACK', priority: 4 });
      const v = await chain.claim(q!.id, OP);
      expect(v.chain!.steps.map((s) => s.kind)).toEqual(['CALL_PHONE']);
      expect(v.chain!.steps[0]).not.toHaveProperty('autoAnswerSec'); // P4: cihaz kendiliğinden açılmaz
      await chain.stepResult(q!.id, 1, OP, { result: 'REACHED', assessment: 'OK' });
      await chain.close(q!.id, OP, { outcome: 'OK' });
      await h.worker().drain();
      expect((await wellness.checks({ personId: id, status: ['DONE_OK'] }))[0]).toMatchObject({
        id: check.id,
        operatorId: OP,
      });
    }
    await wellness.sweep(at);
    const next = await pending(id);
    expect(Date.parse(next.windowUntil) - Date.parse(check.windowUntil)).toBe(days * DAY);
  });
});

describe('S-B-118 ulaşılamadı', () => {
  it('S-B-118: 1. deneme → 30 dk sonra yeniden, uyarı yok; 2. deneme → MISSED, amir ve aile bilgilenir', async () => {
    const id = await person();
    await plan(id);
    const first = (await sweepDue(id)).check;
    const before = Date.now();
    await closeUnreachable(first.eventId!);
    const again = (await wellness.checks({ personId: id })).find((x) => x.id === first.id)!;
    expect(again).toMatchObject({ status: 'SCHEDULED', eventId: null });
    const wait = (Date.parse(again.dueAt) - before) / 60_000;
    expect(wait).toBeGreaterThanOrEqual(30);
    expect(wait).toBeLessThan(31);
    expect(
      (await h.rows<{ attempts: number }>('SELECT attempts FROM event.check_call WHERE id = $1', [first.id]))[0],
    ).toEqual({ attempts: 1 });
    expect(await outbox('supervisor.alert')).not.toContain('O-WELLNESS-MISSED');
    expect(await outbox('notify.requested')).not.toContain('FAMILY:F-WELLNESS-MISSED');

    // 29. dakikada aranmaz, 30. dakikada aranır.
    await wellness.sweep(new Date(Date.parse(again.dueAt) - 60_000));
    expect(await events.queue()).toEqual([]);
    await wellness.sweep(new Date(Date.parse(again.dueAt)));
    const [q] = await events.queue();
    expect(q).toMatchObject({ type: 'CALLBACK', priority: 4 });
    await closeUnreachable(q!.id);
    expect((await wellness.checks({ personId: id, status: ['MISSED'] }))[0]).toMatchObject({
      id: first.id,
      outcome: 'UNREACHABLE',
    });
    expect((await outbox('supervisor.alert')).filter((c) => c === 'O-WELLNESS-MISSED')).toHaveLength(1);
    expect((await outbox('notify.requested')).filter((c) => c === 'FAMILY:F-WELLNESS-MISSED')).toHaveLength(1);
    // Kişiye bildirim ikinci denemede yinelenmez.
    expect((await outbox('notify.requested')).filter((c) => c === 'ELDER:P-WELLNESS')).toHaveLength(1);
  });

  it('S-B-118: 2. denemede ulaşılırsa DONE_OK; aileye "görüşemedik" gitmez', async () => {
    const id = await person();
    await plan(id);
    const first = (await sweepDue(id)).check;
    await closeUnreachable(first.eventId!);
    const again = (await wellness.checks({ personId: id })).find((x) => x.id === first.id)!;
    await wellness.sweep(new Date(Date.parse(again.dueAt)));
    const [q] = await events.queue();
    await chain.claim(q!.id, OP);
    await chain.stepResult(q!.id, 1, OP, { result: 'REACHED', assessment: 'OK' });
    await chain.close(q!.id, OP, { outcome: 'OK' });
    await h.worker().drain();
    expect((await wellness.checks({ personId: id })).find((x) => x.id === first.id)).toMatchObject({
      status: 'DONE_OK',
    });
    expect(await outbox('notify.requested')).not.toContain('FAMILY:F-WELLNESS-MISSED');
  });
});

describe('S-B-119 arama hiç üstlenilmez', () => {
  /** windowMin 15; geri arama kuyrukta kalır, pencere dolar. */
  async function windowMissed() {
    const id = await person();
    await plan(id, { windowMin: 15 });
    const { check } = await sweepDue(id);
    const until = new Date(check.windowUntil);
    await wellness.sweep(until);
    return { id, check, until };
  }

  it('S-B-119: pencere dolar → MISSED (WINDOW), amir uyarısı bir kez, kuyruktaki geri arama kapanır', async () => {
    const { id, check, until } = await windowMissed();
    await wellness.sweep(new Date(until.getTime() + 60_000));
    expect((await wellness.checks({ personId: id, status: ['MISSED'] }))[0]).toMatchObject({
      id: check.id,
      outcome: 'WINDOW',
    });
    expect((await outbox('supervisor.alert')).filter((c) => c === 'O-WELLNESS-MISSED')).toHaveLength(1);
    expect(await events.queue()).toEqual([]);
    expect(await events.get(check.eventId!)).toMatchObject({ state: 'CLOSED', confirmedOutcome: 'SUPPRESSED' });
  });

  // ÜRÜN HATASI (wellness.service.ts sweep → miss(c.id, 'WINDOW', now)): family=false; arama hiç yapılamadığı hâlde
  // aileye haber gitmez.
  it.fails('S-B-119: pencere operatör yokluğundan dolarsa aileye haber gitmeli', async () => {
    await windowMissed();
    expect(await outbox('notify.requested')).toContain('FAMILY:F-WELLNESS-MISSED');
  });

  it.each([
    ['UNREACHABLE', false, 1],
    ['UNREACHABLE', true, 0],
    ['WINDOW', true, 0],
  ])('S-B-119: kaçırılan dönem %s, 24 saatte adım=%s → yerinde kontrol %s', async (outcome, moved, count) => {
    const id = await person();
    const now = new Date();
    await missed(id, outcome, new Date(now.getTime() - 3600_000));
    if (moved) await movement(id, 'STEPS', new Date(now.getTime() - 2 * 3600_000), 300);
    expect(await wellness.welfareSweep(now)).toBe(count);
    expect((await events.queue()).map((e) => [e.type, e.priority])).toEqual(count ? [['WELFARE_CHECK', 2]] : []);
  });

  // ÜRÜN HATASI (wellness.service.ts welfareSweep): sorgu yalnız outcome = 'UNREACHABLE' dönemlerine bakar.
  it.fails('S-B-119: pencere kaçtı ve 24 saat hareket yok → yerinde kontrol açılmalı', async () => {
    const id = await person();
    const now = new Date();
    await missed(id, 'WINDOW', new Date(now.getTime() - 3600_000));
    await wellness.welfareSweep(now);
    expect((await events.queue()).map((e) => e.type)).toEqual(['WELFARE_CHECK']);
  });
});

describe('S-B-120 iki deneme cevapsız ve hareketsiz 24 saat', () => {
  it.each([
    ['yok', null, null, 0, 1],
    ['yalnız HEARTBEAT', 'HEARTBEAT', null, 1, 1],
    ['STEPS=0', 'STEPS', 0, 1, 1],
    ['STEPS>0, 23 sa önce', 'STEPS', 120, 23, 0],
    ['STEPS>0, 25 sa önce', 'STEPS', 120, 25, 1],
    ['ON_BODY, 23 sa önce', 'ON_BODY', null, 23, 0],
    ['ON_BODY, 25 sa önce', 'ON_BODY', null, 25, 1],
  ])('S-B-120: hareket %s → yerinde kontrol sayısı doğru', async (_n, kind, value, hoursAgo, count) => {
    const id = await person();
    const now = new Date();
    await missed(id, 'UNREACHABLE', new Date(now.getTime() - 3600_000));
    if (kind) await movement(id, kind, new Date(now.getTime() - hoursAgo * 3600_000), value);
    expect(await wellness.welfareSweep(now)).toBe(count);
    expect(await wellness.welfareSweep(new Date(now.getTime() + 60_000))).toBe(0); // dönem başına bir
    expect((await events.queue()).map((e) => [e.type, e.priority])).toEqual(count ? [['WELFARE_CHECK', 2]] : []);
  });

  it('S-B-120: merdivende neden NO_MOVEMENT; telefon → yakınlar → anahtar sahibi, 112 adımı ve süresi yok', async () => {
    const id = await person();
    await missed(id, 'UNREACHABLE', new Date(Date.now() - 3600_000));
    await wellness.welfareSweep(new Date());
    const [q] = await events.queue();
    const v = await chain.claim(q!.id, OP);
    expect(v.ladder).toMatchObject({ welfareReason: 'NO_MOVEMENT', call112DeadlineSec: null });
    expect(v.chain!.steps.map((s) => [s.kind, s.contactIndex ?? null])).toEqual([
      ['CALL_PHONE', null],
      ['CALL_CONTACT', 1],
      ['CALL_CONTACT', 2],
      ['CALL_KEY_HOLDER', null],
    ]);
  });
});

describe('S-B-121 atlama', () => {
  it('S-B-121: vade anında açık SOS → SKIPPED (OPEN_EVENT), olaya karışmaz, uyum paydasında yok', async () => {
    const id = await person();
    await plan(id);
    await deliver('SOS', id);
    const { check } = await sweepDue(id);
    expect(check).toMatchObject({ status: 'SKIPPED', outcome: 'OPEN_EVENT', eventId: null });
    const all = await events.all();
    expect(all).toMatchObject([{ type: 'SOS', priority: 1, state: 'OPERATOR_QUEUE' }]);
    expect(all[0]!.sourceSignalIds).toHaveLength(1);
  });

  it.each([
    ['OK', 5 * 60 + 59, 'SKIPPED'],
    ['OK', 6 * 60 + 1, 'IN_PROGRESS'],
    ['EMERGENCY', 5 * 60 + 59, 'SKIPPED'],
    ['EMERGENCY', 6 * 60 + 1, 'IN_PROGRESS'],
    ['UNREACHABLE', 5 * 60 + 59, 'IN_PROGRESS'],
  ])('S-B-121: operatör %s kapattı, %s dk önce → %s', async (outcome, min, status) => {
    const id = await person();
    await plan(id);
    await deliver('SOS', id);
    const [sos] = await events.all();
    await events.claim(sos!.id, OP);
    await events.closeByOperator(sos!.id, OP, outcome, 'görüşme notu');
    await h.worker().drain();
    const c = await pending(id);
    const at = new Date(Date.parse(c.dueAt) + 1000);
    await h.pg.query('UPDATE event.event SET closed_at = $2 WHERE id = $1', [
      sos!.id,
      new Date(at.getTime() - min * 60_000),
    ]);
    await wellness.sweep(at);
    const done = (await wellness.checks({ personId: id })).find((x) => x.id === c.id)!;
    expect(done).toMatchObject({ status, ...(status === 'SKIPPED' ? { outcome: 'RECENT_CONTACT' } : {}) });
    // Atlanan dönem uyum paydasına girmez.
    expect(await wellness.compliance(id, 30, new Date(at.getTime() + 1000))).toMatchObject({
      planned: 1,
      skipped: status === 'SKIPPED' ? 1 : 0,
      ratio: 1,
    });
  });
});

describe('S-B-122 kişi kötü olduğunu söyler', () => {
  it.each([['REACHED+EMERGENCY'], ['Ctrl+1']])('S-B-122: %s → 112 adımı eklenir, DISPATCH, DONE_HELP', async (path) => {
    const id = await person();
    await h.pg.query(
      `INSERT INTO profile.contact (id, protected_person_id, role, priority, phone_e164)
       VALUES (gen_random_uuid(), $1, 'CONTACT', 1, '+905550000021')`,
      [id],
    );
    const dispatch = new DispatchService(h.db, h.outbox, timers);
    dispatch.subscribe(bus);
    const cpaas = new FakeProvider({ stepMs: 1, talkMs: 1, transport: async () => undefined });
    const notify = new NotifyService(h.db, undefined as never, null, cpaas, { NOTIFY_SWEEP_MS: '0' });
    notify.subscribe();
    await plan(id, { channel: 'CALL' });
    const { check } = await sweepDue(id);
    const ev = check.eventId!;
    expect((await chain.claim(ev, OP)).chain!.steps.map((s) => s.kind)).toEqual(['CALL_PHONE']);
    const v =
      path === 'Ctrl+1'
        ? await chain.escalate112(ev, OP, { reason: 'EMERGENCY_CONFIRMED' })
        : await chain.stepResult(ev, 1, OP, { result: 'REACHED', assessment: 'EMERGENCY' });
    expect((await events.get(ev)).state).toBe('CONFIRMED_EMERGENCY');
    const step = v.chain!.steps.find((s) => s.kind === 'CALL_112' && !s.result)!;
    expect(step).toBeDefined();
    await chain.stepResult(ev, step.n, OP, { result: 'REACHED' });
    expect((await events.get(ev)).state).toBe('DISPATCH');
    await h.worker().drain();
    await notify.settled();
    expect(await dispatch.get(ev)).toMatchObject({ status: 'NOTIFIED', open: true });
    expect(cpaas.sms.map((s) => s.to)).toEqual(['+905550000021']);
    expect(await h.rows("SELECT DISTINCT code, urgency FROM notify.notification WHERE audience = 'FAMILY'")).toEqual([
      { code: 'F-EVT-112', urgency: 'URGENT' },
    ]);
    await chain.close(ev, OP, { outcome: 'EMERGENCY' });
    await h.worker().drain();
    expect((await wellness.checks({ personId: id })).find((x) => x.id === check.id)).toMatchObject({
      status: 'DONE_HELP',
    });
    await notify.settled();
    notify.onModuleDestroy();
    dispatch.onModuleDestroy();
  });
});

describe('S-B-123 hastanede / seyahatte modu', () => {
  const held = async (mode: string | null) => {
    const id = await person();
    await h.pg.query('UPDATE profile.protected_person SET hold_mode = $2, hold_until = $3 WHERE id = $1', [
      id,
      mode,
      mode ? new Date('2027-05-01T00:00:00Z') : null,
    ]);
    await plan(id);
    return (await sweepDue(id)).check;
  };

  it('S-B-123: mod yokken arama açılır', async () => {
    expect(await held(null)).toMatchObject({ status: 'IN_PROGRESS' });
    expect(await events.queue()).toHaveLength(1);
  });

  // ÜRÜN HATASI (wellness.service.ts skipReason): atlama nedenleri arasında hold yok. Hastanedeki / seyahatteki kişi
  // aranır, ulaşılamayınca aileye "görüşemedik" gider.
  it.fails.each([['HOSPITAL'], ['TRAVEL']])('S-B-123: mod %s iken arama açılmamalı', async (mode) => {
    expect(await held(mode)).toMatchObject({ status: 'SKIPPED', eventId: null });
    expect(await events.queue()).toEqual([]);
  });
});
