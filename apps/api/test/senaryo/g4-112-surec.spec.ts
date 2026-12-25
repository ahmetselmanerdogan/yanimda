import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { DispatchStage, DispatchView } from '../../src/modules/chain/dispatch.service';
import { as, MIN, OP, SUP, World } from './g4-kurulum';

/** g4: 112 süreci aşamaları, varış takibi, yetki, aile haberi, test olayı (S-B-061 … S-B-069). */
const w = new World();
beforeAll(() => w.open());
beforeEach(() => w.reset());
afterAll(() => w.close());

const view = async (id: string) => (await w.api<DispatchView>('GET', `/events/${id}/dispatch`)).body;
const stage = (id: string, status: DispatchStage, extra: object = {}) => w.close112(id, { status, ...extra });
/** SOS → acil teyit → 112 arandı; süreç NOTIFIED. */
const dispatched = async (person?: string) => (await w.inState('SOS', 'DISPATCH', person)).id;
const timer = (id: string) => w.s.timers.pendingIds().some((x) => x === `${id}.dispatch-check`);
/** Takip işi vakti gelince çalışır (T-113: erken iş uyarı yazmaz): süreç önce `min` dakika eskitilir. */
const fire = async (id: string, min = 15) => {
  await w.h.pg.query(
    `UPDATE event.dispatch SET notified_at = notified_at - make_interval(mins => $2),
       on_scene_at = on_scene_at - make_interval(mins => $2), last_check_at = last_check_at - make_interval(mins => $2)
     WHERE event_id = $1`,
    [id, min],
  );
  await w.s.timers.fire(id, 'dispatch-check');
};
const reminders = async (id: string) => (await w.alertsOf(id)).filter((c) => c.startsWith('O-DISPATCH'));

describe('S-B-061 aşamalar', () => {
  const ALL = ['ACCEPTED', 'EN_ROUTE', 'ON_SCENE', 'TRANSPORTING', 'AT_HOSPITAL', 'COMPLETED'] as const;

  it('S-B-061: sırayla ilerler; her aşama zamanını alır; bitince değişmez', async () => {
    const id = await dispatched();
    for (const s of ALL) expect((await stage(id, s, { hospital: 'Şehir Hastanesi' })).body.status).toBe(s);
    const v = await view(id);
    expect(Object.keys(v.stages).sort()).toEqual(['NOTIFIED', ...ALL].sort());
    expect(v.open).toBe(false);
    const r = await stage(id, 'CANCELLED');
    expect([r.status, r.body.code]).toEqual([409, 'O-ERR-DISPATCH-CLOSED']);
  });

  // T-105: atlanan aşamalardan yalnız "olay yerinde" zaman alır; bilinmeyen zaman uydurulmaz.
  it('S-B-061: NOTIFIED → AT_HOSPITAL: olay yerine varış zamanı yazılır, diğer atlananlar boş kalır', async () => {
    const id = await dispatched();
    await stage(id, 'AT_HOSPITAL', { hospital: 'Şehir Hastanesi' });
    const v = await view(id);
    expect(v.stages.ON_SCENE).toBe(v.stages.AT_HOSPITAL);
    expect(v.stages).not.toHaveProperty('EN_ROUTE');
    expect(v.stages).not.toHaveProperty('TRANSPORTING');
    expect(v.arrivalMin).not.toBeNull();
  });

  it.each([
    ['ON_SCENE', 'EN_ROUTE'],
    ['ON_SCENE', 'NOTIFIED'],
    ['AT_HOSPITAL', 'TRANSPORTING'],
  ] as const)('S-B-061: %s → %s geri dönüş 409, aşama değişmez', async (at, back) => {
    const id = await dispatched();
    await stage(id, at);
    const r = await stage(id, back);
    expect([r.status, r.body.code]).toEqual([409, 'O-ERR-DISPATCH-NO-ROLLBACK']);
    expect((await view(id)).status).toBe(at);
  });

  it.each([
    ['etaMin -1', { etaMin: -1 }, 400],
    ['etaMin 0', { etaMin: 0 }, 200],
    ['etaMin 600', { etaMin: 600 }, 200],
    ['etaMin 601', { etaMin: 601 }, 400],
    ['etaMin 1.5', { etaMin: 1.5 }, 400],
    ['etaMin "20"', { etaMin: '20' }, 400],
    ['vaka no 64', { caseRef: 'v'.repeat(64) }, 200],
    ['vaka no 65', { caseRef: 'v'.repeat(65) }, 400],
    ['geçersiz aşama', { status: 'LOST' }, 400],
  ])('S-B-061: %s → %i', async (_ad, body, status) => {
    const id = await dispatched();
    expect((await w.close112(id, body)).status).toBe(status);
    const v = await view(id);
    expect(v.status).toBe('NOTIFIED');
    if (status === 400) expect([v.etaMin, v.caseRef]).toEqual([null, null]);
    else expect(v).toMatchObject(body);
  });
});

describe('S-B-062 ambulans gecikiyor', () => {
  // Kurul kararı: 3 yerine 2 hatırlatma, sonra "112'yi tekrar arayın" (T-113: kalıcı, 30 dk'da bir).
  it('S-B-062: iki O-DISPATCH-REMIND, sonra bir O-DISPATCH-ESCALATE; aynı uyarı çoğalmaz', async () => {
    const id = await dispatched();
    expect(w.s.timers.delayOf(`${id}.dispatch-check`)).toBe(15 * MIN);
    const seen: string[][] = [];
    for (let i = 0; i < 3; i++) {
      await fire(id);
      seen.push(await reminders(id));
    }
    expect(seen[0]).toEqual(['O-DISPATCH-REMIND']);
    expect(seen[1]).toEqual(['O-DISPATCH-REMIND', 'O-DISPATCH-REMIND']);
    expect(seen[2]!.filter((c) => c === 'O-DISPATCH-ESCALATE')).toHaveLength(1);
    expect((await view(id)).checks).toBe(3);
  });

  it('S-B-062: EN_ROUTE + 20 dk ETA: 24. dk uyarı yok, 26. dk var', async () => {
    const id = await dispatched();
    await stage(id, 'EN_ROUTE', { etaMin: 20 });
    const t0 = Date.parse((await view(id)).stages.EN_ROUTE!);
    await w.s.dispatch.check({ eventId: id, kind: 'dispatch-check' }, new Date(t0 + 24 * MIN));
    expect(await reminders(id)).toEqual([]);
    expect(timer(id)).toBe(true); // takip bırakılmadı, ertelendi
    await w.s.dispatch.check({ eventId: id, kind: 'dispatch-check' }, new Date(t0 + 26 * MIN));
    expect(await reminders(id)).toEqual(['O-DISPATCH-REMIND']);
  });

  it('S-B-062: ekip vardıysa ya da süreç bittiyse varış uyarısı çıkmaz', async () => {
    const arrived = await dispatched();
    await stage(arrived, 'ON_SCENE');
    await fire(arrived, 60);
    expect(await reminders(arrived)).toEqual(['O-DISPATCH-OPEN']);
    await w.reset();
    const done = await dispatched();
    await stage(done, 'COMPLETED');
    expect(timer(done)).toBe(false);
    await fire(done); // geç gelen iş
    expect(await reminders(done)).toEqual([]);
  });

  it('S-B-062: ESCALATE sonrası ekip hâlâ yoksa uyarı kalıcıdır, 30 dk aralıkla yinelenir; varışta susar', async () => {
    const id = await dispatched();
    for (let i = 0; i < 3; i++) await fire(id);
    expect(timer(id)).toBe(true);
    expect(w.s.timers.delayOf(`${id}.dispatch-check`)).toBe(30 * MIN);
    const alerts = () =>
      w.h.rows<{ persistent: boolean; open: boolean }>(
        `SELECT persistent, resolved_at IS NULL AS open FROM event.supervisor_alert
         WHERE event_id = $1 AND code = 'O-DISPATCH-ESCALATE' ORDER BY at`,
        [id],
      );
    const t0 = Date.now();
    const check = (min: number) =>
      w.s.dispatch.check({ eventId: id, kind: 'dispatch-check' }, new Date(t0 + min * MIN));
    await check(10); // işin tekrar teslimi ya da erken gelen iş yeni uyarı üretmez
    expect(await alerts()).toEqual([{ persistent: true, open: true }]);
    await check(30);
    await check(61);
    await w.drain();
    expect(await alerts()).toEqual([
      { persistent: true, open: false },
      { persistent: true, open: false },
      { persistent: true, open: true },
    ]);
    await stage(id, 'ON_SCENE');
    expect((await alerts()).some((a) => a.open)).toBe(false);
    await check(95);
    expect((await reminders(id)).filter((c) => c === 'O-DISPATCH-ESCALATE')).toHaveLength(3);
  });

  it.each([
    ['kapandıysa', true, 2],
    ['açıksa', false, 3],
  ])('S-B-062: süreç açık unutuldu, olay %s → ilk uyarıdan 24 saat sonra yineleme', async (_ad, closed, count) => {
    const id = await dispatched();
    for (let i = 0; i < 3; i++) await fire(id);
    if (closed) await w.closeEvent(id, { outcome: 'EMERGENCY' });
    const t0 = Date.now();
    const check = (min: number) =>
      w.s.dispatch.check({ eventId: id, kind: 'dispatch-check' }, new Date(t0 + min * MIN));
    await check(24 * 60 - 5); // süre dolmadan yinelenir
    await w.s.timers.cancel(id, 'dispatch-check');
    await check(24 * 60 + 30);
    await w.drain();
    expect((await reminders(id)).filter((c) => c === 'O-DISPATCH-ESCALATE')).toHaveLength(count);
    expect(timer(id)).toBe(!closed);
    // Kalıcı uyarı amir ekranında açık kalır, süreç güncellenince çözülür.
    const open = () =>
      w.h.rows('SELECT code FROM event.supervisor_alert WHERE event_id = $1 AND persistent AND resolved_at IS NULL', [
        id,
      ]);
    expect(await open()).toEqual([{ code: 'O-DISPATCH-ESCALATE' }]);
    await stage(id, 'COMPLETED');
    expect(await open()).toEqual([]);
  });

  it.each(['CANCELLED', 'COMPLETED'] as const)(
    'S-B-062: ESCALATE sonrası %s → uyarı çözülür, takip durur',
    async (to) => {
      const id = await dispatched();
      for (let i = 0; i < 3; i++) await fire(id);
      await stage(id, to);
      expect(timer(id)).toBe(false);
      const open = await w.h.rows(
        'SELECT code FROM event.supervisor_alert WHERE event_id = $1 AND persistent AND resolved_at IS NULL',
        [id],
      );
      expect(open).toEqual([]);
    },
  );

  it('S-B-062: açılışta eksik takip yeniden kurulur (önceki sürüm ESCALATE sonrası duruyordu); kapananda kurulmaz', async () => {
    const [stuck, done] = [await dispatched(), await dispatched()];
    for (let i = 0; i < 3; i++) await fire(stuck);
    await w.s.timers.cancel(stuck, 'dispatch-check');
    await stage(done, 'COMPLETED');
    expect(await w.s.dispatch.recover()).toBe(1);
    expect([timer(stuck), timer(done)]).toEqual([true, false]);
    expect(w.s.timers.delayOf(`${stuck}.dispatch-check`)).toBeGreaterThan(29 * MIN);
  });
});

describe('S-B-063 yetki', () => {
  it.each([
    ['olayın operatörü', as(OP), 200],
    ['başka operatör', as('op-2'), 403],
    ['amir', as(SUP, 'SUPERVISOR'), 200],
  ])('S-B-063: %s → %i (olay açıkken ve kapandıktan sonra)', async (_ad, token, status) => {
    const id = await dispatched();
    const open = await w.close112(id, { caseRef: 'A-1' }, token);
    expect(open.status).toBe(status);
    if (status === 403) expect(open.body.code).toBe('O-DISPATCH-NOT-OWNER');
    expect((await w.closeEvent(id, { outcome: 'EMERGENCY' })).status).toBe(204);
    expect((await w.close112(id, { status: 'ON_SCENE' }, token)).status).toBe(status);
    expect((await view(id)).status).toBe(status === 200 ? 'ON_SCENE' : 'NOTIFIED');
  });

  it('S-B-063: ADMIN servis kuralında her süreci günceller (açık ve kapalı olay)', async () => {
    const id = await dispatched();
    const admin = { kind: 'ADMIN' as const, id: 'adm-1' };
    expect((await w.s.dispatch.update(id, admin, { caseRef: 'A-1' })).caseRef).toBe('A-1');
    await w.closeEvent(id, { outcome: 'EMERGENCY' });
    expect((await w.s.dispatch.update(id, admin, { status: 'ON_SCENE' })).status).toBe('ON_SCENE');
  });

  it('S-B-063: yalnız ADMIN rolü olan yönetici HTTP ucundan da görür ve günceller; olayın kendisi kapalı kalır', async () => {
    const id = await dispatched();
    const admin = as('adm-1', 'ADMIN');
    expect((await w.close112(id, { caseRef: 'A-1' }, admin)).status).toBe(200);
    expect((await w.api('GET', `/events/${id}/dispatch`, undefined, admin)).body).toMatchObject({ caseRef: 'A-1' });
    expect((await w.api('GET', '/events/dispatches?open=1', undefined, admin)).status).toBe(200);
    expect((await w.api('GET', `/events/${id}`, undefined, admin)).status).toBe(403);
  });

  it.each([as(OP), as('op-2'), as(SUP, 'SUPERVISOR')])(
    'S-B-063: süreci olmayan olayda %s önce 404 alır',
    async (token) => {
      const { id } = await w.claimed('SOS');
      const r = await w.close112(id, { status: 'EN_ROUTE' }, token);
      expect([r.status, r.body.code]).toEqual([404, 'O-ERR-DISPATCH-NOT-FOUND']);
    },
  );
});

describe('S-B-064 112 iptal', () => {
  const FROM = ['NOTIFIED', 'EN_ROUTE', 'ON_SCENE'] as const;
  const cancelled = async (from: (typeof FROM)[number]) => {
    const id = await dispatched();
    if (from !== 'NOTIFIED') await stage(id, from);
    expect((await stage(id, 'CANCELLED')).status).toBe(200);
    return id;
  };

  // Kurul kararı (ekler E3): iptal artık aileye bildirilir.
  it.each(FROM)('S-B-064: %s iken iptal → aileye tek F-112-CANCELED, takip durur', async (from) => {
    const id = await cancelled(from);
    expect((await w.notices(id)).filter((c) => c === 'F-112-CANCELED')).toHaveLength(1);
    expect(await view(id)).toMatchObject({ status: 'CANCELLED', open: false });
    expect(timer(id)).toBe(false);
    expect((await stage(id, 'CANCELLED')).status).toBe(409);
    expect((await w.notices(id)).filter((c) => c === 'F-112-CANCELED')).toHaveLength(1);
  });

  it.each(FROM)('S-B-064: %s iken iptal → amire hemen tek uyarı', async (from) => {
    expect(await w.alertsOf(await cancelled(from))).toEqual(['O-DISPATCH-CANCELED']);
  });
});

describe('S-B-065 nakil ve hastane bildirimi', () => {
  const STAGES = [
    ['TRANSPORTING', 'F-112-TRANSPORT'],
    ['AT_HOSPITAL', 'F-112-HOSPITAL'],
  ] as const;
  const payload = async (id: string, code: string) =>
    (await w.outbox('notify.requested')).filter((p) => p.eventId === id && p.code === code);

  it.each(STAGES)('S-B-065: %s, hastane aşamayla birlikte → aileye adıyla', async (s, code) => {
    const id = await dispatched();
    await stage(id, s, { hospital: 'Şehir Hastanesi' });
    expect(await payload(id, code)).toMatchObject([{ vars: { hospital: 'Şehir Hastanesi' }, audience: 'FAMILY' }]);
  });

  it.each(STAGES)('S-B-065: %s, hastane önceki istekte girilmiş → aileye adıyla', async (s, code) => {
    const id = await dispatched();
    await w.close112(id, { hospital: 'Devlet Hastanesi' });
    expect(await payload(id, code)).toEqual([]);
    await stage(id, s);
    expect(await payload(id, code)).toMatchObject([{ vars: { hospital: 'Devlet Hastanesi' } }]);
  });

  // Adsız metin ayrı koddur (T-113): ad sonradan girilince adlı bildirim tekilleştirmeye takılmaz.
  it.each(STAGES)('S-B-065: %s, hastane bilinmiyor → aile yine haber alır (adsız metin)', async (s, code) => {
    const id = await dispatched();
    await stage(id, s);
    expect(await payload(id, `${code}-UNNAMED`)).toHaveLength(1);
    expect((await payload(id, `${code}-UNNAMED`))[0]).not.toHaveProperty('vars');
    expect(await payload(id, code)).toEqual([]);
  });

  it.each(STAGES)('S-B-065: %s sonrası hastane adı girilince aileye bir kez adlı bildirim', async (s, code) => {
    const id = await dispatched();
    await stage(id, s);
    await w.close112(id, { hospital: 'Şehir Hastanesi' });
    expect(await payload(id, code)).toMatchObject([{ vars: { hospital: 'Şehir Hastanesi' } }]);
    await w.close112(id, { hospital: 'Şehir Hastanesi', note: 'acil servis' });
    await w.close112(id, { hospital: 'Devlet Hastanesi' });
    expect(await payload(id, code)).toHaveLength(1);
  });

  it('S-B-065: ekip olay yerindeyken girilen hastane adı tek başına bildirim üretmez', async () => {
    const id = await dispatched();
    await stage(id, 'ON_SCENE');
    const before = await w.notices(id);
    await w.close112(id, { hospital: 'Şehir Hastanesi' });
    expect(await w.notices(id)).toEqual(before);
  });

  it('S-B-065: adsız ve adlı bildirim aileye gerçekten gönderilir', async () => {
    w.withNotify();
    const id = await dispatched(await w.familyPerson());
    await stage(id, 'AT_HOSPITAL');
    await w.close112(id, { hospital: 'Şehir Hastanesi' });
    expect(await w.planned(id)).toEqual(expect.arrayContaining(['F-112-HOSPITAL-UNNAMED:PUSH', 'F-112-HOSPITAL:PUSH']));
  });
});

describe('S-B-066 112 takip araması', () => {
  it.each([
    ['OPERATOR', 200],
    ['EMS', 200],
    ['FAMILY', 200],
    ['SYSTEM', 400],
  ])('S-B-066: kaynak %s → %i; aşama değişmez, sayılır', async (source, status) => {
    const id = await dispatched();
    expect((await w.close112(id, { followUp: true, source, note: 'yolda dediler' })).status).toBe(status);
    const v = await view(id);
    expect(v.followUps).toBe(status === 200 ? 1 : 0);
    expect(v.status).toBe('NOTIFIED');
    if (status === 200) {
      expect(v.timeline.at(-1)).toMatchObject({ followUp: true, source, actorId: OP });
      expect((await w.audit(id, 'dispatch.updated'))[0]!.data).toMatchObject({ followUp: true, source });
    }
  });

  it('S-B-066: üç arama üç sayılır; kaynak verilmezse 112 (EMS); sıradan güncelleme sayılmaz', async () => {
    const id = await dispatched();
    for (let i = 0; i < 3; i++) await w.close112(id, { followUp: true });
    await w.close112(id, { note: 'not' });
    const v = await view(id);
    expect(v.followUps).toBe(3);
    expect(v.timeline.filter((x) => x.followUp).map((x) => x.source)).toEqual(['EMS', 'EMS', 'EMS']);
    expect((await w.close112(id, { followUp: 'evet' })).status).toBe(400);
  });
});

describe('S-B-067 olay ambulans varmadan kapanır', () => {
  it.each(['NOTIFIED', 'EN_ROUTE', 'ON_SCENE'] as const)(
    'S-B-067: %s iken kapanış → süreç açık listede kalır, izlenir ve tamamlanır',
    async (at) => {
      const id = await dispatched();
      if (at !== 'NOTIFIED') await stage(id, at);
      expect((await w.closeEvent(id, { outcome: 'EMERGENCY' })).status).toBe(204);
      expect((await w.event(id)).state).toBe('CLOSED');
      const list = async () =>
        ((await w.api('GET', '/events/dispatches?open=1')).body as unknown as DispatchView[]).map((d) => d.eventId);
      expect(await list()).toEqual([id]);
      expect(timer(id)).toBe(true);
      await fire(id, 60);
      expect(await reminders(id)).toEqual([at === 'ON_SCENE' ? 'O-DISPATCH-OPEN' : 'O-DISPATCH-REMIND']);
      expect((await stage(id, 'COMPLETED')).status).toBe(200);
      expect(await list()).toEqual([]);
      expect(timer(id)).toBe(false);
    },
  );
});

describe('S-B-069 test olayında 112', () => {
  it('S-B-069: TEST olayında 112 adımı yürür; gerçek süreç, aileye 112 haberi ve amir uyarısı yok', async () => {
    w.withNotify();
    const { id } = await w.claimed('TEST', {}, await w.familyPerson());
    expect((await w.escalate(id, { reason: 'deneme' })).status).toBe(200);
    expect((await w.current(id))!.kind).toBe('CALL_112');
    await w.reach112(id);
    expect((await w.api('GET', `/events/${id}/dispatch`)).status).toBe(404);
    // Yalnız "test araması sırada" haberi gider.
    expect(new Set((await w.planned(id)).map((x) => x.split(':')[0]))).toEqual(new Set(['F-TEST-QUEUED']));
    expect(await w.alertsOf(id)).toEqual([]);
    expect(timer(id)).toBe(false);
  });

  it('S-B-069: TEST iken SOS gelirse olay gerçektir: 112 süreci açılır', async () => {
    w.withNotify();
    const { id, person } = await w.queued('TEST', {}, await w.familyPerson());
    await w.send('SOS', { protectedPersonId: person });
    expect(await w.event(id)).toMatchObject({ type: 'SOS', is_test: false, priority: 1 });
    await w.s.chain.claim(id, OP);
    await w.escalate(id);
    await w.reach112(id);
    expect(await view(id)).toMatchObject({ status: 'NOTIFIED', open: true });
    expect(timer(id)).toBe(true);
    expect(await w.planned(id)).toEqual(expect.arrayContaining(['F-EVT-SOS:SMS', 'F-EVT-112:PUSH', 'F-EVT-112:SMS']));
  });
});
