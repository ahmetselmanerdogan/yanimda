import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { DispatchService } from '../../src/modules/chain/dispatch.service';
import { InboundService } from '../../src/modules/telephony/inbound.service';
import { TelephonyService } from '../../src/modules/telephony/telephony.service';
import { createHarness, type Harness, sig } from '../support/harness';
import {
  ac,
  denetim,
  kur,
  type Kurulum,
  kuyrukta,
  operator,
  otomatikAtama,
  saniye,
  say,
  sonuc,
  uyarilar,
  ver,
  yayin,
} from './g3-kurulum';

/** Üstlenme, geri alma, operatör kilidi, otomatik atama ve operatör durumu. P1/P2 kilidi 90 sn (kurul kararı). */
const KILIT = 90;
let h: Harness;
let k: Kurulum;
let dispatch: DispatchService;
beforeAll(async () => {
  h = await createHarness();
});
beforeEach(async () => {
  await h.reset();
  await h.rows('DELETE FROM event.supervisor_flag');
  k = kur(h);
  dispatch = new DispatchService(h.db, h.outbox, k.timers);
  dispatch.onModuleInit();
});
const ortam = { ...process.env };
afterEach(() => {
  dispatch.onModuleDestroy();
  for (const n of ['OPERATOR_LOCK_SEC', 'OPERATOR_LOCK_URGENT_SEC', 'DISPATCH_ARRIVAL_SLA_MIN'])
    if (ortam[n] === undefined) delete process.env[n];
    else process.env[n] = ortam[n];
});
afterAll(async () => {
  await h.close();
});

const olay = (id: string) => k.events.get(id);
const sahip = async (id: string) => (await olay(id)).operatorId ?? null;
const gecis = async (id: string, to: string) => (await olay(id)).transitions.filter((t) => t.to === to).length;

/** Üstlenilmiş SOS'u istenen operatör durumuna getirir. */
async function durumda(durum: string, op = 'op-1', person = 'pp-1') {
  const id = await kuyrukta(k, 'SOS', person);
  if (durum === 'OPERATOR_QUEUE') return id;
  await k.chain.claim(id, op);
  if (durum === 'CONTACT_CHAIN') await k.chain.stepResult(id, 1, op, { result: 'NO_ANSWER' });
  if (durum === 'CONFIRMED_OK') await k.chain.stepResult(id, 1, op, { result: 'REACHED', assessment: 'OK' });
  if (durum === 'CONFIRMED_EMERGENCY' || durum === 'DISPATCH')
    await k.chain.stepResult(id, 1, op, { result: 'REACHED', assessment: 'EMERGENCY' });
  if (durum === 'DISPATCH') {
    const n = (await k.chain.get(id)).chain!.current!;
    await k.chain.stepResult(id, n, op, { result: 'REACHED' });
  }
  expect((await olay(id)).state).toBe(durum);
  return id;
}

describe('üstlenme yarışı', () => {
  it.each([2, 5, 20])(
    'S-B-013: %i operatör aynı anda üstlenir, 100 tekrar → her seferinde tek 200, diğerleri 409',
    async (n) => {
      const ikinci = h.events(); // ikinci API sunucusu
      for (let i = 0; i < 100; i++) {
        const id = await kuyrukta(k, 'SOS', `pp-${i}`);
        const r = await Promise.all(
          Array.from({ length: n }, (_, j) => sonuc((j % 2 ? ikinci : k.events).claim(id, `op-${j}`))),
        );
        expect(r.filter((x) => x === 'ok')).toHaveLength(1);
        expect(r.filter((x) => x === '409 O-ERR-TAKEN')).toHaveLength(n - 1);
        expect(await sahip(id)).toBe(`op-${r.indexOf('ok')}`);
        expect(await gecis(id, 'OPERATOR_ASSIGNED')).toBe(1);
      }
    },
    120_000,
  );

  it.each([
    ['0 ms (eşzamanlı)', 0],
    ['1 sn', 1],
    ['290 sn (kilit dolmuş, tarama yok)', 290],
  ])('S-B-014: aynı operatör %s sonra yine üstlenir → aynı olay, tek geçiş, kilit uzar', async (_ad, sn) => {
    const id = await kuyrukta(k, 'SOS', 'pp-1');
    const t0 = new Date();
    const [a, b] = sn
      ? [await k.chain.claim(id, 'op-1', t0), await k.chain.claim(id, 'op-1', saniye(t0, sn))]
      : await Promise.all([k.chain.claim(id, 'op-1', t0), k.chain.claim(id, 'op-1', t0)]);
    expect([a.event.operatorId, b.event.operatorId]).toEqual(['op-1', 'op-1']);
    expect(b.chain!.steps.map((s) => s.kind)).toEqual(a.chain!.steps.map((s) => s.kind));
    expect(b.event.lockUntil).toBe(saniye(t0, sn + KILIT).toISOString());
    expect(await gecis(id, 'OPERATOR_ASSIGNED')).toBe(1);
    expect(await denetim(h, 'event.taken_over', id)).toEqual([]);
    expect(await h.rows('SELECT 1 FROM chain.chain_run WHERE event_id = $1', [id])).toHaveLength(1);
  });

  it.each(['DEVICE_PROMPT', 'CLOSED', 'CANCELLED_BY_USER→CLOSED'])(
    'S-B-015: %s olay üstlenilemez → 409, olay değişmez',
    async (durum) => {
      const id = await ac(h, durum === 'CLOSED' ? 'SOS' : 'FALL', 'pp-1');
      if (durum === 'CLOSED') {
        await k.chain.claim(id, 'op-0');
        await k.chain.close(id, 'op-0', { outcome: 'FALSE_ALARM', note: 'yakını doğruladı' });
      } else if (durum !== 'DEVICE_PROMPT') await ver(sig('OK', { protectedPersonId: 'pp-1', deviceId: 'dev-pp-1' })); // kişi "İyiyim" dedi
      const once = await olay(id);
      expect(once.state).toBe(durum === 'DEVICE_PROMPT' ? durum : 'CLOSED');
      expect(await sonuc(k.chain.claim(id, 'op-1'))).toMatch(/^409 O-ERR-(NOT-QUEUED|TAKEN)$/);
      expect(await olay(id)).toEqual(once);
    },
  );

  it.each([
    [2, 1],
    [5, 3],
    [20, 10],
  ])('S-B-019: %i operatör %i olay için yarışır → her olayın tek sahibi, fazlası 409', async (n, m) => {
    const ids: string[] = [];
    for (let i = 0; i < m; i++) ids.push(await kuyrukta(k, 'SOS', `pp-${i}`));
    const r = await Promise.all(
      Array.from({ length: n }, (_, j) => ids.map((id) => sonuc(k.chain.claim(id, `op-${j}`)))).flat(),
    );
    expect(r.filter((x) => x === 'ok')).toHaveLength(m);
    expect(r.filter((x) => x === '409 O-ERR-TAKEN')).toHaveLength(n * m - m);
    for (const id of ids) {
      expect(await sahip(id)).toMatch(/^op-/);
      expect(await gecis(id, 'OPERATOR_ASSIGNED')).toBe(1);
    }
  });

  it.each([
    [2, 0],
    [3, 1],
  ])(
    'S-B-019: aynı operatörde %i açık P1 → %i O-OPERATOR-OVERLOAD (sınır 2, üstlenme reddedilmez)',
    async (n, uyari) => {
      for (let i = 0; i < n; i++) await durumda('OPERATOR_ASSIGNED', 'op-1', `pp-${i}`);
      await k.alerts.sweep();
      await k.alerts.sweep(saniye(new Date(), 5));
      expect(say(await uyarilar(h), 'O-OPERATOR-OVERLOAD')).toBe(uyari);
    },
  );
});

describe('otomatik atama', () => {
  it.each([5, 20])(
    'S-B-017: ASSIGN_ACCEPT_SEC=%i: teklif sürerken başkası 409; süre dolunca alabilir',
    async (sure) => {
      await otomatikAtama(h);
      const id = await kuyrukta(k, 'SOS', 'pp-1');
      const t0 = new Date();
      await operator(h, 'op-1', { now: saniye(t0, 60) });
      const atama = k.assign(sure);
      expect(await atama.run(t0)).toEqual({ assigned: 1, missed: 0 });
      expect(await sonuc(k.chain.claim(id, 'op-2', saniye(t0, sure - 1)))).toBe('409 O-ERR-TAKEN');
      expect(await sahip(id)).toBe('op-1');
      await otomatikAtama(h, false); // aynı turda yeniden teklif edilmesin
      expect(await atama.run(saniye(t0, sure))).toEqual({ assigned: 0, missed: 1 });
      expect(await sonuc(k.chain.claim(id, 'op-2', saniye(t0, sure)))).toBe('ok');
      // Eski teklifin sahibi geç kalan "Üstlen" ile olayı geri alamaz.
      expect(await sonuc(k.chain.claim(id, 'op-1', saniye(t0, sure + 1)))).toBe('409 O-ERR-TAKEN');
      expect(await sahip(id)).toBe('op-2');
    },
  );

  const eylem = {
    claim: (id: string, t: Date) => k.chain.claim(id, 'op-1', t),
    call: (id: string, t: Date) => k.chain.call(id, 1, 'op-1', t),
    result: (id: string, t: Date) => k.chain.stepResult(id, 1, 'op-1', { result: 'NO_ANSWER' }, t),
    close: (id: string, t: Date) => k.chain.close(id, 'op-1', { outcome: 'FALSE_ALARM', note: 'yakını doğruladı' }, t),
  };
  it.each([3, 20].flatMap((s) => (['claim', 'call', 'result', 'close'] as const).map((e) => [s, e] as const)))(
    'S-B-034: %i sn içinde "%s" teklifi kabul eder; süre dolunca olay geri alınmaz',
    async (sure, ad) => {
      await otomatikAtama(h);
      const id = await kuyrukta(k, 'SOS', 'pp-1');
      const t0 = new Date();
      for (const s of ['op-1', 'op-2']) await operator(h, s, { now: saniye(t0, 60), idleSec: s === 'op-1' ? 900 : 1 });
      const atama = k.assign(sure);
      await atama.run(t0);
      expect(await sahip(id)).toBe('op-1');
      await eylem[ad](id, saniye(t0, sure - 1));
      expect((await atama.run(saniye(t0, sure + 1))).missed).toBe(0);
      expect(await h.rows('SELECT operator_id, outcome FROM event.assignment WHERE event_id = $1', [id])).toEqual([
        { operator_id: 'op-1', outcome: 'ACCEPTED' },
      ]);
      expect(await gecis(id, 'OPERATOR_QUEUE')).toBe(1);
      expect(await denetim(h, 'operator.status', 'op-1')).toEqual([]);
    },
  );

  it.each([3, 20])(
    'S-B-034: %i sn cevapsız (yalnız kart okundu, kalp atışı) → olay kuyruğa, operatör molaya, amire uyarı',
    async (sure) => {
      await otomatikAtama(h);
      const id = await kuyrukta(k, 'SOS', 'pp-1');
      const t0 = new Date();
      await operator(h, 'kacan', { now: saniye(t0, 60), idleSec: 900 });
      await operator(h, 'diger', { now: saniye(t0, 60), idleSec: 1 });
      const atama = k.assign(sure);
      await atama.run(t0);
      await k.chain.heartbeat(id, 'kacan', saniye(t0, 1));
      await k.chain.personCard(id, 'kacan', saniye(t0, 1));
      expect(await atama.run(saniye(t0, sure - 1))).toEqual({ assigned: 0, missed: 0 });
      expect((await atama.run(saniye(t0, sure))).missed).toBe(1);
      expect(await h.rows("SELECT status FROM identity.operator WHERE subject = 'kacan'")).toEqual([
        { status: 'BREAK' },
      ]);
      expect((await denetim(h, 'operator.status', 'kacan')).at(-1)!.data).toMatchObject({ reason: 'ASSIGN_MISSED' });
      expect(say(await uyarilar(h, id), 'O-ASSIGN-MISSED')).toBe(1);
      expect(await sahip(id)).toBe('diger'); // aynı turda sıradaki operatöre
    },
  );

  it.each([1, 2, 5])(
    'S-B-035: %i operatörün hiçbiri açmaz → son operatör molaya alınmaz, olay teklif edilmeye devam eder, amir çağrılır',
    async (n) => {
      await otomatikAtama(h);
      const id = await kuyrukta(k, 'SOS', 'pp-1');
      const t0 = new Date();
      for (let i = 0; i < n; i++) await operator(h, `op-${i}`, { now: saniye(t0, 400), idleSec: 900 - i });
      const atama = k.assign(20);
      for (let s = 0; s <= 300; s += 20) {
        await atama.run(saniye(t0, s));
        await k.ladder.sweep(saniye(t0, s));
        await k.alerts.sweepOperators(saniye(t0, s));
        const [r] = await h.rows<{ n: number }>(
          "SELECT count(*)::int AS n FROM identity.operator WHERE status = 'AVAILABLE'",
        );
        expect(r!.n).toBeGreaterThanOrEqual(1);
        expect(await sahip(id)).toMatch(/^op-/); // her turda birine yeniden çalar
      }
      const kodlar = await uyarilar(h);
      expect(say(kodlar, 'O-ASSIGN-MISSED')).toBe(15);
      expect(say(kodlar, 'O-P1-UNCLAIMED')).toBeGreaterThanOrEqual(3);
      expect(say(kodlar, 'O-112-DEADLINE')).toBe(1);
      expect(say(kodlar, 'O-NO-OPERATOR')).toBe(1); // konsolu açık ama masada kimse yok
      expect((await yayin(h, 'notify.requested', id)).map((p) => p.code)).toContain('F-NO-OPERATOR');
    },
  );

  it('S-B-035: tek operatör iki teklifi kaçırdı, uyarıyı gören amir "Üstlen" der → olayı alır', async () => {
    await otomatikAtama(h);
    const id = await kuyrukta(k, 'SOS', 'pp-1');
    const t0 = new Date();
    await operator(h, 'op-1', { now: saniye(t0, 400) });
    const atama = k.assign(20);
    for (let s = 0; s <= 100; s += 20) await atama.run(saniye(t0, s));
    await k.ladder.sweep(saniye(t0, 101));
    expect(await uyarilar(h, id)).toContain('O-P1-UNCLAIMED');
    expect(await sonuc(k.chain.claim(id, 'amir', saniye(t0, 105)))).toBe('ok');
    expect(await sahip(id)).toBe('amir');
    expect(await denetim(h, 'event.taken_over', id)).toMatchObject([
      { actor_id: 'amir', data: { from: 'op-1', state: 'OPERATOR_ASSIGNED' } },
    ]);
    const teklifler = await h.rows<{ outcome: string }>(
      'SELECT outcome FROM event.assignment WHERE event_id = $1 ORDER BY id',
      [id],
    );
    expect(teklifler.at(-1)!.outcome).toBe('SUPERSEDED');
    // Teklifi kaybeden operatörün geç "Üstlen"i olayı geri almaz; tarama da olayı amirden almaz.
    expect(await sonuc(k.chain.claim(id, 'op-1', saniye(t0, 106)))).toBe('409 O-ERR-TAKEN');
    expect(await atama.run(saniye(t0, 130))).toEqual({ assigned: 0, missed: 0 });
    expect(await sahip(id)).toBe('amir');
  });

  it('S-B-035: teklif yinelendi ama operatör bu kez kabul etti → başkası alamaz (409)', async () => {
    await otomatikAtama(h);
    const id = await kuyrukta(k, 'SOS', 'pp-1');
    const t0 = new Date();
    await operator(h, 'op-1', { now: saniye(t0, 400) });
    const atama = k.assign(20);
    for (const s of [0, 20]) await atama.run(saniye(t0, s));
    await k.chain.claim(id, 'op-1', saniye(t0, 25));
    expect(await sonuc(k.chain.claim(id, 'amir', saniye(t0, 26)))).toBe('409 O-ERR-TAKEN');
  });

  it('S-B-035: teklifin süresi doldu, tur henüz çalışmadı → ilk teklif de olsa üstlenilebilir', async () => {
    await otomatikAtama(h);
    const id = await kuyrukta(k, 'SOS', 'pp-1');
    const t0 = new Date();
    await operator(h, 'op-1', { now: saniye(t0, 60) });
    await k.assign(20).run(t0);
    expect(await sonuc(k.chain.claim(id, 'op-2', saniye(t0, 19)))).toBe('409 O-ERR-TAKEN');
    expect(await sonuc(k.chain.claim(id, 'op-2', saniye(t0, 21)))).toBe('ok');
  });

  it('S-B-035: kaçırılan tekliften sonra amir olayı bir operatöre verdi → o teklifin süresi içinde 409', async () => {
    await otomatikAtama(h);
    const id = await kuyrukta(k, 'SOS', 'pp-1');
    const t0 = new Date();
    await operator(h, 'op-1', { now: saniye(t0, 60) });
    const atama = k.assign(20);
    for (const s of [0, 20]) await atama.run(saniye(t0, s));
    await operator(h, 'op-2', { now: saniye(t0, 60) });
    await k.handover.assign(id, 'op-2', 'amir', saniye(t0, 25));
    expect(await sahip(id)).toBe('op-2');
    expect(await sonuc(k.chain.claim(id, 'op-3', saniye(t0, 30)))).toBe('409 O-ERR-TAKEN');
  });
});

describe('amir geri alır', () => {
  it.each([
    ['OPERATOR_ASSIGNED', 'yanlış kişi üstlendi'],
    ['OPERATOR_ASSIGNED', undefined],
    ['CONTACT_CHAIN', 'yanlış kişi üstlendi'],
    ['CONTACT_CHAIN', undefined],
  ])('S-B-021: %s, gerekçe %s → kuyruğa döner, yeni operatör aynı adımdan sürer', async (durum, gerekce) => {
    const id = await durumda(durum);
    const once = (await k.chain.get(id)).chain!;
    const ev = await k.events.unclaim(id, 'amir', gerekce);
    expect(ev).toMatchObject({ state: 'OPERATOR_QUEUE' });
    expect(await sahip(id)).toBeNull();
    expect((await olay(id)).transitions.at(-1)).toMatchObject({
      to: 'OPERATOR_QUEUE',
      actorKind: 'OPERATOR',
      actorId: 'amir',
      note: gerekce ?? 'amir geri aldı',
    });
    const sonra = (await k.chain.claim(id, 'op-2')).chain!;
    expect(sonra.current).toBe(once.current);
    expect(sonra.steps.map((s) => [s.kind, s.result ?? null])).toEqual(
      once.steps.map((s) => [s.kind, s.result ?? null]),
    );
  });

  it.each(['CONFIRMED_OK', 'DISPATCH'])(
    'S-B-023: %s geri alınınca durumu korunur, sahipsiz kalır; ilk üstlenen devralır (denetimli)',
    async (durum) => {
      const id = await durumda(durum);
      await k.events.unclaim(id, 'amir');
      expect(await olay(id)).toMatchObject({ state: durum });
      expect(await sahip(id)).toBeNull();
      expect(await denetim(h, 'event.released', id)).toMatchObject([
        { actor_id: 'amir', data: { from: 'op-1', state: durum } },
      ]);
      const r = await Promise.all(['op-2', 'op-3'].map((o) => sonuc(k.chain.claim(id, o))));
      expect(r.sort()).toEqual(['409 O-ERR-TAKEN', 'ok']);
      expect(await olay(id)).toMatchObject({ state: durum });
      expect(await denetim(h, 'event.taken_over', id)).toHaveLength(1);
    },
  );

  it('S-B-023: CONFIRMED_EMERGENCY geri alınınca kuyruğun başına döner; üstlenen 112 adımından sürer (kurul kararı)', async () => {
    const id = await durumda('CONFIRMED_EMERGENCY');
    const eski = await kuyrukta(k, 'SOS', 'pp-2');
    await h.rows("UPDATE event.event SET created_at = created_at - interval '1 hour' WHERE id = $1", [eski]);
    await k.events.unclaim(id, 'amir');
    expect(await olay(id)).toMatchObject({ state: 'OPERATOR_QUEUE', priority: 1, headOfQueue: true });
    expect((await k.events.queuePage({ limit: 1, offset: 0 })).items[0]!.eventId).toBe(id);
    const v = await k.chain.claim(id, 'op-2');
    expect(v.event.state).toBe('CONFIRMED_EMERGENCY');
    expect(v.chain!.steps.find((s) => s.n === v.chain!.current)!.kind).toBe('CALL_112');
    expect(await sonuc(k.chain.close(id, 'op-2', { outcome: 'OK', note: 'x' }))).toMatch(/^409/); // teyit silinmez
  });

  it.each(['OPERATOR_QUEUE', 'DEVICE_PROMPT', 'CLOSED'])('S-B-024: %s olay geri alınamaz → 409', async (durum) => {
    const id = durum === 'DEVICE_PROMPT' ? await ac(h, 'FALL', 'pp-1') : await durumda('OPERATOR_QUEUE');
    if (durum === 'CLOSED') {
      await k.chain.claim(id, 'op-1');
      await k.chain.close(id, 'op-1', { outcome: 'FALSE_ALARM', note: 'yakını doğruladı' });
    }
    const once = await olay(id);
    expect(once.state).toBe(durum);
    expect(await sonuc(k.events.unclaim(id, 'amir'))).toBe('409 O-ERR-UNDO-STATE');
    expect(await olay(id)).toEqual(once);
  });

  it('S-B-025: geri alma ile eski operatörün sonucu aynı anda (20 tekrar) → olay kuyrukta, sahipsiz, adım en çok bir kez', async () => {
    for (let i = 0; i < 20; i++) {
      const id = await durumda('OPERATOR_ASSIGNED', 'op-1', `pp-${i}`);
      const istek = [
        () => sonuc(k.events.unclaim(id, 'amir')),
        () => sonuc(k.chain.stepResult(id, 1, 'op-1', { result: 'NO_ANSWER' })),
      ];
      const r = i % 2 ? await Promise.all(istek.map((f) => f())) : await Promise.all(istek.reverse().map((f) => f()));
      const adim = i % 2 ? r[1] : r[0];
      expect(['ok', '409 O-ERR-NOT-YOURS']).toContain(adim);
      expect((await olay(id)).state).toBe('OPERATOR_QUEUE');
      expect(await sahip(id)).toBeNull();
      const s1 = (await k.chain.claim(id, 'op-2')).chain!.steps[0]!;
      expect(s1.result ?? null).toBe(adim === 'ok' ? 'NO_ANSWER' : null);
    }
  });

  it('S-B-025: 5 sn geç gelen eski operatör istekleri 409; yeni operatörün zinciri bozulmaz', async () => {
    const id = await durumda('OPERATOR_ASSIGNED');
    await k.events.unclaim(id, 'amir');
    await k.chain.claim(id, 'op-2');
    const t = saniye(new Date(), 5);
    const once = await olay(id);
    for (const p of [
      k.chain.stepResult(id, 1, 'op-1', { result: 'REACHED', assessment: 'OK' }, t),
      k.chain.call(id, 1, 'op-1', t),
      k.chain.heartbeat(id, 'op-1', t),
      k.chain.close(id, 'op-1', { outcome: 'OK', note: 'x' }, t),
    ])
      expect(await sonuc(p)).toBe('409 O-ERR-NOT-YOURS');
    expect(await olay(id)).toEqual(once);
  });
});

describe('operatör kilidi', () => {
  it.each([3, 300].flatMap((s) => ['OPERATOR_ASSIGNED', 'CONTACT_CHAIN'].map((d) => [s, d] as const)))(
    'S-B-027: acil kilidi %i sn, %s → dolunca kuyruğa döner, amire bir O-LOCK-LOST',
    async (sn, durum) => {
      process.env.OPERATOR_LOCK_URGENT_SEC = String(sn);
      const id = await durumda(durum);
      const son = (await olay(id)).lockUntil!;
      expect(await k.events.releaseExpiredLocks(saniye(son, -1))).toBe(0);
      expect((await olay(id)).state).toBe(durum);
      expect(await k.events.releaseExpiredLocks(saniye(son, 1))).toBe(1);
      expect(await k.events.releaseExpiredLocks(saniye(son, 5))).toBe(0);
      expect((await olay(id)).transitions.at(-1)).toMatchObject({
        from: durum,
        to: 'OPERATOR_QUEUE',
        actorKind: 'SYSTEM',
      });
      expect(await sahip(id)).toBeNull();
      const kayip = (await yayin(h, 'supervisor.alert', id)).filter((p) => p.code === 'O-LOCK-LOST');
      expect(kayip).toMatchObject([{ operatorId: 'op-1' }]);
    },
  );

  it.each([
    ['SOS', KILIT],
    ['INACTIVITY', KILIT],
    ['CALLBACK_REQUEST', 300],
  ])('S-B-027: varsayılan kilit süresi: %s → %i sn', async (tur, sn) => {
    const id = await kuyrukta(k, tur, 'pp-1');
    const t0 = new Date();
    expect((await k.chain.claim(id, 'op-1', t0)).event.lockUntil).toBe(saniye(t0, sn).toISOString());
  });

  it.each([
    ['kilit − 1 sn', KILIT - 1],
    ['kilit + 1 sn (tarama geçmedi)', KILIT + 1],
  ])('S-B-028: %s’de kalp atışı → kilit uzar, olay operatörde kalır', async (_ad, sn) => {
    const id = await kuyrukta(k, 'SOS', 'pp-1');
    const t0 = new Date();
    await k.chain.claim(id, 'op-1', t0);
    const { lockUntil } = await k.chain.heartbeat(id, 'op-1', saniye(t0, sn));
    expect(lockUntil).toBe(saniye(t0, sn + KILIT).toISOString());
    expect(await k.events.releaseExpiredLocks(saniye(t0, sn + 1))).toBe(0);
    expect(await sahip(id)).toBe('op-1');
  });

  it('S-B-028: her operatör isteği kilidi uzatır; konsolun 60 sn’lik kalp atışıyla 10 dk boyunca düşmez', async () => {
    const id = await kuyrukta(k, 'SOS', 'pp-1');
    const t0 = new Date();
    await k.chain.claim(id, 'op-1', t0);
    const istekler = [
      (t: Date) => k.chain.call(id, 1, 'op-1', t),
      (t: Date) => k.chain.scriptRead(id, 1, 'op-1', t),
      (t: Date) => k.chain.stepResult(id, 1, 'op-1', { result: 'NO_ANSWER' }, t),
      (t: Date) => k.chain.personCard(id, 'op-1', t),
      (t: Date) => k.chain.dispatchScript(id, 'op-1', 'dispatch112', t),
    ];
    let s = 0;
    for (const f of istekler) {
      s += 60;
      await f(saniye(t0, s));
      expect((await olay(id)).lockUntil).toBe(saniye(t0, s + KILIT).toISOString());
    }
    for (; s <= 600; s += 60) {
      await k.chain.heartbeat(id, 'op-1', saniye(t0, s));
      expect(await k.events.releaseExpiredLocks(saniye(t0, s + 59))).toBe(0);
    }
    expect(await uyarilar(h, id)).not.toContain('O-LOCK-LOST');
  });

  it('S-B-030: CONFIRMED_OK’da kilit dolar → operatörde kalır, tek uyarı; başkası devralıp kapatır', async () => {
    const id = await durumda('CONFIRMED_OK');
    for (const s of [91, 151, 600]) await k.events.releaseExpiredLocks(saniye(new Date(), s));
    expect(await olay(id)).toMatchObject({ state: 'CONFIRMED_OK', operatorId: 'op-1' });
    expect(say(await uyarilar(h, id), 'O-LOCK-LOST')).toBe(1);
    await k.chain.claim(id, 'op-2');
    await k.chain.close(id, 'op-2', { outcome: 'OK' });
    expect(await olay(id)).toMatchObject({ state: 'CLOSED', confirmedOutcome: 'OK' });
  });

  it('S-B-030: CONFIRMED_EMERGENCY’de kilit dolar → kuyruğun başına (kurul kararı); üstlenen 112 adımını tamamlar', async () => {
    const id = await durumda('CONFIRMED_EMERGENCY');
    expect(await k.events.releaseExpiredLocks(saniye(new Date(), 91))).toBe(1);
    expect(await olay(id)).toMatchObject({ state: 'OPERATOR_QUEUE', headOfQueue: true, priority: 1 });
    expect(say(await uyarilar(h, id), 'O-LOCK-LOST')).toBe(1);
    const v = await k.chain.claim(id, 'op-2');
    await k.chain.stepResult(id, v.chain!.current!, 'op-2', { result: 'REACHED' });
    expect(await olay(id)).toMatchObject({ state: 'DISPATCH', operatorId: 'op-2' });
  });

  it.each([15, 30, 120])(
    'S-B-031: DISPATCH’te operatör düşer, %i dk kimse almaz → O-LOCK-LOST dakikada bir yinelenir, devralınca susar',
    async (dk) => {
      const id = await durumda('DISPATCH');
      const son = (await olay(id)).lockUntil!;
      for (let i = 0; i < dk; i++) await k.events.releaseExpiredLocks(saniye(son, 1 + i * 60));
      expect(await olay(id)).toMatchObject({ state: 'DISPATCH' });
      expect(say(await uyarilar(h, id), 'O-LOCK-LOST')).toBe(dk);
      const t = saniye(son, dk * 60 + 2);
      await k.chain.claim(id, 'op-2', t);
      expect(await k.events.releaseExpiredLocks(saniye(t, 80))).toBe(0);
      expect(say(await uyarilar(h, id), 'O-LOCK-LOST')).toBe(dk);
    },
  );

  it.each([0.05, 15])(
    'S-B-031: DISPATCH_ARRIVAL_SLA_MIN=%d → ekip gelmezse amire hatırlatma, sonra tek ESCALATE',
    async (sla) => {
      process.env.DISPATCH_ARRIVAL_SLA_MIN = String(sla);
      const id = await durumda('DISPATCH');
      await h.worker().drain(); // süreç 112 olayından açılır
      expect(k.timers.delayOf(`${id}.dispatch-check`)).toBe(sla * 60_000);
      // T-113: vakti gelmeyen denetim uyarı yazmaz; beş denetim 5 dk arayla (ESCALATE yinelemesi 30 dk'dan önce).
      const t0 = Date.now() + sla * 60_000;
      for (let i = 0; i < 5; i++)
        await dispatch.check({ eventId: id, kind: 'dispatch-check' }, new Date(t0 + i * 5 * 60_000));
      const kodlar = await uyarilar(h, id);
      expect([say(kodlar, 'O-DISPATCH-REMIND'), say(kodlar, 'O-DISPATCH-ESCALATE')]).toEqual([2, 1]);
      await k.timers.cancel(id, 'dispatch-check');
    },
  );

  it.each([1, 60])(
    'S-B-032: kilit doldu, tarama %i sn gecikti → başka operatör devralır, sonraki tarama almaz',
    async (gec) => {
      const id = await durumda('CONTACT_CHAIN');
      const son = (await olay(id)).lockUntil!;
      expect(await sonuc(k.chain.claim(id, 'op-2', saniye(son, -1)))).toBe('409 O-ERR-TAKEN');
      const v = await k.chain.claim(id, 'op-2', saniye(son, gec));
      expect(v.event).toMatchObject({ operatorId: 'op-2', state: 'CONTACT_CHAIN' });
      expect(v.chain!.current).toBe(2);
      expect(await denetim(h, 'event.taken_over', id)).toMatchObject([
        { actor_id: 'op-2', data: { from: 'op-1', state: 'CONTACT_CHAIN' } },
      ]);
      expect(await k.events.releaseExpiredLocks(saniye(son, gec + 1))).toBe(0);
      expect(await uyarilar(h, id)).not.toContain('O-LOCK-LOST');
      expect(await sonuc(k.chain.heartbeat(id, 'op-1', saniye(son, gec + 1)))).toBe('409 O-ERR-NOT-YOURS');
    },
  );
});

describe('elinde acil olay varken durum değişikliği', () => {
  let gelen: InboundService;
  beforeEach(async () => {
    gelen = new InboundService(h.db, h.outbox, new TelephonyService(h.db, h.outbox, null, null, {}));
    await operator(h, 'op-1');
    await operator(h, 'op-2'); // başka müsait operatör var: engel yalnız eldeki olaydan
  });
  const durumu = async () =>
    (await h.rows<{ status: string }>("SELECT status FROM identity.operator WHERE subject = 'op-1'"))[0]!.status;

  it.each(['OPERATOR_ASSIGNED', 'CONTACT_CHAIN', 'CONFIRMED_EMERGENCY'])(
    'S-B-033: %s olayı olan operatör molaya çıkamaz (409)',
    async (durum) => {
      const id = await durumda(durum);
      expect(await sonuc(gelen.takeBreak('op-1', undefined))).toBe('409 O-ERR-OPEN-URGENT');
      expect([await durumu(), await sahip(id)]).toEqual(['AVAILABLE', 'op-1']);
    },
  );

  it.each(['DISPATCH', 'CONFIRMED_OK'])(
    'S-B-033: ambulansı bekleyen / kapanmamış %s olayı olan operatör molaya çıkamaz',
    async (durum) => {
      await durumda(durum);
      expect(await sonuc(gelen.takeBreak('op-1', undefined))).toBe('409 O-ERR-OPEN-URGENT');
    },
  );

  it.each(
    ['BREAK', 'OFFLINE'].flatMap((s) => ['OPERATOR_ASSIGNED', 'CONTACT_CHAIN', 'DISPATCH'].map((d) => [s, d] as const)),
  )('S-B-033: amir %s yapar, olay %s → 409; olay devredilince geçer', async (hedef, durum) => {
    const id = await durumda(durum);
    expect(await sonuc(k.sup.setStatus('op-1', hedef, 'amir'))).toBe('409 O-ERR-OPEN-URGENT');
    expect(await durumu()).toBe('AVAILABLE');
    await k.events.unclaim(id, 'amir');
    expect(await sonuc(k.sup.setStatus('op-1', hedef, 'amir'))).toBe('ok');
    expect(await durumu()).toBe(hedef);
    expect((await denetim(h, 'operator.status', 'op-1')).at(-1)).toMatchObject({ actor_id: 'amir' });
  });

  it('S-B-033: elinde yalnız test olayı ya da P4 olan operatör molaya çıkabilir', async () => {
    await k.chain.claim(await kuyrukta(k, 'TEST', 'pp-1'), 'op-1');
    await k.chain.claim(await kuyrukta(k, 'CALLBACK_REQUEST', 'pp-2'), 'op-1');
    expect(await sonuc(gelen.takeBreak('op-1', 'MEAL'))).toBe('ok');
    expect(await durumu()).toBe('BREAK');
  });
});
