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

const person = async (owner = OWNER) =>
  (await profile.create(owner, { displayName: 'Ayşe Y.', timezone: 'Europe/Istanbul' })).id;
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
/** Kapanış anı verilir: yeniden deneme kararı plan penceresine göre alınır, testin gerçek saatine göre değil. */
async function closeUnreachable(eventId: string, at: Date) {
  await chain.claim(eventId, OP);
  await chain.stepResult(eventId, 1, OP, { result: 'NO_ANSWER' });
  await chain.close(eventId, OP, { outcome: 'UNREACHABLE' });
  await h.pg.query(
    `UPDATE event.outbox SET envelope = jsonb_set(envelope::jsonb, '{payload,closedAt}', to_jsonb($1::text))
     WHERE topic = 'event.closed' AND envelope->'payload'->>'id' = $2`,
    [at.toISOString(), eventId],
  );
  await h.worker().drain();
}
const after = (d: Date | string, min: number) => new Date(new Date(d).getTime() + min * 60_000);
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

/** Kişinin eşli cihazı; `off`: kaldırılmış (revoked_at) ya da yerine yenisi geçmiş (retired_at). */
const paired = (id: string, off?: 'revoked_at' | 'retired_at') =>
  h.pg.query(
    `INSERT INTO device.device (id, protected_person_id, kind${off ? `, ${off}` : ''})
     VALUES (gen_random_uuid(), $1, 'WEAR_OS'${off ? ', now()' : ''})`,
    [id],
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
  const byId = async (id: string, check: string) =>
    (await wellness.checks({ personId: id })).find((x) => x.id === check)!;
  /** Vadesinde başlatır, `min` dk sonra operatör "ulaşılamadı" diye kapatır. */
  async function attempt(id: string, check: string, min = 5) {
    const due = new Date((await byId(id, check)).dueAt);
    await wellness.sweep(due);
    const c = await byId(id, check);
    expect(c.status).toBe('IN_PROGRESS');
    const at = after(due, min);
    await closeUnreachable(c.eventId!, at);
    return at;
  }
  const count = async (topic: string, code: string) => (await outbox(topic)).filter((c) => c === code).length;

  // Karar: docs/07 S5.4 geçerli — iki yeniden deneme (30 dk ve 2 sa), pencere uzamaz.
  it('S-B-118: 30 dk ve 2 sa sonra yeniden, arada uyarı yok; 3. deneme → MISSED, amir ve aile bilgilenir', async () => {
    const id = await person();
    await plan(id, { windowMin: 480 });
    const c = await pending(id);
    const first = await attempt(id, c.id);
    let again = await byId(id, c.id);
    expect(again).toMatchObject({ status: 'SCHEDULED', eventId: null, dueAt: after(first, 30).toISOString() });
    // 29. dakikada aranmaz.
    await wellness.sweep(after(first, 29));
    expect(await events.queue()).toEqual([]);
    await attempt(id, c.id, 0);
    again = await byId(id, c.id);
    expect(again).toMatchObject({ status: 'SCHEDULED', dueAt: after(first, 120).toISOString() });
    expect(again.windowUntil).toBe(c.windowUntil);
    expect(await count('supervisor.alert', 'O-WELLNESS-MISSED')).toBe(0);
    expect(await count('notify.requested', 'FAMILY:F-WELLNESS-MISSED')).toBe(0);

    await attempt(id, c.id);
    expect(await byId(id, c.id)).toMatchObject({ status: 'MISSED', outcome: 'UNREACHABLE' });
    expect(await count('supervisor.alert', 'O-WELLNESS-MISSED')).toBe(1);
    expect(await count('notify.requested', 'FAMILY:F-WELLNESS-MISSED')).toBe(1);
    // Kişiye bildirim yeniden denemelerde yinelenmez.
    expect(await count('notify.requested', 'ELDER:P-WELLNESS')).toBe(1);
  });

  it.each([
    [15, 1],
    [120, 2],
  ])('S-B-118: pencere %s dk → %s deneme; sığmayan deneme yapılmaz, aile hemen öğrenir', async (windowMin, n) => {
    const id = await person();
    await plan(id, { windowMin });
    const c = await pending(id);
    for (let i = 0; i < n; i++) await attempt(id, c.id, 1);
    expect(await byId(id, c.id)).toMatchObject({ status: 'MISSED', outcome: 'UNREACHABLE' });
    expect(await count('notify.requested', 'FAMILY:F-WELLNESS-MISSED')).toBe(1);
  });

  it('S-B-118: yeniden deneme kuyrukta kaldı, pencere doldu → "ulaşılamadı" (hiç aranmadı değil)', async () => {
    const id = await person();
    await plan(id, { windowMin: 120 });
    const c = await pending(id);
    await attempt(id, c.id);
    await wellness.sweep(new Date((await byId(id, c.id)).dueAt));
    await movement(id, 'STEPS', new Date(c.dueAt), 200); // yerinde kontrol ayrı konu (S-B-120)
    await wellness.sweep(new Date(c.windowUntil));
    expect(await byId(id, c.id)).toMatchObject({ status: 'MISSED', outcome: 'UNREACHABLE' });
    expect(await outbox('notify.requested')).toContain('FAMILY:F-WELLNESS-MISSED');
    expect(await outbox('notify.requested')).not.toContain('FAMILY:F-WELLNESS-NOT-CALLED');
    expect(await events.queue()).toEqual([]);
  });

  it('S-B-118: event.closed yeniden teslim edilirse başlamış yeni deneme geri alınmaz', async () => {
    const id = await person();
    await plan(id, { windowMin: 480 });
    const c = await pending(id);
    await attempt(id, c.id);
    const old = (await events.all())[0]!;
    await wellness.sweep(new Date((await byId(id, c.id)).dueAt));
    const running = await byId(id, c.id);
    await wellness.onEventClosed({ id: old.id, confirmedOutcome: 'UNREACHABLE', closedAt: c.dueAt });
    expect(await byId(id, c.id)).toEqual(running);
  });

  it('S-B-118: aile planı değiştirince süren yeniden deneme silinmez; planı kapatınca silinir', async () => {
    const id = await person();
    await plan(id, { windowMin: 480 });
    const c = await pending(id);
    const at = await attempt(id, c.id);
    await wellness.setPlan(OWNER, id, { localTime: '15:00' }, at);
    expect(await byId(id, c.id)).toMatchObject({ status: 'SCHEDULED', outcome: 'UNREACHABLE' });
    await wellness.setPlan(OWNER, id, { enabled: false }, at);
    expect(await wellness.checks({ personId: id })).toEqual([]);
  });

  it('S-B-118: 2. denemede ulaşılırsa DONE_OK; aileye "görüşemedik" gitmez', async () => {
    const id = await person();
    await plan(id, { windowMin: 120 });
    const c = await pending(id);
    await attempt(id, c.id);
    await wellness.sweep(new Date((await byId(id, c.id)).dueAt));
    const [q] = await events.queue();
    await chain.claim(q!.id, OP);
    await chain.stepResult(q!.id, 1, OP, { result: 'REACHED', assessment: 'OK' });
    await chain.close(q!.id, OP, { outcome: 'OK' });
    await h.worker().drain();
    expect(await byId(id, c.id)).toMatchObject({ status: 'DONE_OK' });
    expect(await outbox('notify.requested')).not.toContain('FAMILY:F-WELLNESS-MISSED');
  });
});

describe('S-B-119 arama hiç üstlenilmez', () => {
  /** windowMin 15; geri arama kuyrukta kalır, pencere dolar. Kişi hareketli: yerinde kontrol açılmaz. */
  async function windowMissed() {
    const id = await person();
    await plan(id, { windowMin: 15 });
    const { check } = await sweepDue(id);
    await movement(id, 'STEPS', new Date(check.dueAt), 200);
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

  // Kod F-WELLNESS-MISSED değil: o metin "telefonu açmadı" der, oysa kişi hiç aranmadı.
  it('S-B-119: pencere operatör yokluğundan dolarsa aileye "arayamadık" haberi bir kez gider', async () => {
    const { until } = await windowMissed();
    await wellness.sweep(new Date(until.getTime() + 60_000));
    const sent = await outbox('notify.requested');
    expect(sent.filter((c) => c === 'FAMILY:F-WELLNESS-NOT-CALLED')).toHaveLength(1);
    expect(sent).not.toContain('FAMILY:F-WELLNESS-MISSED');
  });

  it('S-B-119: kesinti sonrası penceresi geçmiş dönem için arama açılmaz; amir ve aile öğrenir', async () => {
    const id = await person();
    await plan(id, { windowMin: 15 });
    const c = await pending(id);
    await movement(id, 'STEPS', new Date(c.dueAt), 200);
    await wellness.sweep(after(c.windowUntil, 300));
    expect(await events.all()).toEqual([]);
    expect((await wellness.checks({ personId: id, status: ['MISSED'] }))[0]).toMatchObject({ outcome: 'WINDOW' });
    expect(await outbox('notify.requested')).toEqual(['FAMILY:F-WELLNESS-NOT-CALLED']);
    expect(await outbox('supervisor.alert')).toContain('O-WELLNESS-MISSED');
  });

  it('S-B-119: arama kuyruktayken kişi yardım istedi, pencere doldu → "arayamadık" denmez, SOS açık kalır', async () => {
    const id = await person();
    await plan(id, { windowMin: 15 });
    const { check } = await sweepDue(id);
    await deliver('SOS', id);
    await wellness.sweep(new Date(check.windowUntil));
    expect((await wellness.checks({ personId: id })).find((x) => x.id === check.id)).toMatchObject({
      status: 'SKIPPED',
      outcome: 'OPEN_EVENT',
    });
    expect(await events.queue()).toMatchObject([{ type: 'SOS', priority: 1 }]);
    expect(await outbox('notify.requested')).not.toContain('FAMILY:F-WELLNESS-NOT-CALLED');
  });

  it('S-B-119: görüşüldü ama sonuç iletisi gecikti, pencere doldu → DONE_OK, "arayamadık" yok', async () => {
    const id = await person();
    await plan(id, { windowMin: 15 });
    const { check } = await sweepDue(id);
    await events.claim(check.eventId!, OP);
    await events.closeByOperator(check.eventId!, OP, 'OK');
    await wellness.sweep(new Date(check.windowUntil)); // event.closed henüz teslim edilmedi
    await h.worker().drain();
    expect((await wellness.checks({ personId: id })).find((x) => x.id === check.id)!.status).toBe('DONE_OK');
    expect(await outbox('notify.requested')).not.toContain('FAMILY:F-WELLNESS-NOT-CALLED');
    expect(
      await h.rows("SELECT 1 FROM audit.log WHERE action = 'wellness.done' AND entity_id = $1", [id]),
    ).toHaveLength(1);
  });

  it('S-B-119: hesap kapanınca geri çekilen arama "yapıldı" sayılmaz', async () => {
    const id = await person();
    await plan(id);
    const { check } = await sweepDue(id);
    await events.closeBySystem(check.eventId!, 'SUPPRESSED', 'ACCOUNT_TERMINATED');
    await h.worker().drain();
    expect((await wellness.checks({ personId: id })).find((x) => x.id === check.id)).toMatchObject({
      status: 'SKIPPED',
      outcome: 'NOT_PROTECTED',
    });
  });

  it('S-B-119: olayı açıp satırı işaretlemeden ölen süreç → sonraki tarama aynı olaya bağlanır', async () => {
    const id = await person();
    await plan(id);
    const c = await pending(id);
    await events.raiseCallback(id, `wellness:${c.id}:0`, 'düzenli arama (yanınızdayız)', {
      exclusive: true,
      passive: true,
    });
    await wellness.sweep(new Date(c.dueAt));
    const [ev] = await events.all();
    expect((await wellness.checks({ personId: id })).find((x) => x.id === c.id)).toMatchObject({
      status: 'IN_PROGRESS',
      eventId: ev!.id,
    });
    expect(await events.all()).toHaveLength(1);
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

  it('S-B-119: pencere kaçtı ve 24 saat hareket yok → yerinde kontrol açılmalı', async () => {
    const id = await person();
    await paired(id);
    const now = new Date();
    await missed(id, 'WINDOW', new Date(now.getTime() - 3600_000));
    await wellness.welfareSweep(now);
    expect((await events.queue()).map((e) => e.type)).toEqual(['WELFARE_CHECK']);
  });

  // Karar (T-113): cihazı olmayan kişide "hareket yok" bir şey söylemez; operatör yetişemedi diye P2 açılmaz.
  it.each([
    ['WINDOW', 'cihazı yok', undefined, 0],
    ['WINDOW', 'cihazı kaldırılmış', 'revoked_at', 0],
    ['WINDOW', 'cihazı emekli', 'retired_at', 0],
    ['UNREACHABLE', 'cihazı kaldırılmış', 'revoked_at', 1],
  ] as const)('S-B-119: %s, %s → yerinde kontrol sayısı doğru', async (outcome, _ad, off, count) => {
    const id = await person();
    if (off) await paired(id, off);
    const now = new Date();
    await missed(id, outcome, new Date(now.getTime() - 3600_000));
    expect(await wellness.welfareSweep(now)).toBe(count);
  });

  it('S-B-119: 7 kişinin penceresi kaçtı → turda en çok 5 yerinde kontrol, eskisi önce; ulaşılamayan sınıra girmez', async () => {
    const now = new Date();
    const ids: string[] = [];
    for (let i = 0; i < 7; i++) {
      const id = await person({ kind: 'FAMILY', id: `fam-${i}` }); // hesap başına kişi sınırı
      await paired(id);
      await missed(id, 'WINDOW', new Date(now.getTime() - (i + 1) * 3600_000));
      ids.unshift(id); // en eski kaçırma başta
    }
    const unreachable = await person();
    await missed(unreachable, 'UNREACHABLE', new Date(now.getTime() - 60_000));
    const queued = async () => (await events.queue()).map((e) => e.protectedPersonId).sort();
    expect(await wellness.welfareSweep(now)).toBe(6);
    expect(await queued()).toEqual([...ids.slice(0, 5), unreachable].sort());
    expect(await wellness.welfareSweep(after(now, 1))).toBe(2);
    expect(await queued()).toEqual([...ids, unreachable].sort());
    expect(await wellness.welfareSweep(after(now, 2))).toBe(0);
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

  // Karar: docs/07 S4.10.
  it.each([['HOSPITAL'], ['TRAVEL']])('S-B-123: mod %s iken arama açılmaz, kimseye bildirim gitmez', async (mode) => {
    expect(await held(mode)).toMatchObject({ status: 'SKIPPED', outcome: 'ON_HOLD', eventId: null });
    expect(await events.queue()).toEqual([]);
    expect(await outbox('notify.requested')).toEqual([]);
    expect(await outbox('supervisor.alert')).toEqual([]);
  });

  const hold = (id: string, until: string) =>
    h.pg.query("UPDATE profile.protected_person SET hold_mode = 'HOSPITAL', hold_until = $2 WHERE id = $1", [
      id,
      until,
    ]);

  it('S-B-123: modun süresi dolmuşsa arama açılır', async () => {
    const id = await person();
    await plan(id);
    await hold(id, '2026-11-10T00:00:00Z');
    expect((await sweepDue(id)).check).toMatchObject({ status: 'IN_PROGRESS' });
  });

  it('S-B-123: arama kuyruktayken mod açıldı → geri çekilir; aile ve amir uyarılmaz', async () => {
    const id = await person();
    await plan(id);
    const { check, at } = await sweepDue(id);
    await hold(id, '2027-05-01T00:00:00Z');
    await wellness.sweep(at);
    expect((await wellness.checks({ personId: id })).find((x) => x.id === check.id)).toMatchObject({
      status: 'SKIPPED',
      outcome: 'ON_HOLD',
    });
    expect(await events.queue()).toEqual([]);
    await h.worker().drain();
    await wellness.sweep(new Date(check.windowUntil));
    expect(await outbox('notify.requested')).not.toContain('FAMILY:F-WELLNESS-NOT-CALLED');
    expect(await outbox('supervisor.alert')).toEqual([]);
  });

  it('S-B-123: operatör görüşürken mod açılırsa dönem geri çekilmez', async () => {
    const id = await person();
    await plan(id);
    const { check, at } = await sweepDue(id);
    await chain.claim(check.eventId!, OP);
    await hold(id, '2027-05-01T00:00:00Z');
    await wellness.sweep(at);
    expect((await wellness.checks({ personId: id })).find((x) => x.id === check.id)!.status).toBe('IN_PROGRESS');
  });

  it('S-B-123: kaçırılan aramadan sonra mod açıldı → yerinde kontrol denenmez (denetim dolmaz)', async () => {
    const id = await person();
    const now = new Date();
    await missed(id, 'WINDOW', new Date(now.getTime() - 3600_000));
    await hold(id, new Date(now.getTime() + DAY).toISOString());
    expect(await wellness.welfareSweep(now)).toBe(0);
    expect(
      await h.rows("SELECT 1 FROM audit.log WHERE action = 'event.suppressed' AND entity_id LIKE 'welfare-%'"),
    ).toEqual([]);
  });
});
