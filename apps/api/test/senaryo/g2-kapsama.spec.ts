import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { ChainService } from '../../src/modules/chain/chain.service';
import { loadProcedures } from '../../src/modules/chain/procedures';
import { EnrollmentService } from '../../src/modules/device/enrollment.service';
import { type DeviceFact, deviceOnline, type Facts } from '../../src/modules/event/coverage';
import type { EventService } from '../../src/modules/event/event.service';
import { ProtectionService } from '../../src/modules/event/protection.service';
import { DEFAULT_COVERAGE, loadRulePack, staticRules } from '../../src/modules/event/rules.loader';
import { createHarness, type Harness, sig } from '../support/harness';
import {
  acik,
  cihazEkle,
  denetim,
  dk,
  KISI,
  kisiEkle,
  kodlar,
  olaylar,
  SAAT,
  sayaclariKapat,
  T14,
  TELEFON,
  teslim,
  yeniSayac,
  Zaman,
} from './g2-destek';

/** g2 — kapsama, pil, şarj, hastanede modu, kronik boşluk (S-A-053 … S-A-064, S-A-089). */
const LTE = { connectivity: 'LTE', onWrist: true, batteryPct: 80 };
const HATIRLATMA = ['P-COVERAGE-NONE', 'W-WEAR-REMIND', 'V-COVERAGE-NONE'];

let h: Harness;
let events: EventService;
let protection: ProtectionService;
let z: Zaman;
const kur = async () => {
  await h.reset();
  await kisiEkle(h);
  events = h.events(yeniSayac());
  protection = new ProtectionService(h.db, h.outbox);
  z = new Zaman(events);
};
beforeAll(async () => {
  h = await createHarness();
});
beforeEach(kur);
afterAll(async () => {
  await sayaclariKapat();
  await h.close();
});

const seviye = async () =>
  (await h.rows<{ level: string }>('SELECT level FROM event.coverage_state WHERE protected_person_id = $1', [KISI]))[0]
    ?.level;
const bosluklar = async () => (await olaylar(events)).filter((e) => e.type === 'COVERAGE_GAP');
const hold = (until: Date | null) =>
  h.pg.query(`UPDATE profile.protected_person SET hold_mode = 'HOSPITAL', hold_until = $2 WHERE id = $1`, [
    KISI,
    until?.toISOString() ?? null,
  ]);
const uyku = (bas: string, son: string) =>
  h.pg.query('INSERT INTO event.threshold (protected_person_id, sleep_start, sleep_end) VALUES ($1, $2, $3)', [
    KISI,
    bas,
    son,
  ]);

describe('Pil ve şarj', () => {
  it.each([
    { pil: 4, bosluk: 1 },
    { pil: 5, bosluk: 1 },
    { pil: 6, bosluk: 0 },
  ])(
    'S-A-053: pil yüzde $pil ile susan saat, telefon koruyor → 120. dakikada $bosluk boşluk',
    async ({ pil, bosluk }) => {
      z.yasayan = [{ id: 'telefon', source: TELEFON }];
      await z.gonder('HEARTBEAT', T14, 'telefon', TELEFON);
      await z.gonder('BATTERY', T14, 'saat', SAAT, { value: pil, device: { ...LTE, batteryPct: pil } });
      await z.tara(dk(T14, 119));
      expect(await seviye()).toBe('PHONE_ONLY');
      expect(await bosluklar()).toHaveLength(0);
      await z.tara(dk(T14, 121));
      const b = await bosluklar();
      expect(b).toHaveLength(bosluk);
      if (bosluk) expect(b[0]).toMatchObject({ priority: 3, state: 'OPERATOR_QUEUE' });
      if (bosluk) expect(b[0]!.transitions[0]!.note).toBe('BATTERY_DEAD');
    },
  );

  it.each([
    { ad: 'ikinci sinyal 30 dk sonra', ilk: -60, ikinci: -30, beklenen: -60 },
    { ad: 'ikinci sinyal 1 sn sonra', ilk: -60, ikinci: -60 + 1 / 60, beklenen: -60 },
    { ad: 'geç gelen, daha eski ikinci sinyal', ilk: -30, ikinci: -60, beklenen: -30 },
  ])('S-A-054: yinelenen CHARGE_START, $ad → şarj başlangıcı ilk alınan andan kalır', async (c) => {
    const id = '0190c000-0000-7000-8000-00000000d001';
    await cihazEkle(h, id);
    const simdi = new Date();
    for (const m of [c.ilk, c.ikinci]) {
      await h.signals.accept([
        sig('CHARGE_START', { protectedPersonId: KISI, deviceId: id, occurredAt: dk(simdi, m).toISOString() }),
      ]);
      await h.worker().drain();
    }
    const [d] = await protection.coverage.devices(KISI, simdi);
    expect(d).toMatchObject({ charging: true, chargingSince: dk(simdi, c.beklenen).toISOString() });
    const [satir] = await h.rows<{ charging_since: Date }>('SELECT charging_since FROM device.device WHERE id = $1', [
      id,
    ]);
    expect(new Date(satir!.charging_since).toISOString()).toBe(dk(simdi, c.beklenen).toISOString());
  });
});

describe('Kapsama YOK merdiveni', () => {
  it.each([{ tolerans: 0 }, { tolerans: 30 }])(
    'S-A-056: 20 dk hatırlatma, 45 dk aile, 60+$tolerans dk boşluk; geri gelince aile bildirimi ve kapanış',
    async ({ tolerans }) => {
      await h.pg.query('UPDATE profile.protected_person SET coverage_tolerance_min = $2 WHERE id = $1', [
        KISI,
        tolerans,
      ]);
      await z.gonder('ON_BODY', T14, 'saat', SAAT, { device: LTE });
      const yok = dk(T14, 16); // sayım taramada başlar
      await z.tara(yok);
      await z.tara(dk(yok, 19));
      expect(await kodlar(h)).toEqual([]);
      await z.tara(dk(yok, 20));
      expect(await kodlar(h)).toEqual(HATIRLATMA);
      await z.tara(dk(yok, 44));
      expect(await kodlar(h)).toHaveLength(3);
      await z.tara(dk(yok, 45));
      expect((await kodlar(h)).slice(3)).toEqual(['F-COVERAGE-NONE']);
      await z.tara(dk(yok, 59 + tolerans));
      expect(await bosluklar()).toHaveLength(0);
      await z.tara(dk(yok, 60 + tolerans));
      const [b] = await bosluklar();
      expect(b).toMatchObject({ type: 'COVERAGE_GAP', priority: 3, state: 'OPERATOR_QUEUE' });
      await z.gonder('HEARTBEAT', dk(yok, 65 + tolerans), 'saat', SAAT, { device: LTE });
      expect(await seviye()).toBe('FULL');
      expect((await kodlar(h)).slice(4)).toEqual(['F-COVERAGE-BACK']);
      expect(await events.get(b!.id)).toMatchObject({ state: 'CLOSED', confirmedOutcome: 'OK' });
    },
  );

  it('S-A-056: gece araya girerse uyanık dakikalar toplanır; gece kimse aranmaz', async () => {
    const aksam = new Date('2026-11-09T18:30:00Z'); // 21:30, pencere 22:00–08:00
    await z.gonder('ON_BODY', aksam, 'saat', SAAT, { device: LTE });
    await z.tara(dk(aksam, 15)); // 21:45 YOK
    await z.tara(new Date('2026-11-10T05:30:00Z')); // 08:30
    expect(await kodlar(h)).toEqual([]);
    expect(await olaylar(events)).toEqual([]);
    await z.tara(new Date('2026-11-10T06:29:00Z')); // 09:29: en geç sayımla da 59 dk
    expect((await kodlar(h)).slice(0, 4)).toEqual([...HATIRLATMA, 'F-COVERAGE-NONE']);
    await z.tara(new Date('2026-11-10T06:31:00Z'));
    expect(await bosluklar()).toHaveLength(1);
  });

  it.each([
    { ad: 'varsayılan 22:00–08:00', pencere: null, sus: '2026-11-09T20:00:00Z' },
    { ad: '12 saat 20:00–08:00 (üst sınır)', pencere: ['20:00', '08:00'], sus: '2026-11-09T17:10:00Z' },
  ])('S-A-058: gece kapsama yok, uyku penceresi $ad → sayım 08:30’dan', async ({ pencere, sus }) => {
    if (pencere) await uyku(pencere[0]!, pencere[1]!);
    await z.gonder('ON_BODY', new Date(sus), 'saat', SAAT, { device: LTE });
    for (const saat of ['2026-11-10T00:00:00Z', '2026-11-10T05:00:00Z', '2026-11-10T05:31:00Z']) {
      await z.tara(new Date(saat)); // 03:00, 08:00, 08:31
      expect(await seviye()).toMatch(/NONE|NIGHT/);
      expect(await kodlar(h)).toEqual([]);
      expect(await olaylar(events)).toEqual([]);
    }
    await z.tara(new Date('2026-11-10T05:50:00Z')); // 08:50 = 20 uyanık dk
    expect(await kodlar(h)).toEqual(HATIRLATMA);
    await z.tara(new Date('2026-11-10T06:31:00Z')); // 09:31
    expect(await bosluklar()).toHaveLength(1);
  });

  it.each([
    { sinif: 'A', kategori: 'WATCH', dakika: 14.9, cevrimici: true },
    { sinif: 'A', kategori: 'WATCH', dakika: 15, cevrimici: false },
    { sinif: 'A', kategori: 'PENDANT', dakika: 14.9, cevrimici: true },
    { sinif: 'B', kategori: 'EARBUD', dakika: 15, cevrimici: true },
    { sinif: 'B', kategori: 'EARBUD', dakika: 29.9, cevrimici: true },
    { sinif: 'B', kategori: 'EARBUD', dakika: 30, cevrimici: false },
    { sinif: 'C', kategori: 'RING', dakika: 0, cevrimici: false },
    { sinif: 'C', kategori: 'RING', dakika: 14.9, cevrimici: false },
  ])('S-A-057: $sinif sınıfı $kategori, son görülme $dakika dk → çevrimiçi=$cevrimici', (c) => {
    const d = {
      category: c.kategori,
      tier: c.sinif,
      kind: 'SIMULATOR',
      seenAt: dk(T14, -c.dakika).toISOString(),
      onBody: true,
      batteryPct: 80,
      caps: { sos: true, fall: true, voice: true, location: true },
    } as unknown as DeviceFact;
    const olgu = { devices: { d }, bridgeSeenAt: null } as unknown as Facts;
    expect(deviceOnline(d, olgu, T14, DEFAULT_COVERAGE)).toBe(c.cevrimici);
  });

  it.each([
    { bag: 'BLE', seviyeSon: 'NONE', eski: 'UNPROTECTED' },
    { bag: 'LTE', seviyeSon: 'FULL', eski: 'PROTECTED_WATCH' },
  ])('S-A-059: telefon susunca $bag saat → $seviyeSon', async ({ bag, seviyeSon, eski }) => {
    await z.gonder('HEARTBEAT', T14, 'telefon', TELEFON);
    await z.gonder('HEARTBEAT', T14, 'saat', SAAT, { device: { ...LTE, connectivity: bag } });
    expect(await seviye()).toBe('FULL');
    // LTE saat kendi yolundan yaşar; BLE saatin yolu telefondur, telefon susunca ikisinden de sinyal gelmez.
    if (bag === 'LTE') z.yasayan = [{ id: 'saat', source: SAAT, device: LTE }];
    await z.tara(dk(T14, 16));
    expect(await seviye()).toBe(seviyeSon);
    expect((await protection.status(KISI, dk(T14, 16))).state).toBe(eski);
  });
});

describe('Yerinde kontrol, hastanede modu, kronik boşluk', () => {
  it.each([
    { pil: 20, tur: 'COVERAGE_GAP', oncelik: 3 },
    { pil: 21, tur: 'WELFARE_CHECK', oncelik: 2 },
  ])('S-A-060: takılı saat pili yüzde $pil iken sustu → 2 sa sonra $tur P$oncelik', async ({ pil, tur, oncelik }) => {
    await z.gonder('ON_BODY', T14, 'saat', SAAT, { device: { ...LTE, batteryPct: pil } });
    await z.tara(dk(T14, 16)); // YOK sayımı bu taramada başlar
    await z.tara(dk(T14, 77));
    expect((await acik(events)).map((e) => [e.type, e.priority])).toEqual([['COVERAGE_GAP', 3]]);
    await z.tara(dk(T14, 140));
    expect((await acik(events)).map((e) => [e.type, e.priority])).toEqual([[tur, oncelik]]);
  });

  it('S-A-060: operatör kişiye "iyi" ile ulaştıysa 2 ve 6 sa sonra yerinde kontrol açılmaz', async () => {
    await z.gonder('ON_BODY', T14, 'saat', SAAT, { device: LTE });
    await z.tara(dk(T14, 16)); // YOK sayımı bu taramada başlar
    await z.tara(dk(T14, 77));
    const [b] = await acik(events);
    await events.claim(b!.id, 'op-1');
    await events.closeByOperator(b!.id, 'op-1', 'OK', 'telefonla görüşüldü');
    await z.tara(dk(T14, 140));
    await z.tara(dk(T14, 420));
    expect((await olaylar(events)).filter((e) => e.type === 'WELFARE_CHECK')).toEqual([]);
  });

  it.each([
    { ad: 'gelecekte', bitis: 2 * 86_400_000, tutuluyor: true },
    { ad: 'geçmiş', bitis: null, tutuluyor: false },
  ])('S-A-061: hastanede modu, bitiş $ad → kapsama olayı bastırılır mı: $tutuluyor; SOS hep P1', async (c) => {
    // Bitiş, testin saatine ve gerçek saate göre aynı yönde kalır.
    await hold(c.bitis ? new Date(Math.max(Date.now(), T14.getTime()) + c.bitis) : dk(T14, -60));
    await z.gonder('ON_BODY', T14, 'saat', SAAT, { device: LTE });
    const anahtar = `g2-off:${Math.random()}`; // bastırma denetimi sinyal anahtarıyla yazılır
    await z.gonder('OFF_BODY', dk(T14, 1), 'saat', SAAT, {
      idempotencyKey: anahtar,
      device: { connectivity: 'LTE' },
    });
    const off = (await olaylar(events)).filter((e) => e.type === 'WATCH_OFF');
    expect(off).toHaveLength(c.tutuluyor ? 0 : 1);
    expect(await denetim(h, anahtar, 'event.suppressed')).toEqual(
      c.tutuluyor ? [{ type: 'WATCH_OFF', reason: 'ON_HOLD' }] : [],
    );
    await z.tara(dk(T14, 130));
    expect((await kodlar(h)).length > 0).toBe(!c.tutuluyor);
    await teslim('SOS', { protectedPersonId: KISI, deviceId: 'saat', source: SAAT });
    const a = await acik(events);
    expect(a).toHaveLength(1);
    expect(a[0]).toMatchObject({ type: 'SOS', priority: 1, state: 'OPERATOR_QUEUE' });
  });

  /** Bir gün: 10:00 takılı, sonra sessiz; `until` dakikasına kadar tarama (YOK 16. dk'da başlar, olay 76. dk). */
  const boslukGunu = async (gun: number) => {
    const on = new Date(Date.UTC(2026, 10, 9 + gun, 7)); // 10:00 İstanbul
    await teslim('ON_BODY', {
      protectedPersonId: KISI,
      deviceId: 'saat',
      source: SAAT,
      occurredAt: on.toISOString(),
      device: LTE,
    });
    for (const m of [16, 36, 61, 77]) await events.sweepProtection(dk(on, m));
  };
  it.each([
    { ad: '4 boşluk', gunler: [0, 1, 2, 3], kronik: false },
    { ad: '5 boşluk', gunler: [0, 1, 2, 3, 4], kronik: true },
    { ad: '5. boşluk 7. günün içinde', gunler: [0, 1, 2, 3, 6], kronik: true },
    { ad: '5. boşluk ilkinden 8 gün sonra', gunler: [0, 1, 2, 3, 8], kronik: false },
  ])('S-A-062: $ad → kronik=$kronik', async ({ gunler, kronik }) => {
    for (const g of gunler) await boslukGunu(g);
    const fu = (await olaylar(events)).filter((e) => e.type === 'FOLLOW_UP');
    expect(fu).toHaveLength(kronik ? 1 : 0);
    expect((await kodlar(h)).filter((k) => k === 'F-COVERAGE-CHRONIC')).toHaveLength(kronik ? 1 : 0);
    expect(await bosluklar()).toHaveLength(kronik ? gunler.length - 1 : gunler.length);
  });

  it.each([
    { durumu: 'OPERATOR_QUEUE', kapanir: true },
    { durumu: 'OPERATOR_ASSIGNED', kapanir: false },
    { durumu: 'CONTACT_CHAIN', kapanir: false },
  ])('S-A-063: kapsama dönünce $durumu boşluk olayı kapanır mı: $kapanir', async ({ durumu, kapanir }) => {
    await z.gonder('ON_BODY', T14, 'saat', SAAT, { device: LTE });
    await z.tara(dk(T14, 16)); // YOK sayımı bu taramada başlar
    await z.tara(dk(T14, 77));
    const [b] = await bosluklar();
    const chain = new ChainService(
      h.db,
      events,
      loadProcedures('TR'),
      undefined,
      undefined,
      staticRules(loadRulePack()),
    );
    if (durumu === 'OPERATOR_ASSIGNED') await events.claim(b!.id, 'op-1');
    if (durumu === 'CONTACT_CHAIN') {
      const v = await chain.claim(b!.id, 'op-1');
      await chain.stepResult(b!.id, v.chain!.current!, 'op-1', { result: 'NO_ANSWER' });
    }
    expect((await events.get(b!.id)).state).toBe(durumu);
    await z.gonder('HEARTBEAT', dk(T14, 80), 'saat', SAAT, { device: LTE });
    expect(await seviye()).toBe('FULL');
    const son = await events.get(b!.id);
    expect(son.state).toBe(kapanir ? 'CLOSED' : durumu);
    if (kapanir) expect(son.confirmedOutcome).toBe('OK');
    else expect(son.operatorId).toBe('op-1');
  });
});

describe('Kayıt sonrası sessizlik ve saat/telefon ayrımı', () => {
  const kayitli = async (kind: 'WEAROS_WATCH' | 'ANDROID_PHONE') => {
    const kayit = new EnrollmentService(
      h.db,
      h.redis as never,
      protection,
      staticRules(loadRulePack()),
      'g2-senaryo-test-sirri-en-az-32-karakter',
      h.outbox,
    );
    const davet = await kayit.createInvite(KISI, T14);
    await kayit.enroll(
      { inviteCode: davet.code, deviceId: '0190c000-0000-7000-8000-00000000d064', kind },
      '127.0.0.1',
      T14,
    );
  };
  // Kurul kararı 7.2/3: kapsama satırı kayıtla açılır; hiç sinyal göndermeyen cihaz YOK sayılır ve merdiven işler.
  it.each(
    (['WEAROS_WATCH', 'ANDROID_PHONE'] as const).flatMap((kind) =>
      [
        { ad: '40 dk', dakika: 40, aile: 0, bosluk: 0 },
        { ad: '1 sa', dakika: 61, aile: 1, bosluk: 1 },
        { ad: '24 sa', dakika: 1440, aile: 1, bosluk: 1 },
        { ad: '7 gün', dakika: 7 * 1440, aile: 1, bosluk: 1 },
      ].map((x) => ({ kind, ...x })),
    ),
  )('S-A-064: $kind kaydedildi, hiç sinyal yok, $ad → aile $aile, operatör $bosluk', async (c) => {
    await kayitli(c.kind);
    z.aralikDk = c.dakika > 1440 ? 60 : 10;
    await z.tara(T14);
    expect(await seviye()).toBe('NONE');
    await z.tara(dk(T14, c.dakika));
    expect((await kodlar(h)).filter((k) => k === 'F-COVERAGE-NONE')).toHaveLength(c.aile);
    const a = await acik(events);
    expect(a.filter((e) => ['COVERAGE_GAP', 'WELFARE_CHECK'].includes(e.type))).toHaveLength(c.bosluk);
    if (c.bosluk) expect(a[0]!.state).toBe('OPERATOR_QUEUE');
    expect((await protection.status(KISI, dk(T14, c.dakika))).state).toBe('UNPROTECTED');
  });

  it.each([
    { ad: 'takılı saat 15 dk sessiz, telefon canlı', yasayan: ['telefon'], sev: 'PHONE_ONLY', eski: 'PROTECTED_PHONE' },
    { ad: 'LTE saat dışarıda canlı, telefon evde sessiz', yasayan: ['saat'], sev: 'FULL', eski: 'PROTECTED_WATCH' },
    { ad: 'ikisi de canlı', yasayan: ['saat', 'telefon'], sev: 'FULL', eski: 'PROTECTED_WATCH' },
    { ad: 'ikisi de sessiz', yasayan: [], sev: 'NONE', eski: 'UNPROTECTED' },
  ])('S-A-089: $ad → $sev; "saat çıkarıldı" açılmaz', async ({ yasayan, sev, eski }) => {
    await z.gonder('HEARTBEAT', T14, 'telefon', TELEFON);
    await z.gonder('ON_BODY', T14, 'saat', SAAT, { device: LTE });
    if (yasayan.includes('telefon')) z.yasayan.push({ id: 'telefon', source: TELEFON });
    if (yasayan.includes('saat')) z.yasayan.push({ id: 'saat', source: SAAT, device: LTE });
    await z.tara(dk(T14, 16));
    expect(await seviye()).toBe(sev);
    expect((await protection.status(KISI, dk(T14, 16))).state).toBe(eski);
    expect((await olaylar(events)).filter((e) => e.type === 'WATCH_OFF')).toEqual([]);
  });

  it('S-A-089: saat evde şarjda, telefon dışarıda canlı → yalnız telefon', async () => {
    z.yasayan = [{ id: 'telefon', source: TELEFON }];
    await z.gonder('ON_BODY', T14, 'saat', SAAT, { device: LTE });
    await z.gonder('CHARGE_START', dk(T14, 5), 'saat', SAAT, { device: { ...LTE, onWrist: false } });
    await z.tara(dk(T14, 10));
    expect(await seviye()).toBe('PHONE_ONLY');
    expect(await olaylar(events)).toEqual([]);
  });
});
