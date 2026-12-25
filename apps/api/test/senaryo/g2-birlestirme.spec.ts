import type { SignalSource } from '@yanimda/contracts';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { InMemoryTimers } from '../../src/common/timers/memory-timers';
import type { EventService } from '../../src/modules/event/event.service';
import { createHarness, type Harness } from '../support/harness';
import { acik, denetim, KISI, kisiEkle, olaylar, SAAT, sayaclariKapat, TELEFON, teslim, yeniSayac } from './g2-destek';

/** g2 — çoklu cihaz birleştirme: iptal yetkisi, doğrulama penceresi, cihaz sınıfı (S-A-075, 076, 078, 082 … 086). */
const S1 = 'saat-1';
const S2 = 'saat-2';
const S3 = 'saat-3';
const TEL = 'telefon';
const kaynak = (category: string, tier: string): SignalSource =>
  ({
    kind: 'SIMULATOR',
    role: 'WATCH',
    category,
    tier,
    caps: { sos: true, fall: true, voice: true, location: true },
  }) as SignalSource;

let h: Harness;
let timers: InMemoryTimers;
let events: EventService;
beforeAll(async () => {
  h = await createHarness();
});
beforeEach(async () => {
  await h.reset();
  await kisiEkle(h);
  timers = yeniSayac();
  events = h.events(timers);
});
afterAll(async () => {
  await sayaclariKapat();
  await h.close();
});

const gonder = (kind: string, deviceId: string, extra: Record<string, unknown> = {}) =>
  teslim(kind, { protectedPersonId: KISI, deviceId, source: deviceId === TEL ? TELEFON : SAAT, ...extra });
const tek = async () => {
  const o = await olaylar(events);
  expect(o).toHaveLength(1);
  return o[0]!;
};
const nedenler = async (id: string) => (await denetim(h, id, 'event.answer_ignored')).map((d) => d.reason);
/** Olay ve sorusu `sn` saniye önce açılmış gibi (saat ileri alınamadığı için kayıt geri çekilir). */
const geriAl = async (id: string, sn: number) => {
  await h.pg.query(
    `UPDATE event.event SET created_at = created_at - $2 * interval '1 second',
       device_prompt_until = device_prompt_until - $2 * interval '1 second' WHERE id = $1`,
    [id, sn],
  );
  await h.pg.query(`UPDATE event.transition SET at = at - $2 * interval '1 second' WHERE event_id = $1`, [id, sn]);
};

describe('"İyiyim" kimden kabul edilir', () => {
  it.each(
    ['OK', 'CANCEL'].flatMap((cevap) =>
      [
        { ad: 'payload yok', payload: undefined, kabul: false },
        { ad: 'IM_OK', payload: { screen: 'IM_OK' }, kabul: true },
        { ad: 'im_ok', payload: { screen: 'im_ok' }, kabul: false },
        { ad: 'sayı 1', payload: { screen: 1 }, kabul: false },
        { ad: 'boş metin', payload: { screen: '' }, kabul: false },
      ].map((x) => ({ cevap, ...x })),
    ),
  )('S-A-075: telefondan $cevap, ekran $ad → kabul: $kabul', async ({ cevap, payload, kabul }) => {
    await gonder('FALL', S1);
    const e = await tek();
    await gonder(cevap, TEL, payload ? { payload } : {});
    const son = await tek();
    if (kabul)
      expect(son).toMatchObject({ state: 'CLOSED', confirmedOutcome: 'FALSE_ALARM', cancelledByDeviceId: TEL });
    else {
      expect(son).toMatchObject({ state: 'DEVICE_PROMPT', priority: 1 });
      expect(await nedenler(e.id)).toEqual(['DEVICE_NOT_ALLOWED']);
      // Aynı telefon doğru ekrandan yeniden denerse kabul edilir.
      await gonder(cevap, TEL, { payload: { screen: 'IM_OK' } });
      expect((await tek()).state).toBe('CLOSED');
    }
  });

  it.each([
    { ad: 'takılı', once: ['ON_BODY'], src: SAAT, sinyal: {}, kabul: true },
    { ad: 'takılı (sinyalin kendi bilgisi)', once: [], src: SAAT, sinyal: { onWrist: true }, kabul: true },
    { ad: 'bilinmiyor', once: [], src: SAAT, sinyal: {}, kabul: false },
    { ad: 'çıkarılmış', once: ['OFF_BODY'], src: SAAT, sinyal: { onWrist: false }, kabul: false },
    { ad: 'şarjda', once: ['ON_BODY', 'CHARGE_START'], src: SAAT, sinyal: {}, kabul: false },
    { ad: 'B sınıfı, takılı', once: ['ON_BODY'], src: kaynak('EARBUD', 'B'), sinyal: { onWrist: true }, kabul: false },
    { ad: 'C sınıfı, takılı', once: ['ON_BODY'], src: kaynak('RING', 'C'), sinyal: { onWrist: true }, kabul: false },
  ])('S-A-076: başka cihaz $ad → düşmeyi iptal edebilir mi: $kabul', async (c) => {
    await gonder('ON_BODY', S1); // S1 takılı: ikinci saatin çıkarılması ayrı olay açmasın
    for (const k of c.once) await gonder(k, S2, { source: c.src });
    await gonder('FALL', S1);
    const e = (await acik(events)).find((x) => x.type === 'FALL')!;
    await gonder('CANCEL', S2, {
      source: c.src,
      ...(Object.keys(c.sinyal).length ? { device: c.sinyal } : {}),
    });
    const son = await events.get(e.id);
    expect(son.state).toBe(c.kabul ? 'CLOSED' : 'DEVICE_PROMPT');
    expect(son.cancelledByDeviceId ?? null).toBe(c.kabul ? S2 : null);
    if (!c.kabul) {
      // Reddedilen cevap alarmı durdurmaz: süre dolunca operatöre düşer.
      await timers.fire(e.id, 'prompt-expire');
      expect((await events.get(e.id)).state).toBe('OPERATOR_QUEUE');
    }
  });

  it.each([
    { ad: 'alarmı açan saat', iptal: S1, extra: {} },
    { ad: 'doğrulayan saat', iptal: S2, extra: {} },
    { ad: 'üçüncü, takılı saat', iptal: S3, extra: { device: { onWrist: true } } },
    { ad: 'telefon, İyiyim ekranı', iptal: TEL, extra: { payload: { screen: 'IM_OK' } } },
  ])('S-A-078: doğrulanmış düşmeyi $ad iptal eder → kapanır, 60 dk sonra P4 takip', async ({ iptal, extra }) => {
    await gonder('FALL', S1);
    await gonder('FALL', S2);
    const e = await tek();
    expect(e.corroboratedAt).toBeTruthy();
    await gonder('OK', iptal, extra);
    expect(await tek()).toMatchObject({
      state: 'CLOSED',
      confirmedOutcome: 'FALSE_ALARM',
      cancelledByDeviceId: iptal,
    });
    expect(await denetim(h, e.id, 'event.follow_up_planned')).toEqual([
      { minutes: 60, reason: 'CROSS_DEVICE_CANCEL', by: iptal },
    ]);
    expect(timers.delayOf(`${e.id}.follow-up`)).toBe(3_600_000);
    await timers.fire(e.id, 'follow-up');
    await timers.idle();
    expect((await acik(events)).map((x) => [x.type, x.priority, x.state])).toEqual([
      ['FOLLOW_UP', 4, 'OPERATOR_QUEUE'],
    ]);
  });
});

describe('İki cihazın düşmesi', () => {
  const an = (iso: string, sn: number) => new Date(Date.parse(iso) + sn * 1000).toISOString();

  it.each([
    { sn: 0, dogrulanir: true },
    { sn: 10, dogrulanir: true },
    { sn: 89, dogrulanir: true },
    { sn: 90, dogrulanir: true },
    { sn: 91, dogrulanir: false },
  ])('S-A-082: ikinci cihazın düşmesi $sn sn sonra → doğrulanmış: $dogrulanir; soru 30 / 60 sn', async (c) => {
    await gonder('FALL', S1);
    const e = await tek();
    await gonder('FALL', S2, { receivedAt: an(e.createdAt, c.sn) });
    const son = await tek();
    expect(son.sourceDeviceIds).toEqual([S1, S2]);
    expect(son.sourceSignalIds).toHaveLength(2);
    expect(!!son.corroboratedAt).toBe(c.dogrulanir);
    const soruldu = son.transitions.find((x) => x.to === 'DEVICE_PROMPT')!.at;
    // İki an ayrı okunur: aralarında birkaç ms olabilir.
    const sure = Date.parse(son.devicePromptUntil!) - Date.parse(soruldu);
    expect(Math.abs(sure - (c.dogrulanir ? 30_000 : 60_000))).toBeLessThan(1000);
    expect(await denetim(h, e.id, 'event.corroborated')).toHaveLength(c.dogrulanir ? 1 : 0);
  });

  it.each([
    { ad: 'farklı cihaz 90 sn', cihaz: S2, sn: 90, sarj: false, dogrulanir: true },
    { ad: 'farklı cihaz 91 sn', cihaz: S2, sn: 91, sarj: false, dogrulanir: false },
    { ad: 'aynı cihaz 10 sn', cihaz: S1, sn: 10, sarj: false, dogrulanir: false },
    { ad: 'aynı cihaz 91 sn', cihaz: S1, sn: 91, sarj: false, dogrulanir: false },
    { ad: 'şarjdaki cihaz (son bilinen durum) 10 sn', cihaz: S2, sn: 10, sarj: true, dogrulanir: false },
  ])('S-A-083: $ad → doğrulanmış: $dogrulanir; olay tek kalır', async ({ cihaz, sn, sarj, dogrulanir }) => {
    if (sarj) await gonder('CHARGE_START', cihaz);
    await gonder('FALL', S1);
    const e = await tek();
    await gonder('FALL', cihaz, { receivedAt: an(e.createdAt, sn) });
    const son = await tek();
    expect(!!son.corroboratedAt).toBe(dogrulanir);
    expect(son).toMatchObject({ type: 'FALL', priority: 1, state: 'DEVICE_PROMPT' });
    expect(son.sourceSignalIds).toHaveLength(2);
  });

  it('S-A-083: "şarjdayım" bilgisini taşıyan ikinci düşme yok sayılır, ilk olayı değiştirmez', async () => {
    await gonder('FALL', S1);
    const ilk = await tek();
    await gonder('FALL', S2, { device: { charging: true } });
    const son = await tek();
    expect(son.corroboratedAt ?? null).toBeNull();
    expect(son.devicePromptUntil).toBe(ilk.devicePromptUntil);
  });

  // 30 sn sınırı duvar saatiyle ölçülür: 29 sn testinde koşu gecikmesine 1 sn pay kalır, bu yüzden 28 kullanılır.
  it.each([
    { sn: 28, durumu: 'DEVICE_PROMPT' },
    { sn: 30, durumu: 'OPERATOR_QUEUE' },
    { sn: 31, durumu: 'OPERATOR_QUEUE' },
    { sn: 59, durumu: 'OPERATOR_QUEUE' },
  ])('S-A-084: doğrulama soru açılışından $sn sn sonra → $durumu', async ({ sn, durumu }) => {
    await gonder('FALL', S1);
    const e = await tek();
    await geriAl(e.id, sn);
    await gonder('FALL', S2);
    const son = await tek();
    expect(son.corroboratedAt).toBeTruthy();
    expect(son.state).toBe(durumu);
    if (durumu === 'OPERATOR_QUEUE')
      expect(son.transitions.find((x) => x.to === 'ESCALATED')!.note).toBe('doğrulanmış düşme');
  });

  it.each([
    { ad: '2 dk', dakika: 2 },
    { ad: '60 dk', dakika: 60 },
    { ad: '24 sa', dakika: 1440 },
  ])('S-A-085: tamponlanmış $ad eski düşme → tek P1 olay, soru en az 30 sn, iptal edilebilir', async ({ dakika }) => {
    await gonder('FALL', S1);
    const eski = new Date(Date.now() - dakika * 60_000).toISOString();
    await gonder('FALL', S2, { occurredAt: eski, receivedAt: new Date().toISOString() });
    const e = await tek();
    expect(e).toMatchObject({ type: 'FALL', priority: 1, state: 'DEVICE_PROMPT' });
    expect(e.sourceDeviceIds).toEqual([S1, S2]);
    const soruldu = e.transitions.find((x) => x.to === 'DEVICE_PROMPT')!.at;
    expect(Date.parse(e.devicePromptUntil!) - Date.parse(soruldu)).toBeGreaterThanOrEqual(30_000);
    await gonder('CANCEL', S1);
    expect((await tek()).state).toBe('CLOSED');
  });
  // Karar H42: iki düşmenin cihazdaki anları da pencere + 2 dk içinde olmalı.
  it.each([{ dakika: 4 }, { dakika: 60 }, { dakika: 1440 }])(
    'S-A-085: $dakika dk önceki ilgisiz düşme yeni düşmeyi doğrulamaz',
    async ({ dakika }) => {
      await gonder('FALL', S1);
      const eski = new Date(Date.now() - dakika * 60_000).toISOString();
      await gonder('FALL', S2, { occurredAt: eski, receivedAt: new Date().toISOString() });
      const e = await tek();
      expect(e.corroboratedAt ?? null).toBeNull();
      expect(e.sourceDeviceIds).toEqual([S1, S2]); // kaynak olarak eklenir
    },
  );
  it.each([{ dakika: 3 }, { dakika: 60 }])(
    'S-A-085: iki cihaz da $dakika dk çevrimdışıydı, aynı düşmeyi birlikte getirir → doğrulanır',
    async ({ dakika }) => {
      const eski = (sn: number) => new Date(Date.now() - dakika * 60_000 + sn * 1000).toISOString();
      const receivedAt = new Date().toISOString();
      await gonder('FALL', S1, { occurredAt: eski(0), receivedAt });
      await gonder('FALL', S2, { occurredAt: eski(10), receivedAt });
      expect((await tek()).corroboratedAt).toBeTruthy();
    },
  );
  it('S-A-085: olayı eski düşme açtı, taze düşme sonra geldi → eskisi yenisini doğrulamaz', async () => {
    const receivedAt = new Date().toISOString();
    await gonder('FALL', S1, { occurredAt: new Date(Date.now() - 3600_000).toISOString(), receivedAt });
    await gonder('FALL', S2);
    expect((await tek()).corroboratedAt ?? null).toBeNull();
  });
});

describe('Cihaz sınıfı', () => {
  it.each([
    { sinif: 'A', kat: 'WATCH', tur: 'SOS', olay: ['SOS', 1], neden: null },
    { sinif: 'A', kat: 'WATCH', tur: 'FALL', olay: ['FALL', 1], neden: null },
    { sinif: 'A', kat: 'WATCH', tur: 'INACTIVITY', olay: ['INACTIVITY', 2], neden: null },
    { sinif: 'B', kat: 'EARBUD', tur: 'SOS', olay: null, neden: 'TIER_B_P1' },
    { sinif: 'B', kat: 'EARBUD', tur: 'FALL', olay: null, neden: 'TIER_B_P1' },
    { sinif: 'B', kat: 'EARBUD', tur: 'INACTIVITY', olay: ['INACTIVITY', 2], neden: null },
    { sinif: 'C', kat: 'RING', tur: 'SOS', olay: null, neden: 'TIER_C' },
    { sinif: 'C', kat: 'RING', tur: 'FALL', olay: null, neden: 'TIER_C' },
    { sinif: 'C', kat: 'RING', tur: 'INACTIVITY', olay: null, neden: 'TIER_C' },
  ])('S-A-086: $sinif sınıfından $tur → olay $olay, denetim $neden', async ({ sinif, kat, tur, olay, neden }) => {
    const anahtar = `g2-086:${Math.random()}`;
    await gonder(tur, 'cihaz', { source: kaynak(kat, sinif), idempotencyKey: anahtar });
    expect((await olaylar(events)).map((e) => [e.type, e.priority])).toEqual(olay ? [olay] : []);
    const d = await h.rows<{ data: { reason: string; kind: string } }>(
      `SELECT data FROM audit.log WHERE action = 'signal.ignored' AND (entity_id = $1 OR data->>'idempotencyKey' = $1)`,
      [anahtar],
    );
    expect(d.map((x) => x.data.reason)).toEqual(neden ? [neden] : []);
  });
});
