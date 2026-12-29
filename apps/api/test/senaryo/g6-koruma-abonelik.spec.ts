import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { parse } from 'yaml';

import { kvkkNoticeVersionOf } from '../../src/modules/billing/legal-texts';
import { IyzicoProvider } from '../../src/modules/billing/providers/iyzico';
import { registryOf } from '../../src/modules/billing/providers/registry';
import { StripeProvider } from '../../src/modules/billing/providers/stripe';
import { ChainService } from '../../src/modules/chain/chain.service';
import { loadProcedures } from '../../src/modules/chain/procedures';
import { DEVICE_TOKEN_ALARM_GRACE_SEC } from '../../src/modules/device/device-token';
import { RecordingPush } from '../../src/modules/device/push.port';
import { NotifyService } from '../../src/modules/notify/notify.service';
import type { Actor } from '../../src/modules/profile/contacts';
import { FakeProvider } from '../../src/modules/telephony/fake-cpaas';
import { WellnessService } from '../../src/modules/wellness/wellness.service';
import { createHarness, type Harness, sig } from '../support/harness';
import {
  ago,
  ahead,
  audits,
  CANCELED,
  clearHooks,
  codes,
  config,
  DAY,
  errorOf,
  HOUR,
  IYZ,
  MIN,
  PAY,
  pay,
  row,
  setSub,
  type Signed,
  signup,
  STRIPE,
  subCodes,
  SUSPENDED,
  type World,
  world,
} from './g6-kurulum';

/** g6: deneme, bekleme, askı ve iptalin korumaya ve acil olaylara etkisi (S-C-039 … S-C-059). */
const OP = 'op-1';
let h: Harness;
let w: World;
beforeAll(async () => {
  h = await createHarness();
});
beforeEach(async () => {
  await h.reset();
  await clearHooks(h);
  w = world(h);
});
afterEach(() => {
  vi.restoreAllMocks();
});
afterAll(async () => {
  await h.close();
});

const PENDING = (left: number) => ({
  status: 'PAST_DUE',
  past_due_since: ago(7 * DAY - left),
  grace_until: ahead(left),
  suspended_at: null,
});
/** Cihaz sinyali gerçek yoldan (signal + outbox + olay motoru) geçer; kişinin son olayı döner. */
const send = async (personId: string, kind: string, extra: Record<string, unknown> = {}) => {
  await h.signals.accept([sig(kind, { protectedPersonId: personId, deviceId: 'saat-1', ...extra })]);
  await h.worker().drain();
  return (await w.events.all()).filter((e) => e.protectedPersonId === personId).at(-1);
};
/** Sinyali operatör kuyruğuna kadar getirir (düşme ve hareketsizlikte cihaz sorusu cevapsız kalır). */
const toQueue = async (personId: string, kind: string) => {
  const ev = await send(personId, kind, kind === 'INACTIVITY' ? { value: 45 } : {});
  if (ev?.state === 'DEVICE_PROMPT') {
    await w.timers.fire(ev.id, 'prompt-expire');
    await h.worker().drain();
  }
  const now = ev && (await w.events.get(ev.id));
  expect(now?.state).toBe('OPERATOR_QUEUE');
  return now!;
};
const finish = async (id: string, outcome: string) => {
  await w.events.claim(id, OP);
  await w.events.closeByOperator(id, OP, outcome, 'görüşüldü');
  await h.worker().drain();
  const ev = await w.events.get(id);
  expect(ev.state).toBe('CLOSED');
  return new Date((await h.rows<{ at: Date }>('SELECT closed_at AS at FROM event.event WHERE id = $1', [id]))[0]!.at);
};
const insertEvent = async (personId: string, type: string, priority: number, state = 'OPERATOR_QUEUE') => {
  const id = randomUUID();
  await h.pg.query(
    `INSERT INTO event.event (id, protected_person_id, type, priority, state, source_signal_ids, is_test)
     VALUES ($1, $2, $3, $4, $5, '{}', false)`,
    [id, personId, type, priority, state],
  );
  return id;
};
const closeRow = (id: string) =>
  h.pg.query("UPDATE event.event SET state = 'CLOSED', closed_at = now(), confirmed_outcome = 'OK' WHERE id = $1", [
    id,
  ]);

describe('deneme süresi ve olaylar', () => {
  it.each(['EMERGENCY', 'OK', 'FALSE_ALARM'])(
    'S-C-039: denemenin başında SOS → %s: bitiş takvimde kalır, ödeme mesajı yok',
    async (outcome) => {
      const r = await signup(w);
      const before = (await row(w, r)).trial_ends_at;
      const closed = await finish((await toQueue(r.protectedPersonId, 'SOS')).id, outcome);
      expect((await row(w, r)).trial_ends_at).toEqual(before);
      expect(await w.billing.sweep(ahead(4 * DAY, closed))).toBe(0);
      expect(await subCodes(w)).toEqual([]);
      expect(await w.billing.view(r.subscriptionId, ahead(4 * DAY, closed))).toMatchObject({
        status: 'TRIAL',
        protectionActive: true,
      });
    },
  );

  it.each([
    { type: 'SOS', outcome: 'OK', hours: 24 },
    { type: 'SOS', outcome: 'EMERGENCY', hours: 72 },
    { type: 'FALL', outcome: 'OK', hours: 24 },
    { type: 'FALL', outcome: 'EMERGENCY', hours: 72 },
  ])(
    'S-C-039: bitişe 2 saat kala $type $outcome → deneme kapanıştan $hours sa sonra biter, bildirim 1 kez',
    async (c) => {
      const r = await signup(w);
      await setSub(w, r, { started_at: ago(30 * DAY - 2 * HOUR), trial_ends_at: ahead(2 * HOUR) });
      const before = (await row(w, r)).trial_ends_at;
      const ev = await toQueue(r.protectedPersonId, c.type);
      await w.billing.sweep(ahead(MIN));
      expect((await row(w, r)).trial_ends_at).toEqual(before); // olay sürerken deneme sonu yazılmaz
      expect(await subCodes(w)).toEqual([]);
      const closed = await finish(ev.id, c.outcome);
      const end = ahead(c.hours * HOUR, closed);
      expect((await w.billing.view(r.subscriptionId)).trialEndsAt).toBe(end.toISOString());
      expect(await w.billing.sweep(ago(1000, end))).toBe(0);
      expect(await subCodes(w)).toEqual([]);
      expect(await w.billing.sweep(end)).toBe(1);
      await w.billing.sweep(ahead(HOUR, end));
      expect(await subCodes(w)).toEqual(['F-SUB-TRIAL-ENDED']);
      expect(await w.billing.view(r.subscriptionId, end)).toMatchObject({
        status: 'PAST_DUE',
        protectionActive: true,
        until: ahead(7 * DAY, end).toISOString(),
      });
    },
  );

  it('S-C-039: hareketsizlik deneme sonunu değiştirmez (kurul kararı)', async () => {
    const r = await signup(w);
    const before = (await row(w, r)).trial_ends_at;
    await finish((await toQueue(r.protectedPersonId, 'INACTIVITY')).id, 'OK');
    expect((await row(w, r)).trial_ends_at).toEqual(before);
  });

  it('S-C-039: ikinci alarm: denemede bitiş yeni kapanışa göre ilerler; ödenmiş abonelikte dokunmaz', async () => {
    const r = await signup(w);
    await setSub(w, r, { started_at: ago(30 * DAY), trial_ends_at: ahead(10 * HOUR) }); // ilk alarm 14 saat önce kapandı
    const closed = await finish((await toQueue(r.protectedPersonId, 'SOS')).id, 'OK');
    expect((await row(w, r)).trial_ends_at).toEqual(ahead(24 * HOUR, closed));
    await pay(w, r);
    const paid = await row(w, r);
    await finish((await toQueue(r.protectedPersonId, 'SOS')).id, 'EMERGENCY');
    expect(await row(w, r)).toMatchObject({ status: 'ACTIVE', trial_ends_at: paid.trial_ends_at });
    expect(await subCodes(w)).toEqual([]);
  });

  it('S-C-040: ailenin deneme alarmı operatörde kapanınca deneme sürer', async () => {
    const r = await signup(w);
    const before = (await row(w, r)).trial_ends_at;
    const t = await w.profile.testSos(r.owner, r.protectedPersonId, undefined);
    const ev = (await w.events.all())[0]!;
    expect(ev).toMatchObject({ type: 'TEST', isTest: true });
    expect(t).toBeTruthy();
    await finish(ev.id, 'TEST');
    await w.billing.sweep(ahead(MIN));
    expect((await row(w, r)).trial_ends_at).toEqual(before);
    expect(await subCodes(w)).toEqual([]);
  });

  it.each(['BATTERY_LOW', 'WATCH_OFF', 'CONNECTION_LOST', 'COVERAGE_GAP', 'CALLBACK', 'FOLLOW_UP', 'WELFARE_CHECK'])(
    'S-C-040: %s olayı kuyruktan geçip kapansa da deneme sonunu değiştirmez',
    async (type) => {
      const r = await signup(w);
      const before = (await row(w, r)).trial_ends_at;
      const id = await insertEvent(r.protectedPersonId, type, 4);
      await h.pg.query(
        `INSERT INTO event.transition (id, event_id, from_state, to_state, actor_kind, at)
         VALUES (gen_random_uuid(), $1, 'CREATED', 'OPERATOR_QUEUE', 'SYSTEM', now())`,
        [id],
      );
      await closeRow(id);
      expect(await w.billing.onEventClosed(id)).toBe(false);
      expect((await row(w, r)).trial_ends_at).toEqual(before);
    },
  );
});

describe('süren olay ve koruma', () => {
  it.each([
    { durum: 'deneme bitti', set: () => ({ trial_ends_at: ago(HOUR) }), code: 'F-SUB-TRIAL-ENDED' },
    { durum: 'bekleme bitti', set: () => PENDING(-HOUR), code: 'F-SUB-SUSPENDED' },
  ])('S-C-041: $durum, SOS açık → iki taramada mesaj yok; kapanınca $code', async ({ set, code }) => {
    const r = await signup(w);
    const ev = await toQueue(r.protectedPersonId, 'SOS');
    await setSub(w, r, { ...set(), started_at: ago(40 * DAY) });
    for (let i = 0; i < 2; i++) expect(await w.billing.sweep()).toBe(0);
    await w.events.claim(ev.id, OP);
    expect(await w.billing.sweep()).toBe(0); // operatördeyken de
    expect(await subCodes(w)).toEqual([]);
    expect((await w.billing.view(r.subscriptionId)).protectionActive).toBe(true);
    await w.events.closeByOperator(ev.id, OP, 'OK', 'görüşüldü');
    await h.worker().drain();
    expect(await w.billing.sweep(ahead(1000))).toBe(1);
    expect(await subCodes(w)).toEqual([code]);
  });

  const types = [
    { type: 'SOS', priority: 1 },
    { type: 'FOLLOW_UP', priority: 4 },
    { type: 'CALLBACK', priority: 4 },
  ];
  const spans = [
    { sure: '6 gün 23 sa', ms: 7 * DAY - HOUR },
    { sure: '7 gün 1 sn', ms: 7 * DAY + 1000 },
    { sure: '8 gün', ms: 8 * DAY },
    { sure: '30 gün', ms: 30 * DAY },
  ];
  it.each(types.flatMap((t) => spans.map((s) => ({ ...t, ...s }))))(
    'S-C-042: $type (P$priority) açık, deneme $sure önce bitti → koruma açık; 7 gün bildirimden başlar',
    async ({ type, priority, ms }) => {
      const r = await signup(w);
      const id = await insertEvent(r.protectedPersonId, type, priority);
      await setSub(w, r, { started_at: ago(30 * DAY + ms), trial_ends_at: ago(ms) });
      expect(await w.billing.sweep()).toBe(0);
      for (const kind of ['WEAROS_WATCH', 'ANDROID_PHONE']) {
        const c = (await config(w, r.protectedPersonId, kind)).body;
        expect(c.subscription).toMatchObject({ status: 'PAYMENT_PENDING', protectionActive: true });
        expect(c.subscription.messageCode ?? '').not.toMatch(/SUB-OFF$/);
        expect(c.collect).toEqual({ location: true, health: true, passive: true });
      }
      expect(await subCodes(w)).toEqual([]);
      await closeRow(id);
      const now = new Date();
      expect(await w.billing.sweep(now)).toBe(1);
      expect(await subCodes(w)).toEqual(['F-SUB-TRIAL-ENDED']);
      expect(await w.billing.view(r.subscriptionId, now)).toMatchObject({
        protectionActive: true,
        until: ahead(7 * DAY, now).toISOString(),
      });
    },
  );

  // Aile uyarılmadan "askıda" görünmez: 7 gün taramanın gönderdiği bildirimden başlar (lifecycle.ts effective).
  it('S-C-042: olay kapandı, tarama henüz çalışmadı → cihaz "koruma kapalı" göstermez', async () => {
    const r = await signup(w);
    const id = await insertEvent(r.protectedPersonId, 'FOLLOW_UP', 4);
    await setSub(w, r, { started_at: ago(38 * DAY), trial_ends_at: ago(8 * DAY) });
    await closeRow(id);
    expect((await config(w, r.protectedPersonId)).body.subscription.protectionActive).toBe(true);
  });

  it.each([
    { kind: 'WEAROS_WATCH', code: 'W-SUB-OFF' },
    { kind: 'ANDROID_PHONE', code: 'P-SUB-OFF' },
    { kind: 'IOS_PHONE', code: 'P-SUB-OFF' },
  ])('S-C-044: bekleme bitince $kind → $code, izleme durur, ETag değişir, bildirim 1 kez', async ({ kind, code }) => {
    const r = await signup(w);
    await setSub(w, r, PENDING(HOUR));
    const before = await config(w, r.protectedPersonId, kind);
    expect(before.body.subscription).toMatchObject({ status: 'PAYMENT_PENDING', protectionActive: true });
    const at = ahead(HOUR + 1000);
    expect(await w.billing.sweep(at)).toBe(1);
    expect(await w.billing.sweep(ahead(HOUR, at))).toBe(0);
    expect((await row(w, r)).suspended_at).toEqual(at);
    expect(await subCodes(w)).toEqual(['F-SUB-SUSPENDED']);
    const after = await config(w, r.protectedPersonId, kind, at);
    expect(after.body.subscription).toEqual({
      status: 'SUSPENDED',
      protectionActive: false,
      until: null,
      messageCode: code,
    });
    expect(after.body.messages[code]!.text).toBeTruthy();
    expect(after.body.collect).toEqual({ location: false, health: false, passive: false });
    expect(after.etag).not.toBe(before.etag);
  });
});

describe('koruma kapalıyken alarm', () => {
  const states = [
    { durum: 'SUSPENDED', set: SUSPENDED, off: true },
    { durum: 'CANCELED', set: CANCELED, off: true },
    { durum: 'PAYMENT_PENDING', set: () => PENDING(3 * DAY), off: false },
  ];
  it.each(states.flatMap((s) => ['SOS', 'FALL'].map((kind) => ({ ...s, kind }))))(
    'S-C-045: $durum iken $kind → olay açılır, kuyruğa düşer; operatör abonelik durumunu görür',
    async ({ durum, set, off, kind }) => {
      const r = await signup(w);
      await setSub(w, r, set());
      const ev = await toQueue(r.protectedPersonId, kind);
      expect(ev).toMatchObject({ type: kind, priority: 1, isTest: false });
      const chain = new ChainService(h.db, w.events, loadProcedures('TR'));
      const v = await chain.claim(ev.id, OP);
      expect(v.event.operatorId).toBe(OP);
      expect(v.chain!.steps.length).toBeGreaterThan(0);
      expect(v.subscription).toEqual({ status: durum, protectionActive: !off });
      expect(await subCodes(w)).toEqual([]); // alarm sırasında ödeme mesajı yok
    },
  );

  it.each(states)('S-C-045: $durum iken hareketsizlik → izleme abonelikle çalışır (kapalı: $off)', async (s) => {
    const r = await signup(w);
    await setSub(w, r, s.set());
    if (!s.off) {
      expect((await toQueue(r.protectedPersonId, 'INACTIVITY')).type).toBe('INACTIVITY');
      return;
    }
    expect(await send(r.protectedPersonId, 'INACTIVITY', { value: 45 })).toBeUndefined();
    expect(
      await h.rows("SELECT data FROM audit.log WHERE action = 'event.passive_skipped' ORDER BY id DESC LIMIT 1"),
    ).toEqual([{ data: { type: 'INACTIVITY', reason: 'PROTECTION_OFF' } }]);
    // Sinyal yine de kayıtlı: olay kaybı yok.
    expect(await h.rows("SELECT 1 FROM signal.signal WHERE kind = 'INACTIVITY'")).toHaveLength(1);
  });

  it.each([
    { kalan: '6 gün', ms: 6 * DAY },
    { kalan: '1 dk', ms: MIN },
  ])(
    'S-C-046: beklemenin bitmesine $kalan kala SOS → P1, aileye acil bildirim; ödeme mesajı olaydan sonra',
    async (c) => {
      const r = await signup(w);
      await setSub(w, r, PENDING(c.ms));
      await h.pg.query(
        `INSERT INTO profile.contact (id, protected_person_id, role, priority, phone_e164)
       VALUES (gen_random_uuid(), $1, 'CONTACT', 1, '+905550000021')`,
        [r.protectedPersonId],
      );
      const cpaas = new FakeProvider({ stepMs: 1, talkMs: 1, transport: async () => undefined });
      const notify = new NotifyService(h.db, new RecordingPush(), null, cpaas, { NOTIFY_SWEEP_MS: '0' });
      notify.subscribe();
      try {
        const ev = await toQueue(r.protectedPersonId, 'SOS');
        await notify.settled();
        expect(ev.priority).toBe(1);
        const sent = await h.rows<{ code: string; channel: string }>(
          'SELECT code, channel FROM notify.notification WHERE event_id = $1',
          [ev.id],
        );
        expect(sent.filter((x) => x.code === 'F-EVT-SOS').map((x) => x.channel)).toContain('SMS');
        // Bekleme olay sürerken dolar: koruma ve operatör zinciri kesilmez.
        const late = ahead(c.ms + MIN);
        expect(await w.billing.sweep(late)).toBe(0);
        expect((await w.billing.view(r.subscriptionId, late)).protectionActive).toBe(true);
        expect(await subCodes(w)).toEqual([]);
        await finish(ev.id, 'EMERGENCY');
        expect(await w.billing.sweep(late)).toBe(1);
        expect(await subCodes(w)).toEqual(['F-SUB-SUSPENDED']);
      } finally {
        await notify.settled();
        notify.onModuleDestroy();
      }
    },
  );

  it.each([
    { sonra: '1 dk', ms: MIN, expired: false },
    { sonra: '30 gün', ms: 30 * DAY, expired: false },
    { sonra: '1 yıl + 1 gün (token süresi doldu)', ms: 366 * DAY, expired: true },
  ])('S-C-047: iptalden $sonra SOS → cihaz tanınır, olay açılır, operatör "iptal" bilgisini görür', async (c) => {
    const r = await signup(w);
    const now = new Date();
    const { code } = await w.enrollment.createInvite(r.protectedPersonId, now);
    const deviceId = randomUUID();
    const dev = await w.enrollment.enroll({ inviteCode: code, deviceId, kind: 'WEAROS_WATCH' }, 'ip', now);
    expect((await w.billing.cancel(r.owner, r.protectedPersonId, now)).status).toBe('CANCELED');
    const p = await w.enrollment.authenticate(
      `Bearer ${dev.body.token}`,
      ahead(c.ms, now),
      DEVICE_TOKEN_ALARM_GRACE_SEC,
    );
    expect(p).toMatchObject({ deviceId, protectedPersonId: r.protectedPersonId });
    expect(!!p.tokenExpired).toBe(c.expired);
    await setSub(w, r, { canceled_at: ago(c.ms) });
    const ev = await send(r.protectedPersonId, 'SOS', { deviceId });
    expect(ev).toMatchObject({ type: 'SOS', state: 'OPERATOR_QUEUE', priority: 1 });
    const view = await new ChainService(h.db, w.events, loadProcedures('TR')).get(ev!.id);
    expect(view.subscription).toEqual({ status: 'CANCELED', protectionActive: false });
  });

  it.each([
    { durum: 'SUSPENDED', set: SUSPENDED, status: 'SKIPPED', outcome: 'NOT_PROTECTED' },
    { durum: 'CANCELED', set: CANCELED, status: 'SKIPPED', outcome: 'NOT_PROTECTED' },
    { durum: 'PAYMENT_PENDING', set: () => PENDING(3 * DAY), status: 'IN_PROGRESS', outcome: null },
  ])('S-C-048: $durum iken düzenli arama zamanı → $status', async ({ set, status, outcome }) => {
    const r = await signup(w);
    const wellness = new WellnessService(h.db, h.outbox, w.events, w.profile);
    await wellness.setPlan(r.owner, r.protectedPersonId, { frequency: 'DAILY', localTime: '11:00', channel: 'BOTH' });
    await setSub(w, r, set());
    await h.pg.exec(
      "UPDATE event.check_call SET due_at = now() - interval '1 minute', window_until = now() + interval '1 hour'",
    );
    await wellness.sweep(new Date());
    const [c] = await wellness.checks({ personId: r.protectedPersonId, status: [status as never] });
    expect(c).toMatchObject({ status, outcome });
    const calls = (await w.events.all()).filter((e) => e.type === 'CALLBACK');
    expect(calls).toHaveLength(outcome ? 0 : 1);
    expect((await codes(w)).includes('P-WELLNESS')).toBe(!outcome);
  });

  it.each(['WEAROS_WATCH', 'ANDROID_PHONE'])('S-C-049: askıdan ödemeyle dönüş (%s) → koruma açılır', async (kind) => {
    const r = await signup(w);
    await setSub(w, r, SUSPENDED());
    const off = await config(w, r.protectedPersonId, kind);
    expect(off.body.subscription.protectionActive).toBe(false);
    const s = await w.billing.checkoutForPerson(r.owner, r.protectedPersonId, PAY);
    expect((await w.billing.view(r.subscriptionId)).effectiveStatus).toBe('SUSPENDED'); // ödeme bitmeden açılmaz
    await w.billing.fakePay(s.checkoutRef, {});
    expect(await row(w, r)).toMatchObject({ status: 'ACTIVE', suspended_at: null, grace_until: null });
    const on = await config(w, r.protectedPersonId, kind);
    expect(on.body.subscription).toMatchObject({ protectionActive: true, messageCode: null });
    expect(on.body.collect.passive).toBe(true);
    expect(on.etag).not.toBe(off.etag);
    // Pasif izleme de geri gelir.
    expect((await toQueue(r.protectedPersonId, 'INACTIVITY')).type).toBe('INACTIVITY');
  });
});

describe('kişi ekleme sınırı', () => {
  const consents = { kvkkNoticeVersion: kvkkNoticeVersionOf(), explicitConsent: true };
  const me: Actor = { kind: 'FAMILY', id: 'fam-cok' };
  const summary = () =>
    h.rows<{ status: string; n: number }>(
      'SELECT status, count(*)::int AS n FROM profile.subscription GROUP BY status ORDER BY status DESC',
    );

  it.each([
    { n: 1, ok: 1 },
    { n: 4, ok: 4 },
    { n: 5, ok: 4 },
    { n: 50, ok: 4 },
  ])('S-C-050: art arda $n kişi → $ok kabul, tek deneme, fazlası 409', async ({ n, ok }) => {
    const out: string[] = [];
    for (let i = 0; i < n; i++) out.push(await errorOf(w.profile.add(me, { displayName: `Kişi ${i}`, consents })));
    expect(out.filter((x) => x === 'ok')).toHaveLength(ok);
    expect(out.slice(ok).every((x) => x === '409:F-ERR-PERSON-LIMIT')).toBe(true);
    expect(await summary()).toEqual([
      { status: 'TRIAL', n: 1 },
      ...(ok > 1 ? [{ status: 'PAST_DUE', n: ok - 1 }] : []),
    ]);
  });

  it('S-C-050: 10 eşzamanlı ekleme → sınır ve tek deneme korunur', async () => {
    const out = await Promise.all(
      Array.from({ length: 10 }, (_, i) => errorOf(w.profile.add(me, { displayName: `Kişi ${i}`, consents }))),
    );
    expect(out.filter((x) => x === 'ok')).toHaveLength(4);
    expect((await summary())[0]).toEqual({ status: 'TRIAL', n: 1 });
  });

  it('S-C-050: iptal edip yeniden ekleyen ikinci denemeyi alamaz', async () => {
    const a = await w.profile.add(me, { displayName: 'A', consents });
    await w.billing.cancel(me, a.id);
    const b = await w.profile.add(me, { displayName: 'B', consents });
    expect(b.subscription).toMatchObject({ effectiveStatus: 'PAYMENT_PENDING', protectionActive: true });
    expect(await errorOf(w.profile.add(me, { displayName: 'C' }))).toBe('400:F-ERR-KVKK-VERSION');
  });
});

describe('iptal', () => {
  it.each([
    { once: 'TRIAL', status: 'CANCELED', on: false, atProvider: 0 },
    { once: 'ACTIVE', status: 'CANCELING', on: true, atProvider: 1 },
    { once: 'PAST_DUE', status: 'CANCELED', on: false, atProvider: 1 },
  ])('S-C-051: $once iken tek tık iptal → $status', async ({ once, status, on, atProvider }) => {
    const r = await signup(w);
    if (once !== 'TRIAL') await pay(w, r);
    if (once === 'PAST_DUE') await setSub(w, r, PENDING(3 * DAY));
    const v = await w.billing.cancel(r.owner, r.protectedPersonId);
    expect(v).toMatchObject({ effectiveStatus: status, protectionActive: on });
    expect(w.fake.canceled.length + w.fake.cancelAtPeriodEnd.size).toBe(atProvider);
    for (const [kind, code] of [
      ['WEAROS_WATCH', 'W-SUB-OFF'],
      ['ANDROID_PHONE', 'P-SUB-OFF'],
    ] as const)
      expect((await config(w, r.protectedPersonId, kind)).body.subscription).toMatchObject({
        protectionActive: on,
        messageCode: on ? null : code,
      });
    // T-113: koruma hemen durduysa "bugüne kadar sürer" değil, durduğu söylenir.
    expect(await subCodes(w)).toEqual(
      on ? ['F-CANCEL-CONFIRM', 'F-CANCEL-MEMBERS'] : ['F-CANCEL-CONFIRM-NOW', 'F-CANCEL-ENDED'],
    );
  });

  it.each([
    { type: 'payment.succeeded', outcome: 'terminal', provider: 0 },
    { type: 'payment.failed', outcome: 'terminal', provider: 0 },
    { type: 'subscription.canceled', outcome: 'terminal', provider: 0 },
    { type: 'checkout.completed', outcome: 'double_charge', provider: 1 },
  ])('S-C-053: iptalden sonra $type → $outcome, CANCELED kalır', async ({ type, outcome, provider }) => {
    const r = await signup(w);
    await w.billing.cancel(r.owner, r.protectedPersonId);
    const hook = w.fake.webhook({
      id: `evt-gec-${type}`,
      type: type as never,
      created: Date.now() + 1000,
      subscriptionId: r.subscriptionId,
      ...(type === 'checkout.completed' ? { subscriptionRef: 'ref-yeni', checkoutRef: 'cs-eski' } : {}),
    });
    expect((await w.billing.webhook(hook)).outcome).toBe(outcome);
    expect(await w.billing.view(r.subscriptionId)).toMatchObject({ status: 'CANCELED', protectionActive: false });
    // İptalden sonra ödenen eski sayfa: iade için işaretlenir, sağlayıcıdaki abonelik kapatılır.
    expect(w.fake.canceled).toHaveLength(provider);
    expect(await audits(w, r, 'subscription.double_charge')).toBe(provider);
  });

  it.each([
    { kesinti: 'ağ hatası', reply: () => Promise.reject(new TypeError('fetch failed')) },
    { kesinti: 'HTTP 500', reply: async () => new Response('{}', { status: 500 }) },
    { kesinti: 'HTTP 429', reply: async () => new Response('{}', { status: 429 }) },
  ])('S-C-054: iptalde sağlayıcı $kesinti → 502; durum, koruma ve bildirim değişmez', async ({ reply }) => {
    w = world(h, registryOf({ US: new StripeProvider(STRIPE, reply as typeof fetch) }));
    const r = await signup(w, { country: 'US' });
    await setSub(w, r, {
      status: 'ACTIVE',
      provider: 'STRIPE',
      provider_subscription_ref: 'sub_1',
      renews_at: ahead(20 * DAY),
    });
    const before = await row(w, r);
    expect(await errorOf(w.billing.cancel(r.owner, r.protectedPersonId))).toBe('502:F-ERR-PROVIDER-UNREACHABLE');
    expect(await row(w, r)).toEqual(before);
    expect(await subCodes(w)).toEqual([]);
    expect((await w.billing.view(r.subscriptionId)).effectiveStatus).toBe('ACTIVE');
  });

  /** iyzico: abonelik bitmişse iptal çağrısı hata, durum sorgusu CANCELED döner. */
  const iyzico = (alreadyEnded: boolean) => {
    let ended = alreadyEnded;
    const f = (async (url: string) => {
      if (String(url).endsWith('/cancel')) {
        if (ended) return Response.json({ status: 'failure', errorCode: '201457' }, { status: 422 });
        ended = true;
        return Response.json({ status: 'success' });
      }
      return Response.json({
        status: 'success',
        data: { items: [{ subscriptionStatus: ended ? 'CANCELED' : 'ACTIVE' }] },
      });
    }) as unknown as typeof fetch;
    w = world(h, registryOf({ TR: new IyzicoProvider(IYZ, f) }));
  };
  const iyzicoPaid = async () => {
    const r = await signup(w);
    await setSub(w, r, {
      status: 'ACTIVE',
      provider: 'IYZICO',
      provider_subscription_ref: 'isub-1',
      renews_at: ahead(20 * DAY),
    });
    return r;
  };

  it('S-C-055: iyzico panelinden iptal edilmiş abonelik yerelde de iptal edilir', async () => {
    iyzico(true);
    const r = await iyzicoPaid();
    expect(await w.billing.cancel(r.owner, r.protectedPersonId)).toMatchObject({
      effectiveStatus: 'CANCELING',
      protectionActive: true,
      cancelUndoable: false,
    });
  });

  it('S-C-055: sağlayıcı iptal etti ama yerel yazım başarısız → yeniden deneme tamamlar', async () => {
    iyzico(false);
    const r = await iyzicoPaid();
    vi.spyOn(h.outbox, 'publish').mockRejectedValueOnce(new Error('veritabanı koptu'));
    await expect(w.billing.cancel(r.owner, r.protectedPersonId)).rejects.toThrow();
    expect((await row(w, r)).cancel_at).toBeNull(); // yarım kayıt yok
    expect((await w.billing.cancel(r.owner, r.protectedPersonId)).effectiveStatus).toBe('CANCELING');
    expect(await subCodes(w)).toEqual(['F-CANCEL-CONFIRM', 'F-CANCEL-MEMBERS']);
  });

  it.each(
    ['DEVICE_PROMPT', 'OPERATOR_QUEUE', 'OPERATOR_ASSIGNED', 'CONTACT_CHAIN', 'DISPATCH'].flatMap((state) =>
      [1, 2].map((priority) => ({ state, priority })),
    ),
  )(
    'S-C-056: açık P$priority olay $state iken iptal → koruma sürer, kapanınca CANCELED',
    async ({ state, priority }) => {
      const r = await signup(w);
      const id = await insertEvent(r.protectedPersonId, 'FALL', priority, state);
      expect(await w.billing.cancel(r.owner, r.protectedPersonId)).toMatchObject({
        status: 'TRIAL',
        effectiveStatus: 'CANCELING',
        protectionActive: true,
      });
      for (const at of [new Date(), ahead(2 * DAY)]) {
        expect(await w.billing.sweep(at)).toBe(0);
        const c = (await config(w, r.protectedPersonId, 'WEAROS_WATCH', at)).body.subscription;
        expect(c).toMatchObject({ protectionActive: true, messageCode: null });
      }
      expect((await h.rows<{ state: string }>('SELECT state FROM event.event WHERE id = $1', [id]))[0]!.state).toBe(
        state,
      );
      await closeRow(id);
      expect(await w.billing.sweep()).toBe(1);
      expect(await w.billing.view(r.subscriptionId)).toMatchObject({ status: 'CANCELED', protectionActive: false });
      expect((await subCodes(w)).at(-1)).toBe('F-CANCEL-ENDED');
    },
  );

  it.each([
    { olay: 'P4 geri arama', priority: 4, test: false },
    { olay: 'deneme alarmı', priority: 1, test: true },
  ])('S-C-056: açık $olay iptali bekletmez', async ({ priority, test }) => {
    const r = await signup(w);
    const id = await insertEvent(r.protectedPersonId, 'CALLBACK', priority);
    await h.pg.query('UPDATE event.event SET is_test = $2 WHERE id = $1', [id, test]);
    expect((await w.billing.cancel(r.owner, r.protectedPersonId)).status).toBe('CANCELED');
  });

  it('S-C-057: iptalden sonra doğrudan ödeme 404 / 409; yeniden başlatma aynı kişiyle geri döndürür', async () => {
    const r = await signup(w);
    await w.billing.cancel(r.owner, r.protectedPersonId);
    expect(await errorOf(w.billing.checkoutForPerson(r.owner, r.protectedPersonId, PAY))).toBe(
      '404:F-ERR-SUB-NONE-OPEN',
    );
    expect(await errorOf(w.billing.checkoutWithToken(r.subscriptionId, r.signupToken, PAY))).toBe(
      '409:F-ERR-SUB-CANCELED',
    );
    const v = await w.billing.restart(r.owner, r.protectedPersonId);
    expect(v).toMatchObject({ protectedPersonId: r.protectedPersonId, protectionActive: false }); // ikinci deneme yok
    const s = await w.billing.checkoutForPerson(r.owner, r.protectedPersonId, PAY);
    await w.billing.fakePay(s.checkoutRef, {});
    expect(await w.billing.status(r.owner, r.protectedPersonId)).toMatchObject({ id: v.id, effectiveStatus: 'ACTIVE' });
    expect((await config(w, r.protectedPersonId)).body.subscription.protectionActive).toBe(true);
    expect(await h.rows('SELECT 1 FROM profile.protected_person')).toHaveLength(1);
  });

  it('S-C-057: sözleşme sonradan ödeme ucunun 404 yanıtını tanımlar', () => {
    const file = join(__dirname, '../../../../packages/contracts/openapi.yaml');
    const spec = parse(readFileSync(file, 'utf8')) as {
      paths: Record<string, { post: { responses: Record<string, unknown> } }>;
    };
    const { responses } = spec.paths['/protected-persons/{id}/subscription/checkout']!.post;
    expect(Object.keys(responses)).toContain('404');
  });

  it.each([
    { once: 'ACTIVE', second: 'ok', status: 'CANCELING' },
    { once: 'TRIAL', second: '404:F-ERR-SUB-NONE-OPEN', status: 'CANCELED' },
  ])(
    'S-C-058: $once, sıralı iki iptal → ikinci $second; durum ve bildirim bir kez',
    async ({ once, second, status }) => {
      const r: Signed = await signup(w);
      if (once === 'ACTIVE') await pay(w, r);
      const first = await w.billing.cancel(r.owner, r.protectedPersonId);
      expect(await errorOf(w.billing.cancel(r.owner, r.protectedPersonId, ahead(1500)))).toBe(second);
      expect(await w.billing.view(r.subscriptionId)).toMatchObject({
        effectiveStatus: status,
        cancelAt: first.cancelAt,
      });
      // T-113: koruma hemen durduysa "bugüne kadar sürer" değil, durduğu söylenir.
      expect(await subCodes(w)).toEqual(
        once === 'TRIAL' ? ['F-CANCEL-CONFIRM-NOW', 'F-CANCEL-ENDED'] : ['F-CANCEL-CONFIRM', 'F-CANCEL-MEMBERS'],
      );
    },
  );

  it.each([
    { once: 'ACTIVE', status: 'CANCELING' },
    { once: 'TRIAL', status: 'CANCELED' },
  ])('S-C-058: $once, paralel iki iptal → ikisi de başarılı, aynı sonuç', async ({ once, status }) => {
    const r = await signup(w);
    if (once === 'ACTIVE') await pay(w, r);
    const out = await Promise.all([1, 2].map(() => w.billing.cancel(r.owner, r.protectedPersonId)));
    expect(out.map((v) => v.effectiveStatus)).toEqual([status, status]);
    expect((await w.billing.view(r.subscriptionId)).effectiveStatus).toBe(status);
  });

  // Satır kilidi alındıktan sonra `cancelAt` yeniden okunur: paralel ikinci istek bir şey yazmaz.
  it('S-C-058: paralel iki iptalde aileye tek onay bildirimi gider', async () => {
    const r = await signup(w);
    await pay(w, r);
    const now = new Date();
    await Promise.all([0, 40].map((ms) => w.billing.cancel(r.owner, r.protectedPersonId, ahead(ms, now))));
    const keys = await h.rows<{ k: string }>(
      `SELECT DISTINCT envelope->'payload'->>'dedupeKey' AS k FROM event.outbox
       WHERE topic = 'notify.requested' AND envelope->'payload'->>'code' = 'F-CANCEL-CONFIRM'`,
    );
    expect(keys).toHaveLength(1);
    expect(await subCodes(w)).toEqual(['F-CANCEL-CONFIRM', 'F-CANCEL-MEMBERS']);
    expect(await audits(w, r, 'subscription.cancel_scheduled')).toBe(1);
  });

  it('S-C-058: iptal → geri al → yeniden iptal aynı dönemde de ayrı ayrı onaylanır', async () => {
    const r = await signup(w);
    await pay(w, r);
    const now = new Date();
    await w.billing.cancel(r.owner, r.protectedPersonId, now);
    await w.billing.undoCancel(r.owner, r.protectedPersonId, ahead(1000, now));
    await w.billing.cancel(r.owner, r.protectedPersonId, ahead(2000, now));
    const keys = await h.rows<{ k: string }>(
      `SELECT DISTINCT envelope->'payload'->>'dedupeKey' AS k FROM event.outbox
       WHERE topic = 'notify.requested' AND envelope->'payload'->>'code' = 'F-CANCEL-CONFIRM'`,
    );
    expect(keys).toHaveLength(2);
  });

  it.each([
    { once: 'ACTIVE', sent: ['F-SUB-PROVIDER-ENDED'], graceDays: 7 },
    { once: 'PAST_DUE', sent: [], graceDays: 3 },
  ])('S-C-059: $once iken sağlayıcı aboneliği bitirir → koruma sürer, sonra askı; aile haberdar', async (c) => {
    const r = await signup(w);
    await pay(w, r);
    if (c.once === 'PAST_DUE') await setSub(w, r, PENDING(3 * DAY));
    await h.pg.exec('DELETE FROM event.outbox');
    const now = ahead(1000);
    const hook = w.fake.webhook({
      id: 'evt-bitti',
      type: 'subscription.canceled',
      created: now.getTime(),
      subscriptionId: r.subscriptionId,
    });
    expect((await w.billing.webhook(hook, now)).outcome).toBe('applied');
    expect(await w.billing.view(r.subscriptionId, now)).toMatchObject({
      effectiveStatus: 'PAYMENT_PENDING',
      protectionActive: true,
      paymentMethodOnFile: false,
    });
    expect((await config(w, r.protectedPersonId)).body.subscription.protectionActive).toBe(true);
    expect(await subCodes(w)).toEqual(c.sent);
    // Yeniden ödeme yolu açık.
    expect((await w.billing.checkoutForPerson(r.owner, r.protectedPersonId, PAY)).kind).toBe('redirect');
    const almost = ahead(c.graceDays * DAY - 10 * MIN, now);
    expect(await w.billing.sweep(almost)).toBe(0);
    expect(await w.billing.sweep(ahead(c.graceDays * DAY, now))).toBe(1);
    expect(await subCodes(w)).toEqual([...c.sent, 'F-SUB-SUSPENDED']);
  });
});
