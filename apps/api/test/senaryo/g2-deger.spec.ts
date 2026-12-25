import type { VitalQuality } from '@yanimda/contracts';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { bus } from '../../src/common/bus';
import type { EventService } from '../../src/modules/event/event.service';
import { DEFAULT_VITALS, loadRulePack, type RulePack, staticRules } from '../../src/modules/event/rules.loader';
import { ScreeningService } from '../../src/modules/screening/screening.service';
import { FakeProvider } from '../../src/modules/telephony/fake-cpaas';
import { TelephonyService } from '../../src/modules/telephony/telephony.service';
import { type EvalInput, evaluate, type VitalPoint } from '../../src/modules/vitals/vitals';
import { VitalsService } from '../../src/modules/vitals/vitals.service';
import { createHarness, type Harness, sig } from '../support/harness';
import {
  denetim,
  dk,
  KISI,
  kisiEkle,
  kodlar,
  olaylar,
  SAAT,
  sayaclariKapat,
  T14,
  teslim,
  yeniSayac,
} from './g2-destek';

/** g2 — değer kuralları (S-A-065, 067 … 070). Kural paketi varsayılanda kapalıdır; açık paket testte türetilir. */
const kapali = loadRulePack('TR');
const acikPaket: RulePack = { ...kapali, vitals: { ...kapali.vitals!, enabled: true } };

let h: Harness;
let events: EventService;
let vitals: VitalsService;
let saat = T14;
beforeAll(async () => {
  h = await createHarness();
});
afterAll(async () => {
  await sayaclariKapat();
  await h.close();
});

const kur = async (paket: RulePack) => {
  await h.reset();
  await h.pg.exec(
    'TRUNCATE health.vital_sample, health.vital_daily, health.vital_baseline, health.vital_profile, health.vital_alert, health.vital_silence, health.vital_review, event.supervisor_alert',
  );
  await kisiEkle(h);
  events = h.events(yeniSayac(), paket);
  vitals = new VitalsService(h.db, h.outbox, events, staticRules(paket));
  vitals.subscribe(bus);
  vitals.clock = () => saat;
  saat = T14;
};
const gonder = async (kind: string, at: Date, extra: Record<string, unknown> = {}) => {
  saat = at;
  const r = await h.signals.accept([
    sig(kind, {
      protectedPersonId: KISI,
      deviceId: 'saat',
      occurredAt: at.toISOString(),
      device: { onWrist: true, batteryPct: 80, connectivity: 'LTE' },
      ...extra,
    }),
  ]);
  await h.worker().drain();
  return r;
};
const ogrenmis = () =>
  h.pg.query('INSERT INTO health.vital_profile (protected_person_id, learning_started_at) VALUES ($1, $2)', [
    KISI,
    dk(T14, -20 * 1440),
  ]);
const say = async (tablo: string) => (await h.rows<{ n: number }>(`SELECT count(*)::int AS n FROM ${tablo}`))[0]!.n;

describe('Sinyal yolu', () => {
  it.each([
    { kind: 'HEART_RATE', value: 35 },
    { kind: 'SPO2', value: 80 },
    { kind: 'SKIN_TEMP_DEVIATION', value: 3 },
  ])('S-A-065: kurallar kapalıyken $kind=$value 12 dk sürer → olay, bildirim, sağlık satırı yok', async (c) => {
    await kur(kapali);
    await ogrenmis();
    for (let m = 0; m < 12; m++)
      expect(await gonder(c.kind, dk(T14, m), { value: c.value })).toMatchObject({ accepted: 1, rejected: [] });
    expect(await say('signal.signal')).toBe(12);
    expect(await olaylar(events)).toEqual([]);
    expect(await kodlar(h)).toEqual([]);
    expect(await say('health.vital_sample')).toBe(0);
    expect(await say('health.vital_alert')).toBe(0);
  });

  it.each([
    { deger: 0, sayilir: false },
    { deger: 24, sayilir: false },
    { deger: 25, sayilir: true },
    { deger: 250, sayilir: true },
    { deger: 251, sayilir: false },
    { deger: 1000, sayilir: false },
  ])('S-A-067: nabız $deger örnek sayılır mı: $sayilir', async ({ deger, sayilir }) => {
    await kur(acikPaket);
    expect(await gonder('HEART_RATE', T14, { value: deger })).toMatchObject({ accepted: 1 });
    const r = await h.rows<{ value: number }>('SELECT value FROM health.vital_sample');
    expect(r.map((x) => Number(x.value))).toEqual(sayilir ? [deger] : []);
  });

  // P2 "hiçbir cihazda hareket yok" ister (tek adım bile hareket); < 20 adım yalnız ortak şarttır: 10 dk kuralı (P3) işler.
  it.each([
    { adim: 0, sure: 4, oncelik: null },
    { adim: 0, sure: 5, oncelik: 2 },
    { adim: 1, sure: 5, oncelik: null },
    { adim: 19, sure: 5, oncelik: null },
    { adim: 19, sure: 11, oncelik: 3 },
    { adim: 20, sure: 5, oncelik: null },
    { adim: 20, sure: 11, oncelik: null },
  ])('S-A-068: nabız 35, $adim adım, $sure dk → öncelik $oncelik', async ({ adim, sure, oncelik }) => {
    await kur(acikPaket);
    await ogrenmis();
    await gonder('ON_BODY', dk(T14, -30));
    await gonder('STEPS', dk(T14, -1), { value: 1000 });
    for (let m = 0; m <= sure; m++) {
      // Her 5 dk'lık pencerede tam `adim` adım kalsın.
      if (m === 3 || m === 8) await gonder('STEPS', dk(T14, m), { value: 1000 + adim * (m === 3 ? 1 : 2) });
      await gonder('HEART_RATE', dk(T14, m), { value: 35 });
    }
    const o = await olaylar(events);
    expect(o.map((e) => [e.type, e.priority])).toEqual(oncelik ? [['HEART_ANOMALY', oncelik]] : []);
    if (oncelik === 2) {
      expect(o[0]).toMatchObject({ state: 'OPERATOR_QUEUE', headOfQueue: true });
      expect(o[0]!.transitions.map((x) => x.to)).not.toContain('DEVICE_PROMPT'); // ön eleme atlanır
    }
  });
});

describe('Oksijen eşiği ve kalite (saf kural)', () => {
  const simdi = T14.getTime();
  const seri = (value: number, q: VitalQuality, dev = 'saat', kaydir = 0): VitalPoint[] =>
    [10, 0].map((m) => ({
      deviceId: dev,
      at: simdi - (m + kaydir) * 60_000,
      value,
      quality: q,
      slice: 'REST',
      worn: true,
      still: true,
      eligible: true,
    }));
  const kural = (spo2: VitalPoint[], copd = false) => {
    const i: EvalInput = {
      now: simdi,
      params: DEFAULT_VITALS,
      person: { learning: false, baseline: null, ...(copd ? { overrides: { copd: true } } : {}) },
      hr: [],
      spo2: spo2.sort((a, b) => a.at - b.at),
      stillCombo: false,
      fallOpen: false,
    };
    return evaluate(i).map((f) => `${f.rule}:P${f.priority}`);
  };
  it.each([
    { deger: 88, q: 'Q2', copd: false, sonuc: ['SPO2_LOW:P3'] },
    { deger: 88, q: 'Q1', copd: false, sonuc: ['SPO2_LOW:P3'] },
    { deger: 88, q: 'Q3', copd: false, sonuc: [] },
    { deger: 89, q: 'Q1', copd: false, sonuc: [] },
    { deger: 89, q: 'Q2', copd: false, sonuc: [] },
    { deger: 85, q: 'Q2', copd: true, sonuc: ['SPO2_LOW:P3'] },
    { deger: 86, q: 'Q2', copd: true, sonuc: [] },
    { deger: 85, q: 'Q3', copd: true, sonuc: [] },
  ] as const)('S-A-069: oksijen $deger, kalite $q, KOAH=$copd → $sonuc', ({ deger, q, copd, sonuc }) => {
    expect(kural(seri(deger, q), copd)).toEqual(sonuc);
  });
  it.each([
    { ad: 'iki Q3 aynı anda, uyuşuyor', kaydir: 0, ikinci: 87, sonuc: ['SPO2_LOW:P3'] },
    { ad: 'iki Q3 5 dk içinde uyuşmuyor', kaydir: 0, ikinci: 97, sonuc: [] },
  ])('S-A-069: $ad → $sonuc', ({ kaydir, ikinci, sonuc }) => {
    expect(kural([...seri(86, 'Q3', 'yuzuk'), ...seri(ikinci, 'Q3', 'kulaklik', kaydir)])).toEqual(sonuc);
  });
});

describe('Sesli ön eleme sürerken cihaz cevabı', () => {
  let fake: FakeProvider;
  beforeEach(async () => {
    await kur(kapali);
    fake = new FakeProvider({ stepMs: 1, transport: async () => undefined }); // arama sonucu gelmez
    const tel = new TelephonyService(h.db, h.outbox, fake, null, {
      CPAAS_WEBHOOK_BASE: 'https://api.test',
      COUNTRY_CODE: 'TR',
    });
    new ScreeningService(h.db, tel, events).onModuleInit();
    await tel.setContacts(KISI, [{ role: 'ELDER', phone: '+905550000012' }]);
  });
  afterEach(async () => {
    await fake.screensSettled;
  });
  it.each((['HEART_ANOMALY', 'SPO2_LOW'] as const).flatMap((tur) => ['OK', 'CANCEL'].map((cevap) => ({ tur, cevap }))))(
    'S-A-070: $tur ön elemesinde saatten $cevap olayı kapatmaz',
    async ({ tur, cevap }) => {
      const id = (await events.raiseVital(tur, {
        protectedPersonId: KISI,
        sourceId: `vital:${tur}:${cevap}`,
        note: 'değer kuralı',
        priority: 3,
      }))!;
      expect(await events.get(id)).toMatchObject({ state: 'DEVICE_PROMPT', priority: 3 });
      await teslim('ON_BODY', { protectedPersonId: KISI, deviceId: 'saat', source: SAAT });
      await teslim(cevap, {
        protectedPersonId: KISI,
        deviceId: 'saat',
        source: SAAT,
        device: { onWrist: true },
        payload: { eventId: id },
      });
      const son = await events.get(id);
      expect(son).toMatchObject({ state: 'DEVICE_PROMPT', type: tur });
      expect(son.confirmedOutcome ?? null).toBeNull();
      expect(await denetim(h, id, 'event.late_answer')).toEqual([]);
    },
  );
});
