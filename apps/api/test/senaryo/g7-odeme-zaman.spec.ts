import { randomUUID } from 'node:crypto';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { billingConfigFromEnv } from '../../src/modules/billing/billing.module';
import { billingSweepAt } from '../../src/modules/billing/billing-metrics';
import { type FakePaymentProvider } from '../../src/modules/billing/providers/fake';
import { issueSignupToken, signupSecret, verifySignupToken } from '../../src/modules/billing/signup-token';
import { signDeviceToken } from '../../src/modules/device/device-token';
import { isInWindow } from '../../src/modules/event/night';
import { localDayBounds, localParts } from '../../src/modules/report/daily-summary';
import { DailySummaryService } from '../../src/modules/report/daily-summary.service';
import {
  bildirimler,
  cihaz,
  CIHAZ_SIRRI,
  denetim,
  DK,
  type Dunya,
  GUN,
  kapaliRedis,
  kayitGovdesi,
  kisi,
  ODEME,
  olaylar,
  ozet,
  SAAT,
  SAHIP,
  sinyal,
  SN,
  type Uygulama,
  uygulama,
} from './g7-kurulum';

/** g7: ödeme dayanıklılığı, sağlayıcı kesintisi ve takvim sınırları (S-C-109, 112, 115, 117 … 121). */
let u: Uygulama;
let d: Dunya;
beforeAll(async () => {
  u = await uygulama();
});
beforeEach(async () => {
  d = await u.yenile();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});
afterAll(async () => {
  await u.kapat();
});

const abone = async (id: string) =>
  (await u.h.rows<Record<string, unknown>>('SELECT * FROM profile.subscription WHERE id = $1', [id]))[0]!;
const kaydol = async (over: Record<string, unknown> = {}) => {
  const r = await d.billing.signup({ ...kayitGovdesi(), ...over }, `ip-${randomUUID()}`);
  await d.billing.verifyPhone(r.subscriptionId, r.signupToken, { code: r.devCode });
  return r;
};
const bildirim = (body: Partial<Parameters<FakePaymentProvider['webhook']>[0]>) => {
  const w = d.odeme.webhook({ id: randomUUID(), created: Date.now(), ...body } as never);
  return () =>
    u.istek('POST', '/webhooks/payments', {
      ham: w.rawBody.toString(),
      basliklar: { 'content-type': 'application/json', ...(w.headers as Record<string, string>) },
    });
};

describe('Redis kapalıyken kayıt', () => {
  // Gerçek istemcinin (kuyruksuz bağlantı) iki hatası.
  const hatalar: [string, () => Error][] = [
    ['kuyruk kapalı', () => new Error("Stream isn't writeable and enableOfflineQueue options is false")],
    ['bağlantı kapandı', () => new Error('Connection is closed.')],
  ];
  // Ürün hatası: problem.filter.ts isTransient ioredis hatalarını tanımaz → 500, Retry-After yok.
  it.fails.each(hatalar)('S-C-109: kayıt, %s → 503 + Retry-After', async (_ad, hata) => {
    await u.yenile({ redis: kapaliRedis(hata) });
    const r = await u.istek('POST', '/signup', { govde: kayitGovdesi() });
    expect(ozet(r)).toBe('503:A-ERR-UNAVAILABLE');
    expect(r.headers.get('retry-after')).toBe('2');
  });
  it.fails.each(hatalar)('S-C-109: telefon doğrulama, %s → 503 + Retry-After', async (_ad, hata) => {
    const r = await d.billing.signup(kayitGovdesi(), randomUUID());
    vi.spyOn(u.h.redis, 'get').mockImplementation(() => Promise.reject(hata()) as never);
    const v = await u.istek('POST', `/signup/${r.subscriptionId}/phone/verify`, {
      govde: { code: r.devCode },
      basliklar: { 'x-signup-token': r.signupToken },
    });
    expect(ozet(v)).toBe('503:A-ERR-UNAVAILABLE');
  });
  it('S-C-109: kayıt yarım kalmaz (hesap ve kişi açılmaz); acil sinyal etkilenmez', async () => {
    d = await u.yenile({ redis: kapaliRedis() });
    expect((await u.istek('POST', '/signup', { govde: kayitGovdesi() })).status).toBeGreaterThanOrEqual(500);
    expect(d.accounts.users.size).toBe(0);
    expect(await u.h.rows('SELECT 1 FROM profile.protected_person')).toHaveLength(0);
    const p = await kisi(d);
    const c = await cihaz(d, p);
    const r = await u.istek('POST', '/signals', { token: c.token, govde: [sinyal('SOS', c.id, p)] });
    expect(r.status).toBe(202);
    await u.h.worker().drain();
    expect(await olaylar(u.h, p)).toHaveLength(1);
  });
});

describe('kayıt token’ı sırrı', () => {
  const sir = () => randomUUID() + randomUUID();
  it.each([
    ['tek kopya, yeniden başladı (yeni rastgele sır)', false, '403:F-ERR-SIGNUP-SESSION'],
    ['iki kopya, sırlar farklı', false, '403:F-ERR-SIGNUP-SESSION'],
    ['iki kopya, sır ortak', true, '200'],
  ])('S-C-112: %s → %s', async (_ad, ortak, beklenen) => {
    const r = await kaydol();
    const cfg = (d.billing as unknown as { cfg: { signupSecret: string } }).cfg;
    const a = cfg.signupSecret;
    cfg.signupSecret = ortak ? a : sir(); // isteği karşılayan öbür süreç
    const s = await u.istek('GET', `/signup/${r.subscriptionId}/subscription`, {
      basliklar: { 'x-signup-token': r.signupToken },
    });
    expect(ozet(s)).toBe(beklenen);
  });
  it('S-C-112: üretimde sır yok / kısa → açılmaz; tanımlı sır yeniden başlatmada aynı token’ı doğrular', () => {
    expect(() => signupSecret({ NODE_ENV: 'production' })).toThrow(/SIGNUP_TOKEN_SECRET/);
    expect(() => signupSecret({ NODE_ENV: 'production', SIGNUP_TOKEN_SECRET: 'kisa' })).toThrow(/SIGNUP_TOKEN_SECRET/);
    const env = { NODE_ENV: 'production', SIGNUP_TOKEN_SECRET: sir() } as NodeJS.ProcessEnv;
    const { token } = issueSignupToken(signupSecret(env), 'abc');
    expect(verifySignupToken(signupSecret(env), token)).toBe('abc');
  });
  // Cihaz sırrındaki kural (T-103): rastgele sır yalnız açıkça geliştirme / testte.
  it.each(['staging', undefined])('S-C-112: NODE_ENV=%s, sır yok → açılmaz', (NODE_ENV) => {
    expect(() => signupSecret({ NODE_ENV } as NodeJS.ProcessEnv)).toThrow(/SIGNUP_TOKEN_SECRET/);
  });
});

describe('telefon sağlayıcısı kesintisi', () => {
  it.each([
    ['30 sn', 30, 1],
    ['5 dk', 300, 10],
  ])(
    'S-C-115: %s kesinti → aramalar failed, olay operatörde açık; dönünce aynı adım aranır',
    async (_ad, sn, deneme) => {
      vi.useFakeTimers({ toFake: ['Date'] });
      const t0 = Date.now();
      const p = await kisi(d);
      await d.profile.setContacts(SAHIP, p, [{ role: 'WATCH', phone: '+905550000005' }]);
      const c = await cihaz(d, p);
      await d.signals.accept([sinyal('SOS', c.id, p)]);
      await u.h.worker().drain();
      const { id } = (await olaylar(u.h, p))[0]!;
      await d.chain.claim(id, 'op-1');
      const ara = vi.spyOn(d.cpaas, 'call').mockRejectedValue(new Error('CPaaS HTTP 503'));
      for (let i = 1; i <= deneme; i++) {
        vi.setSystemTime(t0 + (sn * SN * i) / deneme);
        const r = await d.chain.call(id, 1, 'op-1');
        expect(r.calls.map((x) => x.status)).toEqual(Array(i).fill('failed'));
      }
      ara.mockRestore();
      const r = await d.chain.call(id, 1, 'op-1');
      expect(r.calls).toHaveLength(deneme + 1);
      expect(r.calls.at(-1)!.status).not.toBe('failed');
      expect(await u.h.rows('SELECT state, operator_id, priority FROM event.event WHERE id = $1', [id])).toEqual([
        { state: 'CONTACT_CHAIN', operator_id: 'op-1', priority: 1 },
      ]);
    },
  );
});

describe('ödeme bildirimi tek transaction', () => {
  const aktif = async () => {
    const r = await kaydol();
    const o = await bildirim({
      type: 'checkout.completed',
      subscriptionId: r.subscriptionId,
      created: Date.now() - DK,
      periodEnd: Date.now() + 30 * GUN,
    })();
    expect(o.body.outcome).toBe('applied');
    return r;
  };
  it('S-C-117: ödeme reddi → PAST_DUE, denetim ve F-SUB-PAY birlikte yazılır', async () => {
    const r = await aktif();
    expect((await bildirim({ type: 'payment.failed', subscriptionId: r.subscriptionId })()).body).toMatchObject({
      outcome: 'applied',
    });
    expect((await abone(r.subscriptionId)).status).toBe('PAST_DUE');
    expect(await denetim(u.h, r.subscriptionId, 'subscription.payment_failed')).toBe(1);
    expect(await bildirimler(u.h, 'F-SUB-PAY')).toHaveLength(1);
  });
  it('S-C-117: outbox yazılamazsa hiçbiri kalmaz; aynı bildirim yeniden gelince bir kez uygulanır', async () => {
    const r = await aktif();
    const gonder = bildirim({ type: 'payment.failed', subscriptionId: r.subscriptionId });
    const yaz = vi.spyOn(u.h.outbox, 'publish').mockRejectedValue(new Error('outbox yazılamadı'));
    expect((await gonder()).status).toBe(500);
    expect(yaz).toHaveBeenCalled();
    yaz.mockRestore();
    expect((await abone(r.subscriptionId)).status).toBe('ACTIVE');
    expect(await denetim(u.h, r.subscriptionId, 'subscription.payment_failed')).toBe(0);
    expect(await bildirimler(u.h, 'F-SUB-PAY')).toHaveLength(0);
    expect(await u.h.rows("SELECT 1 FROM profile.payment_webhook WHERE type = 'payment.failed'")).toHaveLength(0);
    expect((await gonder()).body.outcome).toBe('applied');
    expect((await gonder()).body.outcome).toBe('duplicate');
    expect((await abone(r.subscriptionId)).status).toBe('PAST_DUE');
    expect(await bildirimler(u.h, 'F-SUB-PAY')).toHaveLength(1);
  });
});

describe('yaz saati', () => {
  const NY = 'America/New_York';
  const BER = 'Europe/Berlin';
  const IST = 'Europe/Istanbul';
  it.each([
    [NY, '2027-03-14', 23, '2027-03-14T05:00:00Z'],
    [NY, '2027-11-07', 25, '2027-11-07T04:00:00Z'],
    [NY, '2027-11-08', 24, '2027-11-08T05:00:00Z'],
    [BER, '2027-03-28', 23, '2027-03-27T23:00:00Z'],
    [BER, '2027-10-31', 25, '2027-10-30T22:00:00Z'],
    [IST, '2027-03-28', 24, '2027-03-27T21:00:00Z'],
    [IST, '2027-10-31', 24, '2027-10-30T21:00:00Z'],
  ])('S-C-118: %s %s günü %i saat, başlangıç %s', (tz, gun, saat, bas) => {
    const { start, end } = localDayBounds(gun, tz);
    expect(start.toISOString()).toBe(new Date(bas).toISOString());
    expect((end.getTime() - start.getTime()) / SAAT).toBe(saat);
    expect(localParts(start, tz)).toEqual({ day: gun, minutes: 0 });
    expect(localParts(new Date(end.getTime() - 1), tz).day).toBe(gun);
  });

  it.each([
    [NY, 'ileri', '2027-03-14T06:59:00Z', true], // 01:59
    [NY, 'ileri', '2027-03-14T07:00:00Z', true], // 03:00 (02:30 yok)
    [NY, 'ileri', '2027-03-14T11:59:00Z', true], // 07:59 yaz
    [NY, 'ileri', '2027-03-14T12:00:00Z', false], // 08:00 yaz
    [NY, 'geri', '2027-11-07T05:30:00Z', true], // ilk 01:30
    [NY, 'geri', '2027-11-07T06:30:00Z', true], // ikinci 01:30
    [NY, 'geri', '2027-11-07T12:59:00Z', true], // 07:59 kış
    [NY, 'geri', '2027-11-07T13:00:00Z', false], // 08:00 kış
    [NY, 'geri', '2027-11-08T02:59:00Z', false], // 21:59 kış
    [NY, 'geri', '2027-11-08T03:00:00Z', true], // 22:00 kış
    [BER, 'ileri', '2027-03-28T05:59:00Z', true], // 07:59 yaz
    [BER, 'ileri', '2027-03-28T06:00:00Z', false],
    [BER, 'geri', '2027-10-31T06:59:00Z', true], // 07:59 kış
    [BER, 'geri', '2027-10-31T07:00:00Z', false],
    [IST, 'sabit', '2027-03-28T04:59:00Z', true],
    [IST, 'sabit', '2027-03-28T05:00:00Z', false],
    [IST, 'sabit', '2027-10-31T19:00:00Z', true],
  ])('S-C-118: %s (%s) %s → 22:00–08:00 penceresinde: %s', (tz, _ad, an, icinde) => {
    expect(isInWindow(new Date(an), tz)).toBe(icinde);
  });

  it.each([
    [NY, '2027-03-13', 9],
    [NY, '2027-11-06', 11],
    [NY, '2027-11-09', 10],
    [IST, '2027-03-27', 10],
  ])('S-C-118: %s %s akşamı başlayan gece %i saat sürer', (tz, gun, saat) => {
    let dk = 0;
    const ogle = localDayBounds(gun, tz).start.getTime() + 12 * SAAT;
    for (let i = 0; i < 24 * 60; i++) if (isInWindow(new Date(ogle + i * DK), tz)) dk++;
    expect(dk / 60).toBe(saat);
  });

  it('S-C-118: 25 saatlik günün son saatindeki adım o güne, gece yarısından sonraki ertesi güne yazılır', async () => {
    const p = await kisi(d);
    const adim = (an: string, n: number) =>
      u.h.pg.query(
        `INSERT INTO signal.signal (time, device_id, protected_person_id, kind, value, payload, idempotency_key) VALUES ($1, 'saat', $2, 'STEPS', $3, '{}', $4)`,
        [an, p, n, randomUUID()],
      );
    await adim('2027-11-08T04:30:00Z', 4000); // 7 Kasım 23:30
    await adim('2027-11-08T05:30:00Z', 50); // 8 Kasım 00:30
    const ozetci = new DailySummaryService(u.h.db, undefined, { DAILY_SWEEP_MS: '0' });
    expect((await ozetci.compute(p, NY, '2027-11-07')).steps).toBe(4000);
    expect((await ozetci.compute(p, NY, '2027-11-08')).steps).toBe(50);
  });
});

describe('takvim sınırları', () => {
  const gun = (x: string | Date) => new Date(x).toISOString().slice(0, 10);
  it.each([
    ['2028-01-31', '2028-03-01'],
    ['2028-02-28', '2028-03-29'],
    ['2028-02-29', '2028-03-30'],
    ['2028-12-31', '2029-01-30'],
    ['2027-01-31', '2027-03-02'],
  ])('S-C-120: %s kayıt → 30 günlük deneme %s biter, 7 günlük bekleme oradan sayılır', async (kayit, son) => {
    const now = new Date(`${kayit}T10:00:00Z`);
    const r = await d.billing.signup(kayitGovdesi(), randomUUID(), now);
    expect(r.trialEndsAt).toBe(`${son}T10:00:00.000Z`);
    const bitis = new Date(r.trialEndsAt);
    await d.billing.sweep(bitis);
    const s = await abone(r.subscriptionId);
    expect(s.status).toBe('PAST_DUE');
    expect((s.grace_until as Date).getTime() - bitis.getTime()).toBe(7 * GUN);
  });
  it.each([
    ['2028-02-29', '2029-02-28'],
    ['2028-01-31', '2029-01-30'],
    ['2027-02-28', '2028-02-28'],
    ['2027-12-31', '2028-12-30'],
  ])('S-C-120: %s verilen cihaz token’ı %s dolar (365 gün)', (an, son) => {
    const { claims } = signDeviceToken(
      { sub: randomUUID(), pp: randomUUID(), kind: 'WEAROS_WATCH' },
      CIHAZ_SIRRI,
      new Date(`${an}T10:00:00Z`),
    );
    expect(new Date(claims.exp * SN).toISOString()).toBe(`${son}T10:00:00.000Z`);
  });
  it.each([
    ['2028-01-15', '2029-01-14'],
    ['2028-02-29', '2029-02-28'],
    ['2028-12-31', '2029-12-31'],
  ])('S-C-120: sahte sağlayıcıda %s yıllık ödeme → yenileme %s (365 gün)', async (an, son) => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(`${an}T10:00:00Z`) });
    const r = await kaydol({ plan: 'STANDARD_YEARLY' });
    const s = await d.billing.checkoutWithToken(r.subscriptionId, r.signupToken, ODEME);
    await d.billing.fakePay(s.checkoutRef, {});
    expect(gun((await d.billing.view(r.subscriptionId)).renewsAt!)).toBe(son);
  });
  // Sağlayıcı dönem sonu göndermezse paketten hesaplanır: takvim ayı / yılı, ay sonuna kırpılır.
  it.each([
    ['STANDARD', '2028-01-31', '2028-02-29'],
    ['STANDARD', '2027-01-31', '2027-02-28'],
    ['STANDARD', '2028-12-31', '2029-01-31'],
    ['STANDARD_YEARLY', '2028-02-29', '2029-02-28'],
    ['STANDARD_YEARLY', '2028-01-15', '2029-01-15'],
  ])('S-C-120: %s, dönem sonu bildirilmeyen %s ödemesi → yenileme %s', async (plan, an, son) => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(`${an}T10:00:00Z`) });
    const r = await kaydol({ plan });
    await bildirim({ type: 'checkout.completed', subscriptionId: r.subscriptionId })();
    expect(gun((await d.billing.view(r.subscriptionId)).renewsAt!)).toBe(son);
  });
});

describe('deneme sonu ve tarama', () => {
  it.each([
    ['60 sn sonra', DK],
    ['2 saat gecikmeli', 2 * SAAT],
  ])('S-C-121: deneme biter; hemen PAYMENT_PENDING, tarama %s → PAST_DUE, tarih deneme sonu', async (_ad, gecikme) => {
    const r = await kaydol();
    const son = new Date(r.trialEndsAt);
    const once = await d.billing.view(r.subscriptionId, new Date(son.getTime() - SN));
    expect([once.status, once.effectiveStatus]).toEqual(['TRIAL', 'TRIAL']);
    const hemen = await d.billing.view(r.subscriptionId, son);
    expect([hemen.status, hemen.effectiveStatus]).toEqual(['TRIAL', 'PAYMENT_PENDING']);
    await d.billing.sweep(new Date(son.getTime() + gecikme));
    const s = await abone(r.subscriptionId);
    expect(s.status).toBe('PAST_DUE');
    expect((s.past_due_since as Date).toISOString()).toBe(son.toISOString());
    expect(await bildirimler(u.h, 'F-SUB-TRIAL-ENDED')).toHaveLength(1);
    await d.billing.sweep(new Date(son.getTime() + gecikme + DK));
    expect(await bildirimler(u.h, 'F-SUB-TRIAL-ENDED')).toHaveLength(1);
  });
  // Beklenti S-C-042 kararıyla değişti: aileye bildirim gitmeden koruma kapanmaz. Duran taramayı metrik yakalar.
  it('S-C-121: tarama hiç çalışmazsa koruma bildirimsiz kapanmaz, ödeme bekliyor görünür', async () => {
    const r = await kaydol();
    const v = await d.billing.view(r.subscriptionId, new Date(Date.parse(r.trialEndsAt) + 30 * GUN));
    expect([v.status, v.effectiveStatus, v.protectionActive]).toEqual(['TRIAL', 'PAYMENT_PENDING', true]);
    for (const k of ['F-SUB-TRIAL-ENDED', 'F-SUB-SUSPENDED']) expect(await bildirimler(u.h, k)).toHaveLength(0);
  });
  it.each(['0', 'kapali', '60s', '-1', '1.5', '10', '99999999999'])(
    'S-C-121: üretimde BILLING_SWEEP_MS=%s ile API açılmaz',
    (BILLING_SWEEP_MS) => {
      const env = { NODE_ENV: 'production', SIGNUP_TOKEN_SECRET: 'x'.repeat(40), BILLING_SWEEP_MS };
      expect(() => billingConfigFromEnv(env as NodeJS.ProcessEnv)).toThrow(/BILLING_SWEEP_MS/);
    },
  );
  it.each([
    ['production', undefined, 60_000],
    ['production', '', 60_000],
    ['production', '30000', 30_000],
    ['test', '0', 0],
    ['test', '500', 500],
  ])('S-C-121: NODE_ENV=%s, BILLING_SWEEP_MS=%s → %i ms', (NODE_ENV, BILLING_SWEEP_MS, ms) => {
    const env = { NODE_ENV, SIGNUP_TOKEN_SECRET: 'x'.repeat(40), BILLING_SWEEP_MS } as NodeJS.ProcessEnv;
    expect(billingConfigFromEnv(env).sweepMs).toBe(ms);
  });
  it('S-C-121: geliştirmede de bozuk değer sessizce kapatmaz; NODE_ENV unutulmuşsa 0 kabul edilmez', () => {
    expect(() => billingConfigFromEnv({ NODE_ENV: 'development', BILLING_SWEEP_MS: '60s' })).toThrow(/BILLING_SWEEP/);
    const env = { SIGNUP_TOKEN_SECRET: 'x'.repeat(40), BILLING_SWEEP_MS: '0' } as unknown as NodeJS.ProcessEnv;
    expect(() => billingConfigFromEnv(env)).toThrow(/BILLING_SWEEP_MS/);
  });
  it('S-C-121: başarılı tarama zamanı ölçümde görünür, hatalı tarama ilerletmez', async () => {
    const son = async () => (await billingSweepAt.get()).values[0]!.value;
    billingSweepAt.set(1);
    vi.spyOn(u.h.db, 'execute').mockRejectedValueOnce(new Error('veritabanı yok'));
    await expect(d.billing.sweep()).rejects.toThrow();
    expect(await son()).toBe(1);
    await d.billing.sweep();
    expect(await son()).toBeGreaterThan(Date.now() / 1000 - 60);
  });
});
