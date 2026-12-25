import { describe, expect, it } from 'vitest';

import { ScreeningService } from '../../src/modules/screening/screening.service';
import { FakeProvider } from '../../src/modules/telephony/fake-cpaas';
import { TelephonyService } from '../../src/modules/telephony/telephony.service';
import { type Cihaz, DK, dunya, gecisler, GUN, ist, KISI, OP, SAAT, SN } from './g1-destek';

/** G1 saat çıkarıldı akışı (S-A-037 … S-A-045). */
const d = dunya();
const git = (an: Date) => d.gec(an.getTime() - Date.now());
const takili = (c: Cihaz) => d.gonder(c, 'HEARTBEAT', { device: { onWrist: true } });
const seviye = async () =>
  (
    await d.h.rows<{ level: string }>('SELECT level FROM event.coverage_state WHERE protected_person_id = $1', [KISI])
  )[0]?.level;
const saatOlaylari = async () => (await d.olaylar()).filter((e) => e.type === 'WATCH_OFF');
const bekleyen = () => d.timers.pendingIds().filter((x) => x.includes('watch-off'));

describe('gündüz ve gece çıkarma', () => {
  it.each([
    [true, 'PROTECTED_PHONE'],
    [false, 'UNPROTECTED'],
  ])('S-A-037: telefon var=%s → WATCH_OFF P3 bekler, durum %s', async (telefon, durum) => {
    if (telefon) await d.gonder('telefon', 'HEARTBEAT');
    await takili('saat');
    await d.gonder('saat', 'OFF_BODY');
    const ev = await d.olay();
    expect(ev).toMatchObject({ type: 'WATCH_OFF', priority: 3, state: 'DEVICE_PROMPT' });
    expect(gecisler(ev)).toEqual(['CREATED', 'DEVICE_PROMPT']);
    expect(await d.protection.status(KISI)).toMatchObject({ state: durum, watch: { onWrist: false } });
  });

  it.each([
    ['Europe/Istanbul', '2026-11-10T20:00:00Z', 'NIGHT', 0],
    ['America/New_York', '2026-11-11T04:00:00Z', 'NIGHT', 0],
    ['America/New_York', '2026-11-10T20:00:00Z', 'UNPROTECTED', 1], // İstanbul'da gece, kişide gündüz
    ['Europe/Istanbul', '2026-11-11T09:00:00Z', 'UNPROTECTED', 1],
  ])('S-A-038: %s, %s → %s, %i olay', async (tz, an, durum, n) => {
    await d.h.pg.query('UPDATE profile.protected_person SET timezone = $2 WHERE id = $1', [KISI, tz]);
    await git(new Date(an));
    await takili('saat');
    await d.gonder('saat', 'OFF_BODY');
    expect((await d.protection.status(KISI)).state).toBe(durum);
    expect(await d.olaylar()).toHaveLength(n);
  });

  it.each([
    [null, '21:59', 1],
    [null, '22:00', 0],
    [null, '07:59', 0],
    [null, '08:00', 1],
    [['00:00', '00:00'], '22:00', 1],
    [['00:00', '00:00'], '00:00', 1],
    [['13:00', '15:00'], '12:59', 1],
    [['13:00', '15:00'], '13:00', 0],
    [['13:00', '15:00'], '14:59', 0],
    [['13:00', '15:00'], '15:00', 1],
    [['20:00', '08:00'], '19:59', 1],
    [['20:00', '08:00'], '20:00', 0],
    [['20:00', '08:00'], '07:59', 0],
    [['20:00', '08:00'], '08:00', 1],
  ] as [[string, string] | null, string, number][])(
    'S-A-039: pencere %j, çıkarma %s → %i olay',
    async (gece, saat, n) => {
      if (gece) await d.ayar({ gece });
      // Ertesi gün: başlangıç 14:00 olduğundan her dakika ileride kalır.
      await git(new Date(ist(saat, '2026-11-11').getTime() + 5 * SN));
      await d.gonder('saat', 'OFF_BODY');
      expect(await saatOlaylari()).toHaveLength(n);
    },
  );
});

describe('saat takılınca', () => {
  it.each([
    ['ON_BODY', 'DEVICE_PROMPT'],
    ['CHARGE_START', 'DEVICE_PROMPT'],
    ['ON_BODY', 'OPERATOR_QUEUE'],
    ['CHARGE_START', 'OPERATOR_QUEUE'],
  ])('S-A-040: %s, olay %s → OK kapanır, zamanlayıcı kalmaz', async (tur, durum) => {
    await d.gonder('saat', 'OFF_BODY');
    if (durum === 'OPERATOR_QUEUE') await d.gec(4 * SAAT);
    expect((await d.olay()).state).toBe(durum);
    await d.gonder('telefon', 'HEARTBEAT'); // telefon koruyor: ayrı bir "kapsama yok" olayı doğmaz
    await d.gonder('saat', tur);
    expect(await d.olay()).toMatchObject({ state: 'CLOSED', confirmedOutcome: 'OK' });
    expect(bekleyen()).toEqual([]);
    expect(await d.events.queue()).toEqual([]);
  });

  it('S-A-040: operatör üstlendiyse kendiliğinden kapanmaz', async () => {
    await d.gonder('saat', 'OFF_BODY');
    await d.gec(4 * SAAT);
    await d.chain.claim((await d.olay()).id, OP);
    await d.gonder('saat', 'ON_BODY');
    expect((await d.olay()).state).toBe('OPERATOR_ASSIGNED');
  });

  it.each([
    [5, 100],
    [5, SN],
    [50, 100],
    [50, SN],
  ])(
    'S-A-041: %i tak-çıkar, %i ms arayla → açık olay, zamanlayıcı ve bildirim birikmez',
    async (kez, ara) => {
      for (let i = 0; i < kez; i++) {
        await d.gonder('saat', 'OFF_BODY');
        await d.gec(ara);
        await d.gonder('saat', 'ON_BODY');
        await d.gec(ara);
      }
      const hepsi = await d.olaylar();
      expect(hepsi.length).toBeLessThanOrEqual(kez);
      expect(hepsi.every((e) => e.state === 'CLOSED' && e.confirmedOutcome === 'OK')).toBe(true);
      expect(await d.events.queue()).toEqual([]);
      expect(d.timers.pendingIds()).toEqual([]);
      await d.gec(5 * SAAT);
      expect((await d.bildirimler()).filter((b) => b.startsWith('P-WATCH-OFF'))).toEqual([]);
      // Gerçek çıkarma hâlâ izlenir.
      await d.gonder('saat', 'OFF_BODY');
      expect((await saatOlaylari()).filter((e) => e.state === 'DEVICE_PROMPT')).toHaveLength(1);
    },
    90_000,
  ); // 100 sinyal; yük altındaki makinede 20 sn yetmiyor
});

/** Sahte CPaaS; numaranın son hanesi cevabı belirler (0 cevap yok, 7 yardım, diğerleri "evet iyiyim"). */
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

describe('saat takılmadı', () => {
  it('S-A-042: ön eleme yok → 120 dk hatırlatma (bir kez), 240 dk operatör; bir dk önce değil', async () => {
    await d.gonder('saat', 'OFF_BODY');
    await d.gec(119 * DK);
    expect(await d.bildirimler()).not.toContain('P-WATCH-OFF-2H/ELDER');
    await d.gec(DK);
    expect((await d.bildirimler()).filter((b) => b === 'P-WATCH-OFF-2H/ELDER')).toHaveLength(1);
    expect((await d.olay()).state).toBe('DEVICE_PROMPT');
    await d.gec(119 * DK);
    expect((await d.olay()).state).toBe('DEVICE_PROMPT');
    await d.gec(DK);
    expect(await d.olay()).toMatchObject({ state: 'OPERATOR_QUEUE', priority: 3 });
    expect((await d.bildirimler()).filter((b) => b === 'P-WATCH-OFF-2H/ELDER')).toHaveLength(1);
  });

  it('S-A-042: ön eleme var, cevap yok → 240 dk arama, sonra operatör', async () => {
    const fake = await onEleme('0');
    await d.gonder('saat', 'OFF_BODY');
    await d.gec(239 * DK);
    expect(fake.screens).toEqual([]);
    await d.gec(DK);
    expect(fake.screens).toHaveLength(1);
    await d.gec(3 * DK);
    await fake.screensSettled;
    expect((await d.olay()).state).toBe('OPERATOR_QUEUE');
  });

  it.each([
    ['evet', '2', 'DEVICE_PROMPT'],
    ['hayır / yardım', '7', 'OPERATOR_QUEUE'],
    ['cevapsız', '0', 'OPERATOR_QUEUE'],
  ])('S-A-045: ön eleme cevabı "%s" → olay kapanmaz, %s', async (_ad, son, durum) => {
    const fake = await onEleme(son);
    await d.gonder('saat', 'OFF_BODY');
    await d.gec(240 * DK);
    await d.gec(3 * DK);
    await fake.screensSettled;
    const once = (await d.bildirimler()).filter((b) => b === 'P-WATCH-OFF-2H/ELDER').length;
    expect((await d.olay()).state).toBe(durum);
    if (durum !== 'DEVICE_PROMPT') return;
    expect(once).toBe(2); // 120. dk + "evet" sonrası
    await d.gec(2 * SAAT);
    expect((await d.olay()).state).toBe('OPERATOR_QUEUE');
    expect(fake.screens).toHaveLength(1);
  });
});

describe('gece ve sabah', () => {
  const tara = () => d.events.sweepProtection(new Date());

  it('S-A-043: 22:00 bekleyen olay kapanır; 08:00 bir kez yeniden açılır', async () => {
    await git(ist('21:00'));
    await takili('saat');
    await d.gonder('saat', 'OFF_BODY');
    const { id } = await d.olay();
    await git(ist('22:00'));
    await tara();
    const kapanan = await d.events.get(id);
    expect(kapanan).toMatchObject({ state: 'CLOSED', confirmedOutcome: 'SUPPRESSED' });
    expect(kapanan.transitions.some((t) => t.note === 'gece penceresi')).toBe(true);
    expect(bekleyen()).toEqual([]);
    await git(ist('07:59', '2026-11-11'));
    await tara();
    expect(await saatOlaylari()).toHaveLength(1);
    await git(ist('08:00', '2026-11-11'));
    for (let i = 0; i < 3; i++) {
      await tara();
      await d.gec(DK);
    }
    const sabah = (await saatOlaylari()).filter((e) => e.id !== id);
    expect(sabah).toHaveLength(1);
    expect(sabah[0]).toMatchObject({
      state: 'DEVICE_PROMPT',
      sourceSignalIds: [`watch-off-morning:${KISI}:2026-11-11`],
    });
  });

  it('S-A-043: gece takılıp sabah pencereden önce çıkarıldı → sabah tek olay', async () => {
    await git(ist('23:00'));
    await takili('saat');
    await git(ist('07:30', '2026-11-11'));
    await d.gonder('saat', 'OFF_BODY');
    expect(await saatOlaylari()).toEqual([]);
    await git(ist('08:00', '2026-11-11'));
    await tara();
    await tara();
    expect(await saatOlaylari()).toHaveLength(1);
  });

  it('S-A-043: sabah saat takılıysa olay açılmaz', async () => {
    await git(ist('23:00'));
    await d.gonder('saat', 'OFF_BODY');
    await git(ist('07:50', '2026-11-11'));
    await d.gonder('saat', 'ON_BODY');
    await git(ist('08:00', '2026-11-11'));
    await tara();
    expect(await saatOlaylari()).toEqual([]);
  });

  it('S-A-043: "hastanede / seyahatte" modu açıkken sabah kimse rahatsız edilmez', async () => {
    await git(ist('21:00'));
    await d.h.pg.query("UPDATE profile.protected_person SET hold_mode = 'TRAVEL', hold_until = $2 WHERE id = $1", [
      KISI,
      new Date(Date.now() + 3 * GUN),
    ]);
    await takili('saat');
    await d.gonder('saat', 'OFF_BODY');
    await git(ist('22:00'));
    await tara();
    await git(ist('08:00', '2026-11-11'));
    await tara();
    await d.gec(5 * SAAT);
    expect(await d.events.queue()).toEqual([]);
    expect(await d.bildirimler()).not.toContain('P-WATCH-OFF-2H/ELDER');
  });
});

it.each([
  ['kolye', 0, 'FULL'],
  ['saat2', 0, 'FULL'],
  ['yuzuk', 1, null], // C sınıfı: alarm cihazı sayılmaz
] as [Cihaz, number, string | null][])('S-A-044: saat çıkarıldı, %s takılı → %i olay', async (ikinci, n, beklenen) => {
  await d.gonder('telefon', 'HEARTBEAT');
  await takili('saat');
  await takili(ikinci);
  await d.gonder('saat', 'OFF_BODY');
  expect(await saatOlaylari()).toHaveLength(n);
  if (beklenen) expect(await seviye()).toBe(beklenen);
  else expect(await seviye()).not.toBe('FULL');
});
