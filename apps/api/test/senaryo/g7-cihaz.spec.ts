import { randomUUID } from 'node:crypto';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  DEVICE_TOKEN_ALARM_GRACE_SEC,
  DEVICE_TOKEN_TTL_SEC,
  deviceTokenKeyring,
  signDeviceToken,
  verifyDeviceToken,
} from '../../src/modules/device/device-token';
import {
  bildirimler,
  cihaz,
  CIHAZ_SIRRI,
  denetim,
  type Dunya,
  dunya,
  GUN,
  kapaliRedis,
  kisi,
  olaylar,
  ozet,
  SAHIP,
  sinyal,
  SN,
  sonuc,
  type Uygulama,
  uygulama,
} from './g7-kurulum';

/** g7: cihaz daveti, kayıt, sınırlar, kaldırma ve cihaz token'ı (S-C-075 … S-C-090, 113, 119). */
let u: Uygulama;
let d: Dunya;
let p: string;
beforeAll(async () => {
  u = await uygulama();
});
beforeEach(async () => {
  d = await u.yenile();
  p = await kisi(d);
});
afterEach(() => {
  vi.useRealTimers();
});
afterAll(async () => {
  await u.kapat();
});

const ip = () => `10.${[0, 0, 0].map(() => Math.floor(Math.random() * 250)).join('.')}`;
const govde = (inviteCode: string, deviceId: string = randomUUID(), kind = 'WEAROS_WATCH') => ({
  inviteCode,
  deviceId,
  kind,
});
/** Geçerli koddan farklı, biçimi doğru kod. */
const yanlis = (dogru: string, i = 0) => String((Number(dogru) + 1 + i) % 1_000_000).padStart(6, '0');
const etkin = () =>
  u.h.rows<{ id: string; kind: string }>(
    'SELECT id, kind FROM device.device WHERE protected_person_id = $1 AND revoked_at IS NULL',
    [p],
  );
const kaydet = (body: unknown, adres: string) => u.istek('POST', '/devices/enroll', { govde: body, ip: adres });

describe('davet kodu', () => {
  it.each([
    ['aynı IP', true, '429:P-ERR-TOO-MANY-ATTEMPTS'],
    ['farklı IP', false, '201'],
  ])('S-C-075: 10 yanlış koddan sonra doğru kod, %s → %s', async (_ad, ayni, beklenen) => {
    const { code } = await d.enrollment.createInvite(p);
    const a = ip();
    for (let i = 0; i < 10; i++) expect(ozet(await kaydet(govde(yanlis(code, i)), a))).toBe('400:P-ERR-INVITE-INVALID');
    expect(ozet(await kaydet(govde(code), ayni ? a : ip()))).toBe(beklenen);
    expect(await etkin()).toHaveLength(ayni ? 0 : 1);
  });

  // Karar T-103: Redis yokken süreç içi sayaç sınırı sürdürür (15 dk'lık pencere, süreç saati).
  it.each([
    ['10 sn', 10 * SN],
    ['5 dk', 300 * SN],
  ])('S-C-077: Redis %s kapalı, 50 yanlış kod → 10. denemeden sonra 429; başka IP kaydolur', async (_ad, sure) => {
    d = dunya(u.h, { redis: kapaliRedis() });
    vi.useFakeTimers({ toFake: ['Date'] });
    const t0 = Date.now();
    const { code } = await d.enrollment.createInvite(p);
    const cevap: string[] = [];
    for (let i = 0; i < 50; i++) {
      vi.setSystemTime(t0 + (sure * i) / 50);
      cevap.push(await sonuc(d.enrollment.enroll(govde(yanlis(code, i)), 'saldirgan')));
    }
    expect(cevap.slice(0, 10)).toEqual(Array(10).fill('400:P-ERR-INVITE-INVALID'));
    expect(new Set(cevap.slice(10))).toEqual(new Set(['429:P-ERR-TOO-MANY-ATTEMPTS']));
    expect(await sonuc(d.enrollment.enroll(govde(code), 'aile'))).toBe('ok');
  });

  it('S-C-077: Redis kapalıyken üye daveti tahmini de 10’da durur (HTTP)', async () => {
    await u.yenile({ redis: kapaliRedis() });
    const token = u.aile(`yabanci-${randomUUID()}`);
    const cevap: string[] = [];
    for (let i = 0; i < 50; i++)
      cevap.push(ozet(await u.istek('POST', '/family/members/accept', { token, govde: { code: 'AAAAA-AAAAA' } })));
    expect(cevap.slice(0, 10)).toEqual(Array(10).fill('400:F-MEMBER-CODE-INVALID'));
    expect(new Set(cevap.slice(10))).toEqual(new Set(['429:A-ERR-RATE-LIMIT']));
  });

  it.each([
    ['14 dk 59 sn', 899, 'ok'],
    ['15 dk', 900, '400:P-ERR-INVITE-INVALID'],
    ['15 dk 1 sn', 901, '400:P-ERR-INVITE-INVALID'],
  ])('S-C-078: davet %s sonra (%i sn) → %s', async (_ad, sn, beklenen) => {
    const t0 = new Date();
    const { code } = await d.enrollment.createInvite(p, t0);
    expect(await sonuc(d.enrollment.enroll(govde(code), 'ip', new Date(t0.getTime() + sn * SN)))).toBe(beklenen);
    expect(await etkin()).toHaveLength(beklenen === 'ok' ? 1 : 0);
  });

  it('S-C-078: kod tek kullanımlık; aynı cihaz yeniden denerse 200 ve yeni token, yeni satır yok', async () => {
    const { code } = await d.enrollment.createInvite(p);
    const id = randomUUID();
    expect((await kaydet(govde(code, id), ip())).status).toBe(201);
    expect(ozet(await kaydet(govde(code), ip()))).toBe('400:P-ERR-INVITE-INVALID');
    const yine = await kaydet(govde(code, id), ip());
    expect(yine.status).toBe(200);
    expect(await sonuc(d.enrollment.authenticate(`Bearer ${yine.body.token}`))).toBe('ok');
    expect((await etkin()).map((x) => x.id)).toEqual([id]);
  });
});

describe('cihaz sınırı', () => {
  const ekle = async (n: number, kind: string, category: string, tier: string) => {
    for (let i = 0; i < n; i++)
      await u.h.pg.query(
        'INSERT INTO device.device (id, protected_person_id, kind, category, tier, enrolled_at) VALUES ($1, $2, $3, $4, $5, now())',
        [randomUUID(), p, kind, category, tier],
      );
  };

  // Karar T-103 (cihaz-13): aile koduyla gelen yeni telefon / saat aynı türden en eskisinin yerine geçer.
  it.each([
    ['telefon 1→2', 1, 'ANDROID_PHONE', 'PHONE', 'IOS_PHONE'],
    ['A sınıfı saat 3→4', 3, 'WEAROS_WATCH', 'WATCH', 'WEAROS_WATCH'],
  ])('S-C-081: %s → eskisi emekli olur, sayı aşılmaz, aileye F-DEVICE-REPLACED', async (_ad, n, kind, kat, yeni) => {
    await ekle(n, kind, kat, 'A');
    const once = await etkin();
    const { code } = await d.enrollment.createInvite(p);
    const id = randomUUID();
    expect((await kaydet(govde(code, id, yeni), ip())).status).toBe(201);
    const sonra = await etkin();
    expect(sonra).toHaveLength(n);
    expect(sonra.map((x) => x.id)).toContain(id);
    expect(once.filter((x) => !sonra.some((y) => y.id === x.id))).toHaveLength(1);
    expect(await bildirimler(u.h, 'F-DEVICE-REPLACED')).toHaveLength(1);
    expect(await bildirimler(u.h, 'F-DEVICE-LIMIT')).toHaveLength(0);
  });

  it('S-C-081: 6→7, yerine geçecek saat yok → 409 F-DEVICE-LIMIT; kod tüketilmez, aile bildirimi günde bir', async () => {
    await ekle(6, 'SIMULATOR', 'RING', 'C');
    const { code } = await d.enrollment.createInvite(p);
    const id = randomUUID();
    for (let i = 0; i < 2; i++) expect(ozet(await kaydet(govde(code, id), ip()))).toBe('409:F-DEVICE-LIMIT');
    expect(await etkin()).toHaveLength(6);
    const b = await bildirimler(u.h, 'F-DEVICE-LIMIT');
    expect(new Set(b.map((x) => x.key)).size).toBe(1); // aynı anahtar: teslimde tek bildirim
    await u.h.pg.query('UPDATE device.device SET revoked_at = now() WHERE id = $1', [(await etkin())[0]!.id]);
    expect((await kaydet(govde(code, id), ip())).status).toBe(201);
  });

  it('S-C-081: 5→6 sınırın içinde → 201', async () => {
    await ekle(5, 'SIMULATOR', 'RING', 'C');
    const { code } = await d.enrollment.createInvite(p);
    expect((await kaydet(govde(code), ip())).status).toBe(201);
    expect(await etkin()).toHaveLength(6);
  });

  // PGlite tek bağlantıdır: işlemler sıraya girer. Kilit sırası device-enrollment.spec.ts'te ayrıca doğrulanır.
  it.each([2, 4])('S-C-082: 5 etkin cihaz varken %i eşzamanlı kayıt → en çok 6 etkin', async (n) => {
    await ekle(5, 'SIMULATOR', 'RING', 'C');
    const davet = [];
    for (let i = 0; i < n; i++) davet.push((await d.enrollment.createInvite(p)).code);
    const r = await Promise.all(davet.map((c) => kaydet(govde(c), ip())));
    expect(r.every((x) => x.status === 201 || ozet(x) === '409:F-DEVICE-LIMIT')).toBe(true);
    expect(await etkin()).toHaveLength(6);
  });

  // Karar H59: "günde bir" kişinin yerel günüdür (eskiden UTC günü).
  const reddet = async (an: string) => {
    const now = new Date(an);
    const { code } = await d.enrollment.createInvite(p, now);
    expect(await sonuc(d.enrollment.enroll(govde(code), `ip-${an}`, now))).toBe('409:F-DEVICE-LIMIT');
  };
  const anahtar = async () => new Set((await bildirimler(u.h, 'F-DEVICE-LIMIT')).map((x) => x.key)).size;
  it('S-C-119: TR 23:59 ve 00:01 iki ayrı gün → iki bildirim', async () => {
    await ekle(6, 'SIMULATOR', 'RING', 'C');
    await reddet('2026-12-01T20:59:00Z');
    await reddet('2026-12-01T21:01:00Z');
    expect(await anahtar()).toBe(2);
  });
  it('S-C-119: TR 02:59 ve 03:01 aynı gün → tek bildirim', async () => {
    await ekle(6, 'SIMULATOR', 'RING', 'C');
    await reddet('2026-12-01T23:59:00Z');
    await reddet('2026-12-02T00:01:00Z');
    expect(await anahtar()).toBe(1);
  });
  it('S-C-119: aynı TR günü içinde (12:00 / 18:00) tek bildirim', async () => {
    await ekle(6, 'SIMULATOR', 'RING', 'C');
    await reddet('2026-12-01T09:00:00Z');
    await reddet('2026-12-01T15:00:00Z');
    expect(await anahtar()).toBe(1);
  });
});

describe('kaldırma ve geri ekleme', () => {
  const kaldiran: [string, () => string][] = [
    ['OWNER', () => u.aile('fam-sahip')],
    ['SUPERVISOR', () => u.ekip('amir-1', 'SUPERVISOR')],
    ['ADMIN', () => u.ekip('yon-1', 'ADMIN')],
  ];
  it.each(kaldiran)('S-C-083: %s kaldırır → eski token 401; yinelenen istek 204; olmayan cihaz 404', async (_ad, t) => {
    const c = await cihaz(d, p);
    const gonder = () => u.istek('POST', '/signals', { token: c.token, govde: [sinyal('SOS', c.id, p)] });
    expect((await gonder()).status).toBe(202);
    await u.h.pg.exec('DELETE FROM signal.signal');
    expect((await u.istek('DELETE', `/devices/${c.id}`, { token: t() })).status).toBe(204);
    expect(ozet(await gonder())).toBe('401:P-ERR-TOKEN-INVALID');
    expect(await u.h.rows('SELECT 1 FROM signal.signal')).toHaveLength(0);
    expect((await u.istek('DELETE', `/devices/${c.id}`, { token: t() })).status).toBe(204);
    expect(await denetim(u.h, c.id, 'device.revoked')).toBe(1);
    expect(ozet(await u.istek('DELETE', `/devices/${randomUUID()}`, { token: t() }))).toBe(
      '404:F-ERR-DEVICE-NOT-FOUND',
    );
  });
  it.each([
    ['MEMBER', () => u.aile('fam-uye'), 403],
    ['OPERATOR', () => u.ekip('op-1'), 403],
    ['başka aile', () => u.aile('fam-baska'), 404],
    ['token yok', () => undefined, 401],
  ])('S-C-083: %s kaldıramaz; cihaz çalışmaya devam eder', async (_ad, t, status) => {
    const c = await cihaz(d, p);
    expect((await u.istek('DELETE', `/devices/${c.id}`, { token: t() })).status).toBe(status);
    expect(await sonuc(d.enrollment.authenticate(`Bearer ${c.token}`))).toBe('ok');
  });

  it('S-C-085: kaldırılan cihaz yeni davetle 201 ve yeni token; eski token 401', async () => {
    const c = await cihaz(d, p);
    await u.istek('DELETE', `/devices/${c.id}`, { token: u.aile('fam-sahip') });
    const { code } = await d.enrollment.createInvite(p);
    const r = await kaydet(govde(code, c.id), ip());
    expect(r.status).toBe(201);
    const dene = (token: string) => u.istek('GET', `/devices/${c.id}/config`, { token });
    expect((await dene(r.body.token)).status).toBe(200);
    expect(ozet(await dene(c.token))).toBe('401:P-ERR-TOKEN-INVALID');
  });

  const yenidenKayit = async (farkSn: number) => {
    const T = new Date(Math.floor(Date.now() / SN) * SN);
    const c = await cihaz(d, p, 'WEAROS_WATCH', new Date(T.getTime() - 60 * SN));
    // Gerçek yol: kayıtlı token'la yenileme (elle kurulan principal eşleşme bilgisini taşımazdı).
    const kimlik = await d.enrollment.authenticate(`Bearer ${c.token}`, T);
    const eski = d.enrollment.refresh(kimlik, new Date(T.getTime() + 100)).token;
    await d.enrollment.revoke(c.id, new Date(T.getTime() + 300));
    const an = new Date(T.getTime() + 600 + farkSn * SN);
    const { code } = await d.enrollment.createInvite(p, an);
    await d.enrollment.enroll(govde(code, c.id), 'ip', an);
    return sonuc(d.enrollment.authenticate(`Bearer ${eski}`, new Date(an.getTime() + 2 * SN)));
  };
  // Karar H58: token eşleşmenin sürümünü (`er`) taşır; saniyeye yuvarlanmış iat'e güvenilmez.
  it('S-C-086: yenilenen token aynı saniyedeki yeniden kayıttan sonra geçersiz', async () => {
    expect(await yenidenKayit(0)).toBe('401:P-ERR-TOKEN-INVALID');
  });
  it('S-C-086: yeniden kayıt 1 sn sonra → eski token 401', async () => {
    expect(await yenidenKayit(1)).toBe('401:P-ERR-TOKEN-INVALID');
  });

  // Karar (S-C-088): açık P1 / P2 olayda cihaz kaldırılamaz.
  it.each([
    ['DEVICE_PROMPT', 'FALL'],
    ['CONTACT_CHAIN', 'SOS'],
  ])('S-C-088: olay %s iken kaldırma 409; token geçerli kalır, olay kapanınca 204', async (durum, tur) => {
    const c = await cihaz(d, p);
    await d.signals.accept([sinyal(tur, c.id, p)]);
    await u.h.worker().drain();
    const [olay] = await olaylar(u.h, p);
    if (durum === 'CONTACT_CHAIN') {
      await d.profile.setContacts(SAHIP, p, [{ role: 'WATCH', phone: '+905550000005' }]);
      await d.chain.claim(olay!.id, 'op-1');
      await d.chain.call(olay!.id, 1, 'op-1');
    }
    expect((await olaylar(u.h, p))[0]!.state).toBe(durum);
    const sil = () => u.istek('DELETE', `/devices/${c.id}`, { token: u.aile('fam-sahip') });
    expect(ozet(await sil())).toBe('409:F-ERR-DEVICE-OPEN-EVENT');
    expect((await u.istek('GET', `/devices/${c.id}/config`, { token: c.token })).status).toBe(200);
    await u.h.pg.query("UPDATE event.event SET state = 'CLOSED', closed_at = now() WHERE id = $1", [olay!.id]);
    expect((await sil()).status).toBe(204);
  });
});

describe('cihaz token süresi', () => {
  /** `yas` gün önce verilmiş token ile kayıtlı saat. */
  const yasli = async (yasSn: number) => {
    const c = await cihaz(d, p);
    const iat = new Date(Date.now() - yasSn * SN);
    await u.h.pg.query('UPDATE device.device SET enrolled_at = $2 WHERE id = $1', [c.id, iat]);
    return { id: c.id, token: signDeviceToken({ sub: c.id, pp: p, kind: 'WEAROS_WATCH' }, CIHAZ_SIRRI, iat).token };
  };
  const G = GUN / SN;

  // Karar T-103: imzası geçerli, kaldırılmamış cihazın alarmı 90 gün ek süreyle kabul edilir.
  it.each([
    [364, 202, false],
    [365, 202, true],
    [366, 202, true],
    [454, 202, true],
    [456, 401, false],
  ])('S-C-089: token %i günlük, SOS → %i; yenileme başlığı %s', async (gun, status, yenile) => {
    const c = await yasli(gun * G);
    const r = await u.istek('POST', '/signals', { token: c.token, govde: [sinyal('SOS', c.id, p)] });
    expect(r.status).toBe(status);
    expect(r.headers.get('x-device-token')).toBe(yenile ? 'refresh-required' : null);
    expect(await denetim(u.h, c.id, 'signal.expired_token')).toBe(yenile ? 1 : 0);
    await u.h.worker().drain();
    expect((await olaylar(u.h, p)).map((e) => [e.type, e.priority])).toEqual(status === 202 ? [['SOS', 1]] : []);
  });

  it('S-C-089: 366 günlük token ile rutin parti 401 P-ERR-TOKEN-EXPIRED + yenileme; yenilenen token çalışır', async () => {
    const c = await yasli(366 * G);
    const r = await u.istek('POST', '/signals', { token: c.token, govde: [sinyal('HEARTBEAT', c.id, p)] });
    expect(ozet(r)).toBe('401:P-ERR-TOKEN-EXPIRED');
    expect(r.headers.get('x-device-token')).toBe('refresh-required');
    const y = await u.istek('POST', `/devices/${c.id}/token`, { token: c.token });
    expect(y.status).toBe(200);
    const s = await u.istek('POST', '/signals', { token: y.body.token, govde: [sinyal('HEARTBEAT', c.id, p)] });
    expect([s.status, s.headers.get('x-device-token')]).toEqual([202, null]);
  });

  it.each([
    ['refreshAfter öncesi', 100],
    ['refreshAfter sonrası', 340],
  ])('S-C-090: %s yenileme → 200, bitiş daha geç; eski token da geçerli', async (_ad, gun) => {
    const c = await yasli(gun * G);
    const r = await u.istek('POST', `/devices/${c.id}/token`, { token: c.token });
    expect(r.status).toBe(200);
    const eski = verifyDeviceToken(c.token, CIHAZ_SIRRI, new Date())!;
    expect(Date.parse(r.body.expiresAt)).toBeGreaterThan(eski.exp * SN);
    for (const token of [c.token, r.body.token])
      expect((await u.istek('GET', `/devices/${c.id}/config`, { token })).status).toBe(200);
  });

  it('S-C-090: saatte 31. yenileme 429 + Retry-After; başka cihaz etkilenmez', async () => {
    const c = await cihaz(d, p);
    const yenile = (x: { id: string; token: string }) => u.istek('POST', `/devices/${x.id}/token`, { token: x.token });
    for (let i = 0; i < 30; i++) expect((await yenile(c)).status).toBe(200);
    const r = await yenile(c);
    expect(ozet(r)).toBe('429:A-ERR-RATE-LIMIT');
    expect(Number(r.headers.get('retry-after'))).toBeGreaterThan(0);
    const p2 = await kisi(d, { kind: 'FAMILY', id: 'fam-2' }, null);
    expect((await yenile(await cihaz(d, p2))).status).toBe(200);
  });

  it('S-C-089: süre sabitleri 365 gün + 90 gün', () => {
    expect([DEVICE_TOKEN_TTL_SEC, DEVICE_TOKEN_ALARM_GRACE_SEC]).toEqual([365 * G, 90 * G]);
  });

  // Karar T-103: sır yalnız development / test ortamında rastgele olabilir.
  it.each([
    ['development', true],
    ['test', true],
    ['staging', false],
    ['production', false],
    [undefined, false],
  ])('S-C-113: NODE_ENV=%s, sır yok → açılır mı: %s', (NODE_ENV, acilir) => {
    const ac = () => deviceTokenKeyring({ NODE_ENV } as NodeJS.ProcessEnv);
    if (acilir) expect(ac().signer.secret.length).toBeGreaterThanOrEqual(32);
    else expect(ac).toThrow(/DEVICE_TOKEN_SECRET/);
  });
  it.each(['staging', 'production'])(
    'S-C-113: %s, sır tanımlı → yeniden başlatma eski token’ı düşürmez',
    (NODE_ENV) => {
      const env = { NODE_ENV, DEVICE_TOKEN_SECRET: CIHAZ_SIRRI } as NodeJS.ProcessEnv;
      const { token } = signDeviceToken({ sub: randomUUID(), pp: p, kind: 'WEAROS_WATCH' }, deviceTokenKeyring(env));
      expect(verifyDeviceToken(token, deviceTokenKeyring(env), new Date())).toMatchObject({ pp: p });
    },
  );
});
