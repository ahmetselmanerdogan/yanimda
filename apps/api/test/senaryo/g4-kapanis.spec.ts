import { randomUUID } from 'node:crypto';

import type { EventType } from '@yanimda/contracts';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { as, MIN, OP, World } from './g4-kurulum';

/** g4: kapanış sonuçları, amir görünürlüğü, takip araması, açık bırakılan teyitli olay (S-B-070 … S-B-079). */
const w = new World();
beforeAll(() => w.open());
beforeEach(() => w.reset());
afterAll(() => w.close());

const HOUR = 60 * MIN;
const dispatchStatus = async (id: string) => {
  await w.drain();
  const r = await w.api('GET', `/events/${id}/dispatch`);
  return r.status === 200 ? r.body.status : null;
};
const followUpDelay = (id: string) => w.s.timers.delayOf(`${id}.follow-up`);

describe('S-B-070 kişiyle konuşulmadan "iyi" kapanış', () => {
  type Chain = 'arama yok' | 'yalnız cevapsız' | 'yakına ulaşıldı, değerlendirme yok';
  const prepare = async (type: string, c: Chain) => {
    const { id } = await w.claimed(type);
    if (c === 'yalnız cevapsız') await w.walkTo(id, 'CALL_112');
    if (c === 'yakına ulaşıldı, değerlendirme yok')
      await w.result(id, (await w.walkTo(id, 'CALL_CONTACT')).n, { result: 'REACHED' });
    return id;
  };
  const cases = ['SOS', 'FALL'].flatMap((type) =>
    ['OK', 'FALSE_ALARM'].flatMap((outcome) =>
      (['arama yok', 'yalnız cevapsız', 'yakına ulaşıldı, değerlendirme yok'] as const).map(
        (c) => [type, outcome, c] as const,
      ),
    ),
  );
  it.each(cases)('S-B-070: %s, %s, %s → gerekçesiz 400; gerekçeyle kapanır, amir görür', async (type, outcome, c) => {
    const id = await prepare(type, c);
    const before = (await w.event(id)).state;
    for (const note of [undefined, '', '   ']) {
      const r = await w.closeEvent(id, { outcome, ...(note === undefined ? {} : { note }) });
      expect([r.status, r.body.code]).toEqual([400, 'O-ERR-CLOSE-REASON']);
    }
    expect((await w.event(id)).state).toBe(before);
    expect(await w.alertsOf(id)).toEqual([]);

    expect((await w.closeEvent(id, { outcome, note: 'kapıcı gördü' })).status).toBe(204);
    expect(await w.event(id)).toMatchObject({ state: 'CLOSED', confirmed_outcome: outcome });
    expect(await w.alertsOf(id)).toEqual(['O-CLOSE-UNVERIFIED']);
    expect(await w.audit(id, 'event.closed_unverified')).toMatchObject([{ actor_id: OP, data: { type, outcome } }]);
  });

  // T-113: değerlendirmesiz "ulaşıldı" (hat kesildi, konuşamıyor) görüşme sayılmaz; 112 süresi taramasıyla aynı tanım.
  it('S-B-070: kişinin cihazına ulaşıldı ama durumu değerlendirilmedi → gerekçesiz 400', async () => {
    const { id } = await w.claimed('SOS');
    await w.result(id, 1, { result: 'REACHED' });
    const r = await w.closeEvent(id, { outcome: 'OK' });
    expect([r.status, r.body.code]).toEqual([400, 'O-ERR-CLOSE-REASON']);
  });

  it('S-B-070: kişiye ulaşıldı ve durumu değerlendirildiyse gerekçe istenmez, uyarı çıkmaz (karşı örnek)', async () => {
    const { id } = await w.claimed('SOS');
    await w.result(id, 1, { result: 'REACHED', assessment: 'OK' });
    expect((await w.closeEvent(id, { outcome: 'OK' })).status).toBe(204);
    expect(await w.alertsOf(id)).toEqual([]);
  });

  it.each(['arama yok', 'yalnız cevapsız', 'yakına ulaşıldı, değerlendirme yok'] as const)(
    'S-B-070: SOS, TEST sonucu, %s → 400',
    async (c) => {
      const id = await prepare('SOS', c);
      const r = await w.closeEvent(id, { outcome: 'TEST', note: 'deneme' });
      expect([r.status, r.body.code]).toEqual([400, 'O-ERR-CLOSE-NOT-TEST']);
    },
  );
});

describe('S-B-071 gerçek alarm TEST diye kapanmaz', () => {
  it.each(['SOS', 'FALL', 'INACTIVITY'])('S-B-071: %s + TEST → 400, olay operatörde kalır', async (type) => {
    const { id } = await w.claimed(type);
    const r = await w.closeEvent(id, { outcome: 'TEST', note: 'denemeydi' });
    expect([r.status, r.body.code]).toEqual([400, 'O-ERR-CLOSE-NOT-TEST']);
    expect(await w.event(id)).toMatchObject({ state: 'OPERATOR_ASSIGNED', operator_id: OP, confirmed_outcome: null });
  });

  it('S-B-071: test olayı TEST ile kapanır (karşı örnek); teste gelen SOS sonrası artık kapanmaz', async () => {
    const t1 = await w.claimed('TEST');
    expect((await w.closeEvent(t1.id, { outcome: 'TEST' })).status).toBe(204);
    const t2 = await w.claimed('TEST');
    await w.send('SOS', { protectedPersonId: t2.person });
    expect((await w.closeEvent(t2.id, { outcome: 'TEST' })).status).toBe(400);
  });
});

describe('S-B-072 / S-B-073 gerçek alarm ulaşılamadı', () => {
  it.each([
    ['SOS', { notified112: false }],
    ['SOS', {}],
    ['FALL', { notified112: false }],
    ['FALL', {}],
  ])('S-B-072: %s ulaşılamadı, %j → kapanır, amir uyarısı ve denetim, 112 süreci yok', async (type, extra) => {
    const { id } = await w.claimed(type);
    await w.walkTo(id, 'CALL_112');
    expect((await w.closeEvent(id, { outcome: 'UNREACHABLE', ...extra })).status).toBe(204);
    expect(await w.event(id)).toMatchObject({ state: 'CLOSED', confirmed_outcome: 'UNREACHABLE' });
    expect(await w.alertsOf(id)).toEqual(['O-CLOSE-UNREACHABLE-NO-112']);
    expect(await w.audit(id, 'event.closed_without_112')).toHaveLength(1);
    expect(await dispatchStatus(id)).toBeNull();
  });

  it.each(['SOS', 'FALL'])('S-B-073: %s ulaşılamadı, 112 dışarıdan arandı → 112 süreci açılır', async (type) => {
    const { id } = await w.claimed(type);
    expect((await w.closeEvent(id, { outcome: 'UNREACHABLE', notified112: true })).status).toBe(204);
    expect(await w.event(id)).toMatchObject({ state: 'CLOSED', confirmed_outcome: 'UNREACHABLE' });
    expect(await dispatchStatus(id)).toBe('NOTIFIED');
    expect(await w.alertsOf(id)).toEqual([]);
    const path = await w.h.rows<{ to_state: string }>(
      'SELECT to_state FROM event.transition WHERE event_id = $1 ORDER BY at, id',
      [id],
    );
    expect(path.map((t) => t.to_state).slice(-3)).toEqual(['CONFIRMED_EMERGENCY', 'DISPATCH', 'CLOSED']);
  });

  it.each(['true', 1, 'evet'])('S-B-073: notified112 = %j → 400, olay açık kalır', async (notified112) => {
    const { id } = await w.claimed('FALL');
    expect((await w.closeEvent(id, { outcome: 'UNREACHABLE', notified112 })).status).toBe(400);
    expect((await w.event(id)).state).toBe('OPERATOR_ASSIGNED');
  });
});

describe('S-B-074 P2 olay ulaşılamadı', () => {
  /** Operatörün üstlendiği alarm dışı olay. */
  async function claimed(type: EventType, person: string = randomUUID()) {
    if (type === 'INACTIVITY') return (await w.claimed('INACTIVITY', {}, person)).id;
    const sourceId = `g4:${randomUUID()}`;
    if (type === 'WELFARE_CHECK') await w.s.events.raiseWelfare(person, 'ALL_SILENT', sourceId, new Date());
    else if (type === 'HEART_ANOMALY')
      await w.s.events.raiseVital(type, { protectedPersonId: person, sourceId, note: 'HR_HIGH', priority: 2 });
    else
      await w.h.rows(
        `INSERT INTO event.event (id, protected_person_id, type, priority, state, source_signal_ids, escalated_at)
         VALUES (gen_random_uuid(), $1, $2, 3, 'OPERATOR_QUEUE', ARRAY[$3], now())`,
        [person, type, sourceId],
      );
    const { id } = await w.openEvent(person);
    await w.s.chain.claim(id, OP);
    return id;
  }
  const TYPES = ['INACTIVITY', 'WELFARE_CHECK', 'HEART_ANOMALY', 'COVERAGE_GAP'] as const;

  it.each(TYPES)('S-B-074: %s ulaşılamadı → kapanır, sonuç kayıtlı, sahte 112 süreci yok', async (type) => {
    const id = await claimed(type);
    expect((await w.event(id)).type).toBe(type);
    expect((await w.closeEvent(id, { outcome: 'UNREACHABLE' })).status).toBe(204);
    expect(await w.event(id)).toMatchObject({ state: 'CLOSED', confirmed_outcome: 'UNREACHABLE' });
    expect(await dispatchStatus(id)).toBeNull();
  });

  it.each(['INACTIVITY', 'WELFARE_CHECK', 'HEART_ANOMALY'] as const)(
    'S-B-074: %s (P2) ulaşılamadı, 112 yok → amire uyarı',
    async (type) => {
      const id = await claimed(type);
      await w.closeEvent(id, { outcome: 'UNREACHABLE' });
      expect(await w.alertsOf(id)).toEqual(['O-CLOSE-UNREACHABLE-NO-112']);
    },
  );
  it('S-B-074: P3 kapsama boşluğu ulaşılamadı → amire uyarı yok (alarm değil)', async () => {
    const id = await claimed('COVERAGE_GAP');
    await w.closeEvent(id, { outcome: 'UNREACHABLE' });
    expect(await w.alertsOf(id)).toEqual([]);
  });

  // Değer olayı F-VITAL-RESULT, diğerleri F-EVT-UNREACHABLE alır (docs/07 S5.10).
  const familyAfterClose = async (type: (typeof TYPES)[number]) => {
    w.withNotify();
    const id = await claimed(type, await w.familyPerson());
    const before = await w.planned(id);
    await w.closeEvent(id, { outcome: 'UNREACHABLE' });
    return (await w.planned(id)).length - before.length;
  };
  it.each(['INACTIVITY', 'WELFARE_CHECK'] as const)('S-B-074: %s ulaşılamadı → aileye haber', async (type) => {
    expect(await familyAfterClose(type)).toBeGreaterThan(0);
  });
  it('S-B-074: HEART_ANOMALY ulaşılamadı → aileye haber (F-VITAL-RESULT)', async () => {
    expect(await familyAfterClose('HEART_ANOMALY')).toBeGreaterThan(0);
  });

  it.each(['INACTIVITY', 'WELFARE_CHECK'] as const)(
    'S-B-074: %s ulaşılamadı, 112 dışarıdan arandı → 112 süreci açılır',
    async (type) => {
      const id = await claimed(type);
      expect((await w.closeEvent(id, { outcome: 'UNREACHABLE', notified112: true })).status).toBe(204);
      expect(await dispatchStatus(id)).toBe('NOTIFIED');
      expect(await w.alertsOf(id)).toEqual([]); // 112 arandı: "112'siz kapandı" denmez
    },
  );
});

describe('S-B-075 acil teyitli olay 112 adımı olmadan kapanır', () => {
  it.each(['OK', 'FALSE_ALARM', 'UNREACHABLE'])('S-B-075: sonuç %s → 409', async (outcome) => {
    const { id } = await w.inState('SOS', 'CONFIRMED_EMERGENCY');
    const r = await w.closeEvent(id, { outcome, note: 'x' });
    expect([r.status, r.body.code]).toEqual([409, 'O-ERR-CLOSE-EMERGENCY-ONLY']);
    expect((await w.event(id)).state).toBe('CONFIRMED_EMERGENCY');
  });

  it('S-B-075: sonuç TEST → reddedilir (gerçek olayda 400), olay acil teyitli kalır', async () => {
    const { id } = await w.inState('SOS', 'CONFIRMED_EMERGENCY');
    expect((await w.closeEvent(id, { outcome: 'TEST', note: 'x' })).status).toBe(400);
    expect((await w.event(id)).state).toBe('CONFIRMED_EMERGENCY');
  });

  it.each([
    ['false', { notified112: false }],
    ['yok', {}],
  ])('S-B-075: EMERGENCY, notified112 %s → CLOSED + O-CLOSE-NO-112, 112 süreci yok', async (_ad, extra) => {
    const { id } = await w.inState('SOS', 'CONFIRMED_EMERGENCY');
    expect((await w.closeEvent(id, { outcome: 'EMERGENCY', ...extra })).status).toBe(204);
    expect(await w.alertsOf(id)).toEqual(['O-CLOSE-NO-112']);
    expect(await w.audit(id, 'event.closed_without_112')).toHaveLength(1);
    expect(await dispatchStatus(id)).toBeNull();
  });

  it('S-B-075: EMERGENCY, 112 yok → 24 saat sonra takip; aileye "112 arandı" gitmez', async () => {
    w.withNotify();
    const { id } = await w.inState('SOS', 'CONFIRMED_EMERGENCY', await w.familyPerson());
    expect((await w.closeEvent(id, { outcome: 'EMERGENCY' })).status).toBe(204);
    expect(followUpDelay(id)).toBe(24 * HOUR);
    expect((await w.planned(id)).filter((b) => b.startsWith('F-EVT-112'))).toEqual([]);
    // Karşılaştırma: 112 arandıysa haber gider (yukarıdaki boş liste kurulumdan değil, karardan).
    const { id: arandi } = await w.inState('SOS', 'CONFIRMED_EMERGENCY', await w.familyPerson());
    await w.closeEvent(arandi, { outcome: 'EMERGENCY', notified112: true });
    expect((await w.planned(arandi)).some((b) => b.startsWith('F-EVT-112'))).toBe(true);
  });

  it('S-B-075: EMERGENCY, notified112 true → 112 süreci açılır, uyarı yok', async () => {
    const { id } = await w.inState('SOS', 'CONFIRMED_EMERGENCY');
    expect((await w.closeEvent(id, { outcome: 'EMERGENCY', notified112: true })).status).toBe(204);
    expect(await dispatchStatus(id)).toBe('NOTIFIED');
    expect(await w.alertsOf(id)).toEqual([]);
  });
});

describe('S-B-076 takip araması', () => {
  it.each([
    [undefined, 24],
    [1, 1],
    [24, 24],
    [168, 168],
  ])('S-B-076: followUpAfterHours %s → %i saat sonra P4 takip olayı', async (value, hours) => {
    const { id, person } = await w.inState('SOS', 'DISPATCH');
    const body = { outcome: 'EMERGENCY', ...(value === undefined ? {} : { followUpAfterHours: value }) };
    expect((await w.closeEvent(id, body)).status).toBe(204);
    expect(followUpDelay(id)).toBe(hours * HOUR);
    expect((await w.audit(id, 'event.follow_up_planned'))[0]!.data).toEqual({ hours });
    await w.s.timers.fire(id, 'follow-up');
    await w.s.timers.fire(id, 'follow-up'); // çift teslim ikinci takip açmaz
    const evs = (await w.eventsOf(person)).filter((e) => e.type === 'FOLLOW_UP');
    expect(evs).toMatchObject([{ priority: 4, state: 'OPERATOR_QUEUE', is_test: false }]);
  });

  it.each([0, 169, 1.5, -1, '24'])('S-B-076: followUpAfterHours %j → 400, olay açık, takip yok', async (value) => {
    const { id } = await w.inState('SOS', 'DISPATCH');
    expect((await w.closeEvent(id, { outcome: 'EMERGENCY', followUpAfterHours: value })).status).toBe(400);
    expect((await w.event(id)).state).toBe('DISPATCH');
    expect(followUpDelay(id)).toBeUndefined();
  });

  it('S-B-076: "iyi" kapanışta takip yalnız istenirse planlanır', async () => {
    const a = await w.inState('SOS', 'CONFIRMED_OK');
    await w.closeEvent(a.id, { outcome: 'OK' });
    expect(followUpDelay(a.id)).toBeUndefined();
    const b = await w.inState('SOS', 'CONFIRMED_OK');
    await w.closeEvent(b.id, { outcome: 'OK', followUpAfterHours: 2 });
    expect(followUpDelay(b.id)).toBe(2 * HOUR);
  });
});

describe('S-B-077 kapanış doğrulamaları', () => {
  it.each([
    ['gövde yok', undefined],
    ['sonuç yok', {}],
    ['sonuç geçersiz', { outcome: 'DONE' }],
    ['sonuç küçük harf', { outcome: 'ok' }],
    ['sonuç null', { outcome: null }],
    ['not 2001', { outcome: 'OK', note: 'x'.repeat(2001) }],
    ['not sayı', { outcome: 'OK', note: 5 }],
    ['takip metin', { outcome: 'OK', followUpAfterHours: 'yarın' }],
    ['notified112 metin', { outcome: 'EMERGENCY', notified112: 'evet' }],
  ])('S-B-077: %s → 400, olay ve zincir değişmez', async (_ad, body) => {
    const { id } = await w.inState('SOS', 'CONFIRMED_OK');
    expect((await w.closeEvent(id, body)).status).toBe(400);
    expect(await w.event(id)).toMatchObject({ state: 'CONFIRMED_OK', confirmed_outcome: null });
  });

  it('S-B-077: 2000 karakter not kabul; bekleyen adımlar "closed" gerekçesiyle kapanır', async () => {
    const { id } = await w.inState('SOS', 'CONTACT_CHAIN');
    expect((await w.closeEvent(id, { outcome: 'OK', note: 'x'.repeat(2000) })).status).toBe(204);
    const rest = (await w.steps(id)).slice(1);
    expect(new Set(rest.map((s) => s.result))).toEqual(new Set(['SKIPPED']));
    expect(rest.some((s) => s.reason === 'closed')).toBe(true);
  });

  it('S-B-077: başka operatör 409, kuyruktaki olay 409, olmayan olay 404', async () => {
    const mine = await w.inState('SOS', 'CONFIRMED_OK');
    expect((await w.closeEvent(mine.id, { outcome: 'OK' }, as('op-2'))).status).toBe(409);
    expect((await w.event(mine.id)).state).toBe('CONFIRMED_OK');
    const queued = await w.queued('SOS');
    expect((await w.closeEvent(queued.id, { outcome: 'OK', note: 'x' })).status).toBe(409);
    expect((await w.event(queued.id)).state).toBe('OPERATOR_QUEUE');
    expect((await w.closeEvent(randomUUID(), { outcome: 'OK', note: 'x' })).status).toBe(404);
  });
});

describe('S-B-078 "iyi" teyitli olay kapatılmadan bırakılır', () => {
  it.each([
    ['10 dk', 10 * MIN],
    ['8 saat', 8 * HOUR],
  ])('S-B-078: %s sonra kilit düşer, amire uyarı, olay açık ve üstlenilebilir', async (_ad, ms) => {
    const { id } = await w.inState('SOS', 'CONFIRMED_OK');
    await w.s.events.releaseExpiredLocks(new Date(Date.now() + ms));
    expect(await w.alertsOf(id)).toEqual(['O-LOCK-LOST']);
    expect((await w.event(id)).state).toBe('CONFIRMED_OK');
    expect((await w.api('POST', `/events/${id}/claim`, undefined, as('op-2'))).status).toBe(200);
    expect((await w.closeEvent(id, { outcome: 'OK' }, as('op-2'))).status).toBe(204);
  });

  it.each(['SOS', 'FALL', 'INACTIVITY'])('S-B-078: bırakılmış olay yeni %s alarmını yutmaz', async (type) => {
    const { id, person } = await w.inState('SOS', 'CONFIRMED_OK');
    await w.s.events.releaseExpiredLocks(new Date(Date.now() + 8 * HOUR));
    await w.send(type, { protectedPersonId: person });
    const evs = await w.eventsOf(person);
    expect(evs).toHaveLength(2);
    expect(evs.find((e) => e.id === id)!.state).toBe('CLOSED');
    expect(evs.find((e) => e.id !== id)).toMatchObject({ type });
  });

  it('S-B-078: 8 saat boyunca bırakılan olay yeniden uyarılır ya da kapanır', async () => {
    const { id } = await w.inState('SOS', 'CONFIRMED_OK');
    for (const h of [0.2, 1, 2, 4, 8]) await w.s.events.releaseExpiredLocks(new Date(Date.now() + h * HOUR));
    const alerts = (await w.alertsOf(id)).length;
    expect(alerts > 1 || (await w.event(id)).state === 'CLOSED').toBe(true);
  });

  it('S-B-078: sahipsiz "iyi" teyitli olay 30 dk’da bir yinelenir; iki API kopyası çift uyarı üretmez', async () => {
    const { id } = await w.inState('SOS', 'CONFIRMED_OK');
    // Tarama saati gerçek saatten ileri; uyarı satırları da o ana çekilir.
    const tara = async (dk: number) => {
      const an = new Date(Date.now() + dk * MIN);
      const once = (await w.alertsOf(id)).length;
      await Promise.all([w.s.events.releaseExpiredLocks(an), w.s.events.releaseExpiredLocks(an)]);
      const yeni = (await w.alertsOf(id)).length - once;
      return yeni;
    };
    const uyarilar: number[] = [];
    for (const dk of [10, 11, 25, 41, 42, 72, 73]) uyarilar.push(await tara(dk));
    expect(uyarilar).toEqual([1, 0, 0, 1, 0, 1, 0]);
    expect((await w.event(id)).state).toBe('CONFIRMED_OK'); // sistem kendisi kapatmaz
  });

  it('S-B-078: bırakılmış olay varken yerinde kontrol (P2) operatöre düşer', async () => {
    const { person } = await w.inState('SOS', 'CONFIRMED_OK');
    await w.s.events.releaseExpiredLocks(new Date(Date.now() + 8 * HOUR));
    await w.s.events.raiseWelfare(person, 'ALL_SILENT', `g4:${randomUUID()}`, new Date());
    expect((await w.eventsOf(person)).some((e) => e.type === 'WELFARE_CHECK')).toBe(true);
  });
  it('S-B-078: eski olay sistemce kapandı diye yerinde kontrol "kişi iyi" sayılıp bastırılmaz', async () => {
    const { id, person } = await w.inState('SOS', 'CONFIRMED_OK');
    const once = new Date(Date.now() - 3 * HOUR);
    await w.h.rows(`UPDATE event.transition SET at = at - interval '8 hours' WHERE event_id = $1`, [id]);
    await w.h.rows(`UPDATE event.event SET created_at = created_at - interval '8 hours' WHERE id = $1`, [id]);
    await w.send('OFF_BODY', { protectedPersonId: person, occurredAt: lastNoon() });
    expect((await w.event(id)).state).toBe('CLOSED'); // sistem az önce kapattı; teyit 8 saatlik
    expect(await w.s.events.raiseWelfare(person, 'ALL_SILENT', `g4:${randomUUID()}`, once)).not.toBeNull();
    expect((await w.eventsOf(person)).at(-1)).toMatchObject({ type: 'WELFARE_CHECK' });
  });
  it('S-B-078: "iyi" teyidi boşluktan sonra verilmiş, olay henüz kapatılmamış → yerinde kontrol açılmaz, operatörün olayı kapanmaz', async () => {
    const once = new Date(Date.now() - 3 * HOUR);
    const { id, person } = await w.inState('SOS', 'CONFIRMED_OK');
    expect(await w.s.events.raiseWelfare(person, 'ALL_SILENT', `g4:${randomUUID()}`, once)).toBe(false);
    expect((await w.eventsOf(person)).map((e) => [e.id, e.state])).toEqual([[id, 'CONFIRMED_OK']]);
    expect((await w.closeEvent(id, { outcome: 'OK' })).status).toBe(204);
  });
  it('S-B-078: bırakılmış olay varken OFF_BODY bekleme olayı açar', async () => {
    const { person } = await w.inState('SOS', 'CONFIRMED_OK');
    await w.s.events.releaseExpiredLocks(new Date(Date.now() + 8 * HOUR));
    await w.send('OFF_BODY', { protectedPersonId: person, occurredAt: lastNoon() });
    expect((await w.eventsOf(person)).some((e) => e.type === 'WATCH_OFF')).toBe(true);
  });
  it('S-B-078: açık olay yokken OFF_BODY bekleme olayı açar (karşı örnek)', async () => {
    const person = randomUUID();
    await w.send('OFF_BODY', { protectedPersonId: person, occurredAt: lastNoon() });
    expect((await w.eventsOf(person)).map((e) => e.type)).toEqual(['WATCH_OFF']);
  });
});

/** En son öğle vakti (İstanbul): OFF_BODY gece penceresine düşüp yok sayılmasın. */
function lastNoon(): string {
  const d = new Date();
  d.setUTCHours(9, 0, 0, 0);
  if (d.getTime() > Date.now()) d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString();
}

describe('S-B-079 eşzamanlı kapanış', () => {
  it.each([2, 5])('S-B-079: %i eşzamanlı istek → biri 204, diğerleri 409; tek kapanış, tek takip', async (n) => {
    const { id } = await w.inState('SOS', 'DISPATCH');
    const r = await Promise.all(Array.from({ length: n }, () => w.closeEvent(id, { outcome: 'EMERGENCY' })));
    expect(r.map((x) => x.status).sort()).toEqual([204, ...Array(n - 1).fill(409)]);
    const closed = await w.h.rows(`SELECT 1 FROM event.transition WHERE event_id = $1 AND to_state = 'CLOSED'`, [id]);
    expect(closed).toHaveLength(1);
    expect(await w.audit(id, 'event.follow_up_planned')).toHaveLength(1);
    expect((await w.outbox('event.closed')).filter((p) => p.eventId === id || p.id === id)).toHaveLength(1);
  });

  it.each([2, 5])('S-B-079: %i eşzamanlı "ulaşılamadı", 112 yok → amire tek uyarı', async (n) => {
    const { id } = await w.inState('SOS', 'CONTACT_CHAIN');
    const r = await Promise.all(
      Array.from({ length: n }, () => w.closeEvent(id, { outcome: 'UNREACHABLE', note: 'kimse açmadı' })),
    );
    expect(r.map((x) => x.status).sort()).toEqual([204, ...Array(n - 1).fill(409)]);
    expect(await w.alertsOf(id)).toEqual(['O-CLOSE-UNREACHABLE-NO-112']);
  });

  it('S-B-079: farklı sonuçlu iki eşzamanlı istekten ilk yazılan kalır', async () => {
    const { id } = await w.inState('SOS', 'CONFIRMED_OK');
    const r = await Promise.all([w.closeEvent(id, { outcome: 'OK' }), w.closeEvent(id, { outcome: 'FALSE_ALARM' })]);
    expect(r.map((x) => x.status).sort()).toEqual([204, 409]);
    const winner = r[0]!.status === 204 ? 'OK' : 'FALSE_ALARM';
    expect((await w.event(id)).confirmed_outcome).toBe(winner);
  });
});
