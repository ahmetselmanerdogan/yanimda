import { randomBytes } from 'node:crypto';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { FieldCipher } from '../../src/common/field-cipher';
import { signal } from '../../src/db/schema';
import { LadderService } from '../../src/modules/chain/ladder.service';
import { defaultRegistry, DeviceService } from '../../src/modules/device/device.service';
import { RecordingPush } from '../../src/modules/device/push.port';
import { isInWindow } from '../../src/modules/event/night';
import { ruleFor, type RulePack, staticRules } from '../../src/modules/event/rules.loader';
import { LearningService } from '../../src/modules/learning/learning.service';
import type { Actor } from '../../src/modules/profile/contacts';
import { ProfileService } from '../../src/modules/profile/profile.service';
import { ScreeningService } from '../../src/modules/screening/screening.service';
import { FakeProvider } from '../../src/modules/telephony/fake-cpaas';
import { TelephonyService } from '../../src/modules/telephony/telephony.service';
import { createHarness, type Harness, sig } from '../support/harness';
import { ist, type Persona, synth } from '../support/synthetic';
import { ac, kur, type Kurulum, kuyrukta, PACK, sonuc, ver, yayin } from './g3-kurulum';

/** Örnekleme zarı: testte belirlenir (ürün node:crypto randomInt kullanır). */
const zar = vi.hoisted(() => ({ deger: null as number | null }));
vi.mock('node:crypto', async (asil) => {
  const m = await asil<typeof import('node:crypto')>();
  return { ...m, randomInt: (...a: [number]) => (zar.deger === null ? m.randomInt(...a) : zar.deger) };
});

const KEYS = `k1:${randomBytes(32).toString('base64')}`;
const SAHIP: Actor = { kind: 'FAMILY', id: 'fam-sahip' };
const DK = 60_000;
const GUN = 86_400_000;

let h: Harness;
let k: Kurulum;
let profil: ProfileService;
let ogrenme: LearningService;
beforeAll(async () => {
  h = await createHarness();
});
beforeEach(async () => {
  await h.reset();
  zar.deger = null;
  k = kur(h);
  profil = new ProfileService(h.db, new FieldCipher(KEYS), undefined, null);
  ogrenme = new LearningService(h.db, h.outbox, profil);
});
afterAll(async () => {
  await h.close();
});
const olaylar = async () => (await k.events.all()).map((e) => e.type);

describe('test olayı', () => {
  const kapat = async (id: string) => {
    await k.chain.claim(id, 'op-1');
    await k.chain.close(id, 'op-1', { outcome: 'TEST' });
  };

  it.each([
    [0, 'F-ERR-TEST-RECENT'],
    [9, 'F-ERR-TEST-RECENT'],
    [11, null],
  ])('S-A-106: aileden ikinci test araması %i dk sonra → %s', async (dk, hata) => {
    const t0 = new Date();
    const { eventId } = await k.events.requestTest('pp-1', 'ilk', t0);
    await kapat(eventId);
    const r = await sonuc(k.events.requestTest('pp-1', 'ikinci', new Date(t0.getTime() + dk * DK)));
    expect(r).toBe(hata ? `429 ${hata}` : 'ok');
    expect(await olaylar()).toHaveLength(hata ? 1 : 2);
  });

  it('S-A-106: test sürerken ikinci istek 409; aynı istek anahtarı aynı olayı döner', async () => {
    const { eventId } = await k.events.requestTest('pp-1', 'ilk');
    expect(await k.events.requestTest('pp-1', 'ilk')).toEqual({ eventId });
    expect(await sonuc(k.events.requestTest('pp-1', 'iki'))).toBe('409 F-ERR-TEST-OPEN-EVENT');
  });

  it.each([0, 9, 11])(
    'S-A-106: cihazdaki test düğmesi %i dk arayla: bekleme süresi yok, ikisi de olay açar',
    async (dk) => {
      const a = await kuyrukta(k, 'TEST', 'pp-1');
      await kapat(a);
      await h.rows(`UPDATE event.event SET created_at = created_at - make_interval(mins => $1)`, [dk]);
      const b = await kuyrukta(k, 'TEST', 'pp-1');
      expect(b).not.toBe(a);
      expect(await k.events.get(b)).toMatchObject({ type: 'TEST', isTest: true, priority: 4, state: 'OPERATOR_QUEUE' });
    },
  );

  it('S-A-106: operatörün TEST komutuna cihazın cevabı olay açmaz; kişinin kendi testi açar', async () => {
    await ver(sig('TEST', { payload: { trigger: 'OPERATOR' } }));
    expect(await olaylar()).toEqual([]);
    await ver(sig('TEST', { payload: { trigger: 'BUTTON' } }));
    expect(await olaylar()).toEqual(['TEST']);
  });

  it.each(['TEST', 'OK', 'FALSE_ALARM', 'EMERGENCY'])(
    'S-A-107: test olayı %s ile kapanır → yanlış alarm kaydı, takip araması ve 112 süreci yok',
    async (cikti) => {
      const id = await kuyrukta(k, 'TEST', 'pp-1');
      await k.chain.claim(id, 'op-1');
      await k.chain.close(id, 'op-1', { outcome: cikti, note: 'test' });
      expect(await k.events.get(id)).toMatchObject({ state: 'CLOSED', confirmedOutcome: cikti, isTest: true });
      expect(await yayin(h, 'event.false_alarm')).toEqual([]);
      expect(k.timers.pendingIds().filter((x) => x.endsWith('.follow-up'))).toEqual([]);
      expect(await h.rows('SELECT 1 FROM event.dispatch')).toEqual([]);
      // Zamanlayıcı yine de tetiklenirse (eski iş) gerçek takip olayı doğmaz.
      await k.timers.fire(id, 'follow-up');
      expect(await olaylar()).toEqual(['TEST']);
    },
  );

  it('S-A-107: karşı örnek: gerçek SOS yanlış alarm sayılır, acil kapanışı takip kurar', async () => {
    const a = await kuyrukta(k, 'SOS', 'pp-1');
    await k.chain.claim(a, 'op-1');
    await k.chain.close(a, 'op-1', { outcome: 'FALSE_ALARM', note: 'yakını doğruladı' });
    expect(await yayin(h, 'event.false_alarm')).toHaveLength(1);
    const b = await kuyrukta(k, 'SOS', 'pp-2');
    await k.chain.claim(b, 'op-1');
    await k.chain.close(b, 'op-1', { outcome: 'EMERGENCY' });
    expect(k.timers.pendingIds()).toContain(`${b}.follow-up`);
  });
});

describe('gece penceresi ve saat dilimi', () => {
  const kisi = async (o: Record<string, unknown> = {}) =>
    (await profil.create(SAHIP, { displayName: 'Ayşe', ...o })).id;

  it.each([
    ['0 dk (aynı saat)', { start: '22:00', end: '22:00' }, 'F-ERR-SLEEP-WINDOW-TIMES'],
    ['12 sa', { start: '21:00', end: '09:00' }, null],
    ['12 sa 1 dk', { start: '21:00', end: '09:01' }, 'F-ERR-SLEEP-WINDOW-MAX'],
    ['23 sa 59 dk', { start: '08:00', end: '07:59' }, 'F-ERR-SLEEP-WINDOW-MAX'],
    ['"24:00"', { start: '24:00', end: '08:00' }, 'F-ERR-SLEEP-WINDOW-TIMES'],
    ['"7:00" (tek hane)', { start: '22:00', end: '7:00' }, 'F-ERR-SLEEP-WINDOW-TIMES'],
    ['bitiş yok', { start: '22:00' }, 'F-ERR-SLEEP-WINDOW-REQUIRED'],
  ])('S-A-108: uyku penceresi %s → %s', async (_ad, sleepWindow, hata) => {
    const id = await kisi();
    expect(await sonuc(ogrenme.setThresholds(SAHIP, id, { sleepWindow }))).toBe(hata ? `400 ${hata}` : 'ok');
    const w = (await ogrenme.summary(SAHIP, id)).sleepWindow;
    expect(w).toMatchObject(
      hata ? { start: '22:00', end: '08:00', source: 'DEFAULT' } : { ...sleepWindow, source: 'FAMILY' },
    );
  });

  it.each([
    ['OWNER', 'ok'],
    ['MEMBER', '403'],
    ['üye değil', '40'],
  ])('S-A-108: %s eşik değiştirir → %s', async (rol, beklenen) => {
    const id = await kisi();
    const kim: Actor = rol === 'OWNER' ? SAHIP : { kind: 'FAMILY', id: `fam-${rol}` };
    if (rol === 'MEMBER')
      await h.rows(
        `INSERT INTO profile.family_member (id, protected_person_id, subject, role)
         VALUES ('0190b000-0000-7000-8000-00000000f301', $1, $2, 'MEMBER')`,
        [id, kim.id],
      );
    const r = await sonuc(ogrenme.setThresholds(kim, id, { sleepWindow: { start: '21:00', end: '07:00' } }));
    expect(r.startsWith(beklenen)).toBe(true);
    expect((await ogrenme.summary(SAHIP, id)).sleepWindow.source).toBe(rol === 'OWNER' ? 'FAMILY' : 'DEFAULT');
  });

  /** Son geçen 03:00 (İstanbul). */
  const gece = () => {
    const d = new Date();
    d.setUTCHours(0, 0, 0, 0);
    return (d > new Date() ? new Date(d.getTime() - GUN) : d).toISOString();
  };
  const oglen = () => {
    const d = new Date();
    d.setUTCHours(9, 0, 0, 0);
    return (d > new Date() ? new Date(d.getTime() - GUN) : d).toISOString();
  };

  it.each([
    ['FALL', 'FALL', 1],
    ['SOS', 'SOS', 1],
    ['INACTIVITY', 'INACTIVITY', 2],
    ['CALLBACK_REQUEST', 'CALLBACK', 4],
  ])('S-A-109: gece 03:00 %s → olay açılır', async (tur, tip, oncelik) => {
    const id = await ac(h, tur, 'pp-1', { occurredAt: gece() });
    expect(await k.events.get(id)).toMatchObject({ type: tip, priority: oncelik });
    if (tur === 'SOS') expect((await k.events.get(id)).state).toBe('OPERATOR_QUEUE');
  });

  it('S-A-109: karşı örnek: aynı saatte "saat çıkarıldı" olay açmaz, gündüz açar', async () => {
    await ver(sig('OFF_BODY', { occurredAt: gece(), protectedPersonId: 'pp-g' }));
    expect(await olaylar()).toEqual([]);
    await ver(sig('OFF_BODY', { occurredAt: oglen(), protectedPersonId: 'pp-o' }));
    expect(await olaylar()).toEqual(['WATCH_OFF']);
  });

  const NY = 'America/New_York';
  it.each([
    ['23:00 kış', '2026-12-02T04:00:00Z', true],
    ['14:00 kış', '2026-12-01T19:00:00Z', false],
    ['yaz saati başlangıcı 07:59', '2026-03-08T11:59:00Z', true],
    ['yaz saati başlangıcı 08:00', '2026-03-08T12:00:00Z', false],
    ['bir gün önce 07:59 (kış)', '2026-03-07T12:59:00Z', true],
    ['yaz saati bitişi 07:59', '2026-11-01T12:59:00Z', true],
    ['yaz saati bitişi 08:00', '2026-11-01T13:00:00Z', false],
    ['bitiş günü 01:30 (ilk tur)', '2026-11-01T05:30:00Z', true],
    ['bitiş günü 01:30 (ikinci tur)', '2026-11-01T06:30:00Z', true],
  ])('S-A-110: New York %s → gece=%s', (_ad, an, beklenen) => {
    expect(isInWindow(new Date(an), NY)).toBe(beklenen);
  });

  it.each([
    [NY, 0],
    ['Europe/Istanbul', 1],
  ])('S-A-110: 04:30Z "saat çıkarıldı": %s kişisi için %i olay (gece kişinin saatine göre)', async (timezone, adet) => {
    // 04:30Z: New York'ta gece yarısı civarı. İstanbul'da 07:30: gece penceresini 07:00'de bitiren kişi için gündüz.
    const id = await kisi({ timezone });
    await ogrenme.setThresholds(SAHIP, id, { sleepWindow: { start: '22:00', end: '07:00' } });
    const an = new Date();
    an.setUTCHours(4, 30, 0, 0);
    if (an > new Date()) an.setTime(an.getTime() - GUN);
    await ver(sig('OFF_BODY', { protectedPersonId: id, occurredAt: an.toISOString() }));
    expect(await olaylar()).toHaveLength(adet);
  });

  it.each(['Mars/Olympus', 'Europe/', '', 'UTC+99'])(
    'S-A-110: geçersiz saat dilimi "%s" → 400, kişi açılmaz',
    async (tz) => {
      const r = await sonuc(profil.create(SAHIP, { displayName: 'Ayşe', timezone: tz }));
      expect(r).toMatch(/^400 A-ERR-FIELD/);
      expect(await h.rows('SELECT 1 FROM profile.protected_person')).toEqual([]);
    },
  );

  it('S-A-110: kayıtta bozuk saat dilimi olsa da SOS ve düşme olay açar', async () => {
    const id = await kisi();
    await h.rows(`UPDATE profile.protected_person SET timezone = 'Bozuk/Dilim' WHERE id = $1`, [id]);
    const dusme = await ac(h, 'FALL', id);
    expect(await k.events.get(dusme)).toMatchObject({ type: 'FALL', priority: 1, state: 'DEVICE_PROMPT' });
    expect(await ac(h, 'SOS', id)).toBe(dusme); // SOS açık düşmeyi beklemeden kuyruğa çıkarır
    expect(await k.events.get(dusme)).toMatchObject({ priority: 1, state: 'OPERATOR_QUEUE' });
  });
});

describe('öğrenme modu', () => {
  const T0 = ist(0, 10);
  it.each([30, 14, 45])(
    'S-A-111: kural paketi learning.days=%i → yeni kişinin öğrenme modu o kadar gün',
    async (days) => {
      const paket: RulePack = { ...PACK, learning: { ...PACK.learning!, days } };
      const p = new ProfileService(h.db, new FieldCipher(KEYS), undefined, null, undefined, staticRules(paket));
      const { id } = await p.create(SAHIP, { displayName: 'Ayşe' }, T0);
      const bitis = new Date(T0.getTime() + days * GUN);
      expect((await ogrenme.summary(SAHIP, id, new Date(bitis.getTime() - 1))).learningMode).toEqual({
        active: true,
        until: bitis.toISOString(),
      });
      expect((await ogrenme.summary(SAHIP, id, new Date(bitis.getTime() + 1))).learningMode.active).toBe(false);
    },
  );

  it('S-A-111: paket sonradan değişirse var olan kişinin süresi değişmez', async () => {
    const { id } = await profil.create(SAHIP, { displayName: 'Ayşe' }, T0);
    const once = (await ogrenme.summary(SAHIP, id, T0)).learningMode;
    const yeni = new LearningService(
      h.db,
      h.outbox,
      profil,
      staticRules({ ...PACK, learning: { ...PACK.learning!, days: 7 } }),
    );
    expect((await yeni.summary(SAHIP, id, T0)).learningMode).toEqual(once);
    expect(once.until).toBe(new Date(T0.getTime() + 30 * GUN).toISOString());
  });

  const duzenli: Persona = {
    wake: [6, 50],
    bed: [22, 30],
    rests: [
      [10, 25],
      [14, 40],
      [19, 30],
    ],
    stepEveryMin: 5,
  };
  const SON = ist(30, 0);
  /** Son `gun` günün verisi olan kişi. */
  async function verili(gun: number) {
    const { id } = await profil.create(SAHIP, { displayName: 'Ayşe' }, T0);
    const satir = synth(duzenli, 30)
      .filter((s) => s.at >= ist(30 - gun, 0) && s.at < SON)
      .map((s, i) => ({
        time: s.at,
        deviceId: 'watch-1',
        protectedPersonId: id,
        kind: s.kind,
        value: s.value,
        payload: {},
        idempotencyKey: `g3:${id}:${i}`,
      }));
    for (let i = 0; i < satir.length; i += 1000) await h.db.insert(signal).values(satir.slice(i, i + 1000));
    return id;
  }

  it.each([
    [6, 'DEFAULT'],
    [7, 'LEARNED'],
    [14, 'LEARNED'],
    [15, 'LEARNED'],
  ])('S-A-112: %i günlük veri → eşik kaynağı %s', async (gun, kaynak) => {
    const id = await verili(gun);
    const r = await ogrenme.learn(id, SON);
    expect(r.days).toBe(Math.min(gun, 14));
    const s = await ogrenme.summary(SAHIP, id, SON);
    expect([s.sleepWindow.source, s.inactivity.source]).toEqual([kaynak, kaynak]);
    if (kaynak === 'DEFAULT') expect(s.sleepWindow).toMatchObject({ start: '22:00', end: '08:00' });
  });

  it('S-A-112: aile ayarı öğrenmeyle ezilmez; null verilince varsayılana döner ve öğrenme yeniden yazar', async () => {
    const id = await verili(14);
    await ogrenme.setThresholds(SAHIP, id, { sleepWindow: { start: '23:00', end: '06:00' }, inactivityMin: 80 }, SON);
    await ogrenme.learn(id, SON);
    let s = await ogrenme.summary(SAHIP, id, SON);
    expect(s.sleepWindow).toMatchObject({ start: '23:00', end: '06:00', source: 'FAMILY' });
    expect(s.inactivity).toMatchObject({ minutes: 80, source: 'FAMILY' });

    await ogrenme.setThresholds(SAHIP, id, { inactivityMin: null }, SON); // yalnız bir alan bırakılır
    s = await ogrenme.summary(SAHIP, id, SON);
    expect([s.sleepWindow.source, s.inactivity.source]).toEqual(['FAMILY', 'DEFAULT']);
    await ogrenme.learn(id, SON);
    s = await ogrenme.summary(SAHIP, id, SON);
    expect([s.sleepWindow.source, s.inactivity.source]).toEqual(['FAMILY', 'LEARNED']);
    await ogrenme.setThresholds(SAHIP, id, { sleepWindow: null }, SON);
    expect((await ogrenme.summary(SAHIP, id, SON)).sleepWindow).toMatchObject({ start: '22:00', source: 'DEFAULT' });
  });
});

describe('sesli ön eleme örneklemesi', () => {
  let sahte: FakeProvider;
  let eleme: ScreeningService;
  function kurEleme(oran: number) {
    const paket = structuredClone(PACK);
    ruleFor(paket, 'INACTIVITY')!.autoVoiceScreening!.operatorSampleRate = oran;
    k = kur(h, paket);
    sahte = new FakeProvider({
      stepMs: 1,
      transport: async (url, params) => {
        const u = new URL(url);
        await eleme.webhook(u.pathname.split('/').at(-1) as 'gather' | 'status', u.searchParams.get('s')!, params);
      },
    });
    const tel = new TelephonyService(h.db, h.outbox, sahte, null, {
      CPAAS_WEBHOOK_BASE: 'https://api.test',
      COUNTRY_CODE: 'TR',
    });
    eleme = new ScreeningService(h.db, tel, k.events);
    eleme.onModuleInit();
    return tel;
  }
  afterEach(async () => {
    await sahte?.screensSettled;
  });

  it.each([
    [0, 0, true, false],
    [0.2, 199_999, true, true],
    [0.2, 200_000, true, false],
    [1, 999_999, true, true],
    [1, 0, false, false],
  ])('S-A-113: oran %d, zar %i, öğrenme modu %s → operatöre geri arama %s', async (oran, z, ogreniyor, beklenen) => {
    const tel = kurEleme(oran);
    const acilis = new Date(Date.now() - (ogreniyor ? 0 : 31 * GUN));
    const { id } = await profil.create(SAHIP, { displayName: 'Ayşe' }, acilis);
    await tel.setContacts(id, [{ role: 'ELDER', phone: '+905550000012' }]); // sahte arama: "iyiyim"
    await ac(h, 'INACTIVITY', id);
    const ev = (await k.events.all())[0]!.id;
    zar.deger = z;
    await k.timers.fire(ev, 'silent-ask-expire');
    if (ogreniyor) await k.timers.fire(ev, 'learning-ask-expire');
    await sahte.screensSettled;
    zar.deger = null;
    expect(await k.events.get(ev)).toMatchObject({ state: 'CLOSED', confirmedOutcome: 'OK' });
    const geri = (await k.events.all()).filter((e) => e.type === 'CALLBACK');
    expect(geri.map((e) => [e.priority, e.state])).toEqual(beklenen ? [[4, 'OPERATOR_QUEUE']] : []);
  });

  it('S-A-113: "yardım" sonucu örneklemeye girmez, olay kuyruğa çıkar (oran 1)', async () => {
    const tel = kurEleme(1);
    const { id } = await profil.create(SAHIP, { displayName: 'Ayşe' });
    await tel.setContacts(id, [{ role: 'ELDER', phone: '+905550000017' }]);
    await ac(h, 'INACTIVITY', id);
    const ev = (await k.events.all())[0]!.id;
    await k.timers.fire(ev, 'silent-ask-expire');
    await k.timers.fire(ev, 'learning-ask-expire');
    await sahte.screensSettled;
    expect((await k.events.get(ev)).state).toBe('OPERATOR_QUEUE');
    expect(await olaylar()).toEqual(['INACTIVITY']);
  });
});

describe('açık olayda konum', () => {
  const once = (sn: number) => new Date(Date.now() - sn * 1000).toISOString();
  const yer = (lat: number, source: string) => ({ location: { lat, lng: 29, source, accuracyM: 10 } });
  const konum = async (id: string) => (await k.events.get(id)).location as { lat: number; source: string } | undefined;

  it.each([
    ['SOS', 1, true],
    ['INACTIVITY', 2, true],
    ['OFF_BODY', 3, false],
    ['CALLBACK_REQUEST', 4, false],
  ])('S-A-114: %s (P%i) açıkken yeni GPS konumu → güncellenir=%s', async (tur, p, guncel) => {
    const an = new Date();
    an.setUTCHours(9, 0, 0, 0);
    if (an > new Date()) an.setTime(an.getTime() - GUN);
    const id = await ac(h, tur, 'pp-1', {
      ...yer(41, 'NETWORK'),
      ...(p === 3 ? { occurredAt: an.toISOString() } : {}),
    });
    expect((await k.events.get(id)).priority).toBe(p);
    await ver(sig('LOCATION', yer(41.5, 'GPS')));
    expect((await konum(id))!.lat).toBe(guncel ? 41.5 : 41);
  });

  const birlestir = async (eski: string, eskiSn: number, yeni: string, yeniSn: number) => {
    const id = await ac(h, 'SOS', 'pp-1', { ...yer(41, eski), occurredAt: once(eskiSn) });
    await ver(sig('LOCATION', { ...yer(41.5, yeni), occurredAt: once(yeniSn) }));
    return (await konum(id))!.lat === 41.5;
  };
  it.each([
    // [eldeki konum, yaşı, gelen konum, yaşı, geçer mi]
    ['GPS', 119, 'NETWORK', 1, false],
    ['GPS', 121, 'NETWORK', 1, false],
    ['GPS', 121, 'PHONE', 1, true],
    ['NETWORK', 60, 'PHONE', 1, true],
    ['PHONE', 60, 'GPS', 30, true],
    ['GPS', 60, 'GPS', 5, true],
  ])('S-A-114: SOS konumu %s (%i sn), gelen %s (%i sn) → değişir=%s', async (e, eSn, y, ySn, degisir) => {
    expect(await birlestir(e, eSn, y, ySn)).toBe(degisir);
  });

  it.each([
    ['GPS', 119, 'PHONE', 1],
    ['GPS', 10, 'PHONE', 1],
    ['NETWORK', 60, 'GPS', 119],
    ['GPS', 5, 'GPS', 100],
  ])('S-A-114: SOS konumu %s (%i sn), gelen %s (%i sn) → değişmemeli', async (e, eSn, y, ySn) => {
    expect(await birlestir(e, eSn, y, ySn)).toBe(false);
  });

  it('S-A-114: olayı açan konum ölçüm anıyla yazılır; aynı yer yeniden ölçülünce an tazelenir', async () => {
    const olcum = once(90);
    const id = await ac(h, 'SOS', 'pp-1', { ...yer(41, 'GPS'), occurredAt: olcum });
    expect(await konum(id)).toMatchObject({ lat: 41, source: 'GPS', at: olcum });
    expect((await yayin(h, 'event.updated', id)).filter((p) => p.reason === 'LOCATION_FUSED')).toEqual([]);
    const yeni = once(5);
    await ver(sig('LOCATION', { ...yer(41, 'GPS'), occurredAt: yeni }));
    expect(await konum(id)).toMatchObject({ lat: 41, at: yeni });
  });

  const SAAT = '0190a0b0-0000-7000-8000-00000000a114';
  const KISI = '0190a0b0-0000-7000-8000-00000000b114';
  const saatli = async () => {
    const push = new RecordingPush();
    const cihazlar = new DeviceService(h.db, defaultRegistry(push));
    await h.rows(`INSERT INTO profile.protected_person (id, display_name) VALUES ($1, 'Ayşe')`, [KISI]);
    await h.rows(
      `INSERT INTO device.device (id, protected_person_id, kind, last_seen_at, on_wrist)
       VALUES ($1, $2, 'WEAROS_WATCH', now(), true)`,
      [SAAT, KISI],
    );
    return { push, cihazlar };
  };
  const LOCATE = (push: RecordingPush) => push.sent.filter((m) => m.data.type === 'LOCATE');

  it('S-A-114: operatör "Konum iste" → cihaza komut; cevap P1’de konumu yeniler', async () => {
    const { push, cihazlar } = await saatli();
    const id = await ac(h, 'SOS', KISI, { deviceId: SAAT, ...yer(41, 'GPS'), occurredAt: once(30) });
    await cihazlar.command(SAAT, { type: 'LOCATE', eventId: id });
    expect(LOCATE(push)).toHaveLength(1);
    await ver(
      sig('LOCATION', {
        protectedPersonId: KISI,
        deviceId: SAAT,
        ...yer(41.7, 'NETWORK'),
        payload: { trigger: 'LOCATE', eventId: id },
      }),
    );
    expect((await konum(id))!.lat).toBe(41.7);
  });

  it('S-A-114: açık SOS’ta konum bir dakika eskiyince sistem cihazdan yeni konum ister', async () => {
    const { push, cihazlar } = await saatli();
    const id = await ac(h, 'SOS', KISI, { deviceId: SAAT, ...yer(41, 'GPS'), occurredAt: once(5) });
    await k.chain.claim(id, 'op-1');
    const merdiven = new LadderService(h.db, h.outbox, staticRules(PACK), cihazlar);
    for (const s of [30, 61, 121]) {
      const an = new Date(Date.now() + s * 1000);
      await merdiven.sweep(an);
      await k.alerts.sweep(an);
      await k.events.sweepProtection(an);
      await k.events.recoverOverdue(0);
    }
    expect(LOCATE(push).map((m) => [m.deviceId, m.data.eventId])).toEqual([
      [SAAT, id],
      [SAAT, id],
    ]);
  });

  describe('S-A-114: konum tazelemenin sınırları', () => {
    const an = (sn: number) => new Date(Date.now() + sn * 1000);
    const acik = async (tur = 'SOS', ek: Record<string, unknown> = yer(41, 'GPS')) => {
      const { push, cihazlar } = await saatli();
      const id = await ac(h, tur, KISI, { deviceId: SAAT, ...ek, occurredAt: once(5) });
      const yeni = () => new LadderService(h.db, h.outbox, staticRules(PACK), cihazlar);
      return { push, cihazlar, id, merdiven: yeni(), yeni };
    };

    it('iki API sunucusu aynı anda tarasa da cihaza tek istek gider', async () => {
      const { push, merdiven, yeni } = await acik();
      await Promise.all([merdiven.locate(an(61)), yeni().locate(an(61)), yeni().locate(an(62))]);
      expect(LOCATE(push)).toHaveLength(1);
    });

    it('taze konum gelince durur; konum yeniden eskiyince sürer; 15 dk sonra bırakır', async () => {
      const { push, id, merdiven } = await acik();
      await merdiven.locate(an(61));
      const yaz = (sn: number) =>
        h.rows('UPDATE event.event SET location = location || $2::jsonb WHERE id = $1', [
          id,
          JSON.stringify({ at: an(sn).toISOString() }),
        ]);
      await yaz(120);
      await merdiven.locate(an(125));
      expect(LOCATE(push)).toHaveLength(1);
      await merdiven.locate(an(185));
      expect(LOCATE(push)).toHaveLength(2);
      await merdiven.locate(an(15 * 60 + 5));
      expect(LOCATE(push)).toHaveLength(2);
    });

    it('konumsuz açılan olayda da konum istenir', async () => {
      const { push, merdiven } = await acik('SOS', {});
      await merdiven.locate(an(1));
      expect(LOCATE(push)).toHaveLength(1);
    });

    it('konum izni kapalı cihaza, test olayına, kapanan ve "iyi" teyitli olaya istek gitmez', async () => {
      const { push, id, merdiven } = await acik();
      const saglik = (perms: string[]) =>
        h.rows('UPDATE device.device SET health = $2 WHERE id = $1', [SAAT, JSON.stringify({ missingPerms: perms })]);
      await saglik(['android.permission.ACCESS_FINE_LOCATION']);
      await merdiven.locate(an(61));
      await saglik([]);
      await h.rows('UPDATE event.event SET is_test = true WHERE id = $1', [id]);
      await merdiven.locate(an(62));
      for (const durum of ['CONFIRMED_OK', 'CLOSED']) {
        await h.rows('UPDATE event.event SET is_test = false, state = $2 WHERE id = $1', [id, durum]);
        await merdiven.locate(an(63));
      }
      expect(LOCATE(push)).toEqual([]);
      await h.rows("UPDATE event.event SET state = 'DISPATCH' WHERE id = $1", [id]);
      await merdiven.locate(an(64)); // ekip yoldayken konum hâlâ gerekli
      expect(LOCATE(push)).toHaveLength(1);
    });

    it('push hatası amir uyarılarını etkilemez', async () => {
      const { id } = await acik();
      const bozuk = { command: () => Promise.reject(new Error('push yok')) } as unknown as DeviceService;
      const merdiven = new LadderService(h.db, h.outbox, staticRules(PACK), bozuk);
      expect(await merdiven.sweep(an(95))).toBeGreaterThan(0);
      const [u] = await h.rows<{ n: string }>(
        "SELECT count(*) AS n FROM event.supervisor_alert WHERE event_id = $1 AND code = 'O-P1-UNCLAIMED'",
        [id],
      );
      expect(Number(u!.n)).toBe(1);
    });

    // Sonda: denetim kaydı testler arasında silinmez, buradaki satır aynı cihazın sonraki isteğini erteler.
    it('operatör az önce konum istediyse sistem yinelemez', async () => {
      const { push, id, merdiven } = await acik();
      await h.rows(
        `INSERT INTO audit.log (at, actor_kind, action, entity_type, entity_id, data)
         VALUES ($1, 'OPERATOR', 'device.command', 'device', $2, $3)`,
        [an(40).toISOString(), SAAT, JSON.stringify({ type: 'LOCATE', eventId: id })],
      );
      await merdiven.locate(an(61));
      expect(LOCATE(push)).toHaveLength(0);
      await merdiven.locate(an(101));
      expect(LOCATE(push)).toHaveLength(1);
    });
  });
});
