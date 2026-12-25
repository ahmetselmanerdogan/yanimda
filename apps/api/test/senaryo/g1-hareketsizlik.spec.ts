import { describe, expect, it } from 'vitest';

import { OpenApiBody } from '../../src/common/openapi-body';
import { RecordingPush } from '../../src/modules/device/push.port';
import { NotifyService } from '../../src/modules/notify/notify.service';
import { ScreeningService } from '../../src/modules/screening/screening.service';
import { FakeProvider } from '../../src/modules/telephony/fake-cpaas';
import { TelephonyService } from '../../src/modules/telephony/telephony.service';
import { type Cihaz, DK, dunya, gecisler, type Gonderi, ist, KISI, kod, SN } from './g1-destek';

/** G1 hareketsizlik akışı (S-A-026 … S-A-036; S-A-033 katalogda yok). */
const d = dunya();
const KUYRUK = ['CREATED', 'DEVICE_PROMPT', 'ESCALATED', 'OPERATOR_QUEUE'];
const ogrenme = (until: Date | null) =>
  d.h.pg.query('UPDATE profile.protected_person SET learning_mode_until = $2 WHERE id = $1', [KISI, until]);
/** Sahte CPaaS ile sesli ön eleme; numaranın son hanesi cevabı belirler (0: cevap yok). */
const onEleme = async (son: string) => {
  const fake: FakeProvider = new FakeProvider({
    stepMs: 1,
    transport: async (url, params) => {
      const u = new URL(url);
      await screening.webhook(u.pathname.split('/').at(-1) as 'gather' | 'status', u.searchParams.get('s')!, params);
    },
  });
  const tel = new TelephonyService(d.h.db, d.h.outbox, fake, null, {
    CPAAS_WEBHOOK_BASE: 'https://api.test',
    COUNTRY_CODE: 'TR',
  });
  const screening = new ScreeningService(d.h.db, tel, d.events);
  screening.onModuleInit();
  await tel.setContacts(KISI, [{ role: 'ELDER', phone: `+90555000001${son}` }]);
  return fake;
};

describe('sessiz soru', () => {
  it.each(['saat', 'telefon', 'kayitsiz'] as Cihaz[])(
    'S-A-026: %s, ön eleme kapalı → 120 sn cevapsız, P2 kuyruk',
    async (cihaz) => {
      await d.gonder(cihaz, 'INACTIVITY', { value: 45 });
      expect(await d.olay()).toMatchObject({ type: 'INACTIVITY', priority: 2, state: 'DEVICE_PROMPT' });
      await d.gec(119 * SN);
      expect((await d.olay()).state).toBe('DEVICE_PROMPT');
      await d.gec(SN);
      const ev = await d.olay();
      expect(gecisler(ev)).toEqual(KUYRUK);
      expect(ev.priority).toBe(2);
      expect((await d.events.queue()).map((e) => e.id)).toEqual([ev.id]);
    },
  );

  it.each([
    ['saat', '0', 'OPERATOR_QUEUE'], // cevap yok
    ['telefon', '6', 'OPERATOR_QUEUE'], // anlaşılmaz
    ['saat', '2', 'CLOSED'], // "evet iyiyim"
  ] as [Cihaz, string, string][])('S-A-026: %s, ön eleme açık, arama sonucu %s → %s', async (cihaz, son, durum) => {
    const fake = await onEleme(son);
    await d.gonder(cihaz, 'INACTIVITY', { value: 45 });
    await d.gec(121 * SN);
    expect(fake.screens).toHaveLength(1);
    await d.gec(3 * DK);
    await fake.screensSettled;
    expect(await d.olay()).toMatchObject({ type: 'INACTIVITY', priority: 2, state: durum });
  });
});

describe('eşik', () => {
  it.each([0, 29, 29.9, -5])('S-A-027: value=%s → sinyal kabul, olay yok', async (value) => {
    expect(await d.parti(d.govde('saat', 'INACTIVITY', { value }))).toMatchObject({ accepted: 1, rejected: [] });
    expect(await d.olaylar()).toEqual([]);
  });

  it.each([
    [30, 1],
    [30.0001, 1],
    [31, 1],
    [100000, 1],
    [undefined, 1], // değer yok: eşiği cihaz kendisi aşmıştır
    [-5, 0],
  ])('S-A-028: value=%s → %i olay', async (value, n) => {
    await d.gonder('saat', 'INACTIVITY', value === undefined ? {} : { value });
    const hepsi = await d.olaylar();
    expect(hepsi).toHaveLength(n);
    if (n) expect(hepsi[0]).toMatchObject({ type: 'INACTIVITY', priority: 2, state: 'DEVICE_PROMPT' });
  });

  it.each([
    [15, 15],
    [45, 45],
    [90, 90],
    [null, 30],
    [5, 15], // paketin alt sınırına
    [200, 90], // paketin üst sınırına kırpılır
  ])('S-A-029: kişisel eşik %s → %i altı olay açmaz, eşitse açar', async (kisisel, gecerli) => {
    await d.ayar({ hareketsiz: kisisel });
    await d.gonder('saat', 'INACTIVITY', { value: gecerli - 1 });
    expect(await d.olaylar()).toEqual([]);
    await d.gonder('saat', 'INACTIVITY', { value: gecerli });
    expect((await d.olay()).type).toBe('INACTIVITY');
  });

  it.each([
    [14, 400],
    [15, 'ok'],
    [90, 'ok'],
    [91, 400],
    [null, 'ok'],
  ])('S-A-029: PUT thresholds inactivityMin=%s → %s', async (v, beklenen) => {
    const govde = new OpenApiBody('setThresholds');
    expect(await kod((async () => govde.transform({ inactivityMin: v }))())).toBe(beklenen);
  });
});

describe('cevap ve öğrenme modu', () => {
  const IM_OK = { payload: { screen: 'IM_OK' } };
  it.each([
    ['saat', 100, {}, true],
    ['saat', 118 * SN, {}, true],
    ['telefon', 30 * SN, IM_OK, true],
    ['telefon', 118 * SN, IM_OK, true],
    ['telefon', 30 * SN, {}, false], // "İyiyim" ekranı dışından: alarmı saat açtı
  ] as [Cihaz, number, Gonderi, boolean][])(
    'S-A-030: %s OK, %i ms, %j → kapanır: %s',
    async (cihaz, ms, ek, kapanir) => {
      await d.gonder('saat', 'INACTIVITY', { value: 45 });
      await d.gec(ms);
      await d.gonder(cihaz, 'OK', ek);
      const ev = await d.olay();
      if (kapanir) {
        expect(gecisler(ev)).toEqual(['CREATED', 'DEVICE_PROMPT', 'CANCELLED_BY_USER', 'CLOSED']);
        expect(ev.confirmedOutcome).toBe('FALSE_ALARM');
        expect(d.timers.pendingIds()).toEqual([]);
      } else {
        expect(ev.state).toBe('DEVICE_PROMPT');
        expect((await d.denetim('event.answer_ignored', ev.id)).map((a) => a.reason)).toEqual(['DEVICE_NOT_ALLOWED']);
      }
      await d.gec(3 * DK);
      expect((await d.olay()).state).toBe(kapanir ? 'CLOSED' : 'OPERATOR_QUEUE');
    },
  );

  it.each([
    ['açık', true, false, 'OPERATOR_QUEUE'],
    ['açık', true, true, 'CLOSED'],
    ['bitmiş', false, false, 'OPERATOR_QUEUE'],
  ])('S-A-031: öğrenme modu %s (ikinci soru: %s), 2. soruya cevap: %s → %s', async (_ad, acik, cevap, son) => {
    await ogrenme(new Date(Date.now() + (acik ? 1 : -1) * 24 * 60 * DK));
    await d.gonder('saat', 'INACTIVITY', { value: 45 });
    await d.gec(121 * SN);
    const ev = await d.olay();
    const tekrar = await d.denetim('event.prompt_repeated', ev.id);
    expect(ev.state).toBe(acik ? 'DEVICE_PROMPT' : 'OPERATOR_QUEUE');
    expect(tekrar).toEqual(acik ? [expect.objectContaining({ reason: 'LEARNING_MODE', ask: 2 })] : []);
    if (cevap) await d.gonder('saat', 'OK');
    await d.gec(121 * SN);
    expect((await d.olay()).state).toBe(son);
    // Üçüncü soru yok.
    expect(await d.denetim('event.prompt_repeated', ev.id)).toHaveLength(acik ? 1 : 0);
  });

  it.each([
    [-SN, 'OPERATOR_QUEUE'],
    [0, 'OPERATOR_QUEUE'],
    [SN, 'DEVICE_PROMPT'],
    [null, 'OPERATOR_QUEUE'],
  ])('S-A-032: öğrenme bitişi = 1. sorunun dolduğu an %s ms → %s', async (fark, durum) => {
    await d.gonder('saat', 'INACTIVITY', { value: 45 });
    const { id } = await d.olay();
    const dolus = Date.now() + d.timers.delayOf(`${id}.silent-ask-expire`)!;
    await ogrenme(fark === null ? null : new Date(dolus + fark));
    await d.gec(dolus - Date.now());
    expect((await d.olay()).state).toBe(durum);
  });

  it('S-A-032: öğrenme modu açıkken FALL ikinci kez sorulmaz, doğrudan kuyruk', async () => {
    await ogrenme(new Date(Date.now() + 24 * 60 * DK));
    await d.gonder('saat', 'FALL');
    await d.gec(61 * SN);
    expect(gecisler(await d.olay())).toEqual(KUYRUK);
  });
});

describe('başka cihazda hareket', () => {
  // Karar H40: olay motoru yalnız sinyali gönderen cihaza bakar; fazla soru güvenli yöndür. docs/07 S3.5 buna göre
  // düzeltildi, beklenti "olay açılmaz"dan "kişiye sorulur"a döndü.
  it.each([
    ['STEPS', DK],
    ['STEPS', 29 * DK],
    ['ON_BODY', DK],
  ])('S-A-034: saatte %s %i ms önce, telefon INACTIVITY → yine kişiye sorulur (S3.5)', async (tur, once) => {
    await d.gonder('saat', 'HEARTBEAT', { device: { onWrist: true } });
    await d.gonder('saat', tur, { value: 1200, device: { onWrist: true } });
    await d.gec(once);
    await d.gonder('telefon', 'INACTIVITY', { value: 45 });
    expect(await d.olay()).toMatchObject({ type: 'INACTIVITY', priority: 2, state: 'DEVICE_PROMPT' });
  });

  it.each([
    [null, 0],
    ['STEPS', 31 * DK],
    ['STEPS', 3 * 60 * DK],
  ])('S-A-034: taze hareket kanıtı yoksa (%s, %i ms) olay açılır', async (tur, once) => {
    if (tur) await d.gonder('saat', tur, { value: 1200, device: { onWrist: true } });
    if (once) await d.gec(once);
    await d.gonder('telefon', 'INACTIVITY', { value: 45 });
    expect(await d.olay()).toMatchObject({ type: 'INACTIVITY', priority: 2 });
  });
});

it.each(['21:59', '22:00', '03:00', '08:00'])(
  'S-A-035: gece penceresi, saat %s → INACTIVITY bastırılmaz',
  async (saat) => {
    const hedef = ist(saat, saat < '12:00' ? '2026-11-11' : '2026-11-10');
    await d.gec(hedef.getTime() - Date.now());
    await d.gonder('saat', 'INACTIVITY', { value: 45 });
    expect(await d.olay()).toMatchObject({ type: 'INACTIVITY', state: 'DEVICE_PROMPT' });
    await d.gec(121 * SN);
    expect((await d.olay()).state).toBe('OPERATOR_QUEUE');
  },
);

it.each([
  ['FALL', SN],
  ['FALL', 118 * SN],
  ['SOS', SN],
  ['SOS', 118 * SN],
])('S-A-036: hareketsizlik sorusu sürerken %s (%i ms) → P1, hemen kuyruk, aile bilgilenir', async (tur, ms) => {
  const notify = new NotifyService(
    d.h.db,
    new RecordingPush(),
    { send: async () => ({ status: 'ok' as const, id: 'm-1' }) },
    new FakeProvider({ stepMs: 1, talkMs: 1, transport: async () => undefined }),
    { NOTIFY_SWEEP_MS: '0' },
  );
  notify.subscribe();
  await d.h.pg.exec(`
    INSERT INTO profile.family_member (id, protected_person_id, subject, role)
      VALUES ('0190a0b0-0000-7000-8000-00000000f001', '${KISI}', 'fam-1', 'OWNER');
    INSERT INTO notify.push_target (id, subject, platform, token)
      VALUES ('0190a0b0-0000-7000-8000-00000000f002', 'fam-1', 'FCM', '${'x'.repeat(40)}');`);
  await d.gonder('saat', 'INACTIVITY', { value: 45 });
  const { id } = await d.olay();
  await d.gec(ms);
  await d.gonder('saat', tur);
  expect(await d.olay()).toMatchObject({ id, type: tur, priority: 1, state: 'OPERATOR_QUEUE' });
  await notify.settled();
  expect(
    await d.h.rows("SELECT code, urgency FROM notify.notification WHERE audience = 'FAMILY' AND channel = 'PUSH'"),
  ).toEqual([{ code: tur === 'FALL' ? 'F-EVT-FALL' : 'F-EVT-SOS', urgency: 'URGENT' }]);
  notify.onModuleDestroy();
  expect(d.timers.pendingIds()).toEqual([]);
});
