import { randomBytes } from 'node:crypto';

import type { LoggerService } from '@nestjs/common';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { catalogs } from '@yanimda/messages';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { FieldCipher } from '../../src/common/field-cipher';
import { configureHttpSecurity } from '../../src/common/http-security';
import { configureServerTimeouts } from '../../src/common/http-server';
import { ProblemFilter } from '../../src/common/problem.filter';
import { BillingController } from '../../src/modules/billing/billing.controller';
import { type BillingConfig, BillingService } from '../../src/modules/billing/billing.service';
import { FakeConsumerAccounts } from '../../src/modules/billing/consumer-accounts';
import { ContactNoticeService } from '../../src/modules/billing/contact-notice.service';
import { legalTexts } from '../../src/modules/billing/legal-texts';
import { MemberSignupService } from '../../src/modules/billing/member-signup.service';
import { FakePaymentProvider } from '../../src/modules/billing/providers/fake';
import { IyzicoProvider, iyzicoWebhookSignature } from '../../src/modules/billing/providers/iyzico';
import type { PaymentProvider } from '../../src/modules/billing/providers/provider';
import { registryOf } from '../../src/modules/billing/providers/registry';
import { StripeProvider, stripeSignature } from '../../src/modules/billing/providers/stripe';
import { issueSignupToken } from '../../src/modules/billing/signup-token';
import type { Actor } from '../../src/modules/profile/contacts';
import { ProfileService } from '../../src/modules/profile/profile.service';
import { REDIS } from '../../src/modules/signal/idempotency.store';
import { createHarness, type Harness } from '../support/harness';

/** S-C-001…017: web kaydı, telefon doğrulama ve ilk ödeme. Uçlar gerçek denetleyiciyle HTTP üzerinden çağrılır. */
const DAY = 86_400_000;
const SIGNUP_SECRET = 'signup-secret-0123456789abcdef0123456789';
const STRIPE = { secretKey: 'sk_test_x', webhookSecret: 'whsec_test' };
const IYZ = { apiKey: 'sandbox-key', secretKey: 'sandbox-secret', merchantId: '1234' };
const legal = legalTexts({}, 'taslak-1');
const PAY = { consents: { precontractHash: legal.precontract.hash, contractHash: legal.contract.hash } };

type Sms = { name: string; sendSms(to: string, body: string): Promise<{ providerId: string }> };
type Json = Record<string, never> & Record<string, unknown>;

let h: Harness;
let billing: BillingService;
let accounts: FakeConsumerAccounts;
let fake: FakePaymentProvider;
let sms: { to: string; body: string }[];
const logs: string[] = [];
const urls: Record<string, string> = {};
const closers: (() => Promise<unknown>)[] = [];

const cfg = (): BillingConfig => ({
  signupSecret: SIGNUP_SECRET,
  webBase: 'http://web',
  apiBase: 'http://api',
  kvkkNoticeVersion: 'taslak-1',
  exposeDevCode: true,
  env: { STRIPE_PRICE_STANDARD: 'price_std', SIGNUP_COUNTRIES: 'TR,US' },
  sweepMs: 0,
});
const workingSms: Sms = {
  name: 'fake',
  sendSms: async (to, body) => (sms.push({ to, body }), { providerId: 'sms-1' }),
};
const build = (smsProvider: Sms | null = workingSms, tr: PaymentProvider = fake) =>
  new BillingService(
    h.db,
    h.outbox,
    h.redis as never,
    new ProfileService(h.db, new FieldCipher(`k1:${randomBytes(32).toString('base64')}`)),
    accounts,
    registryOf({ TR: tr, US: new StripeProvider(STRIPE) }),
    cfg(),
    smsProvider as never,
  );

beforeAll(async () => {
  h = await createHarness();
  // Denetleyici o anki `billing`i çağırır (her testte yeniden kurulur).
  const live = Object.fromEntries(
    (
      ['plans', 'signup', 'resendPhoneCode', 'verifyPhone', 'checkoutWithToken', 'statusWithToken', 'fakePay'] as const
    ).map((m) => [m, (...a: unknown[]) => (billing[m] as (...x: unknown[]) => unknown).apply(billing, a)]),
  );
  @Module({
    controllers: [BillingController],
    providers: [
      { provide: BillingService, useValue: live },
      { provide: MemberSignupService, useValue: {} },
      { provide: ContactNoticeService, useValue: {} },
      { provide: REDIS, useValue: h.redis },
    ],
  })
  class SignupModule {}
  const push = (...a: unknown[]) => void logs.push(a.map(String).join(' '));
  const logger: LoggerService = { log: push, warn: push, error: push };
  for (const hops of ['0', '1']) {
    const app = await NestFactory.create(SignupModule, { logger, rawBody: true });
    configureHttpSecurity(app, { TRUST_PROXY: hops });
    app.setGlobalPrefix('v1');
    app.useGlobalFilters(new ProblemFilter());
    configureServerTimeouts(app.getHttpServer(), {}); // main.ts ile aynı: 5 sn boşta kapanan bağlantı ECONNRESET verir (S-B-001)
    await app.listen(0, '127.0.0.1');
    urls[hops] = `${await app.getUrl()}/v1`.replace('[::1]', '127.0.0.1');
    closers.push(() => app.close());
  }
});
beforeEach(async () => {
  await h.reset();
  sms = [];
  logs.length = 0;
  accounts = new FakeConsumerAccounts();
  fake = new FakePaymentProvider('http://web');
  billing = build();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});
afterAll(async () => {
  for (const c of closers) await c();
  await h.close();
});

const call = async (
  method: 'GET' | 'POST',
  path: string,
  o: { body?: unknown; token?: string; ip?: string; hops?: string } = {},
) => {
  const r = await fetch(`${urls[o.hops ?? '0']}${path}`, {
    method,
    headers: {
      ...(method === 'POST' ? { 'content-type': 'application/json' } : {}),
      ...(o.token !== undefined ? { 'x-signup-token': o.token } : {}),
      ...(o.ip ? { 'x-forwarded-for': o.ip } : {}),
    },
    ...(method === 'POST' ? { body: JSON.stringify(o.body ?? {}) } : {}),
  });
  const text = await r.text();
  return { status: r.status, body: (text ? JSON.parse(text) : {}) as Json, retryAfter: r.headers.get('retry-after') };
};
let seq = 0;
const account = (over: Record<string, unknown> = {}) => ({
  firstName: 'Ayşe',
  lastName: 'Yılmaz',
  email: `aile${++seq}@example.com`,
  phone: '+905321234567',
  ...over,
});
const body = (over: Record<string, unknown> = {}) => ({
  plan: 'STANDARD',
  country: 'TR',
  account: account(),
  protectedPerson: { displayName: 'Fatma Hanım' },
  consents: { kvkkNoticeVersion: 'taslak-1', explicitConsent: true },
  ...over,
});
interface Signup {
  subscriptionId: string;
  protectedPersonId: string;
  signupToken: string;
  trialEndsAt: string;
  phoneVerification: string;
  devCode: string;
}
const signup = async (over: Record<string, unknown> = {}) => {
  const r = await call('POST', '/signup', { body: body(over) });
  expect(r.status).toBe(201);
  return r.body as unknown as Signup;
};
const verify = (s: Signup, code: unknown, token = s.signupToken) =>
  call('POST', `/signup/${s.subscriptionId}/phone/verify`, { body: code === undefined ? {} : { code }, token });
const resend = (s: Signup, token = s.signupToken) => call('POST', `/signup/${s.subscriptionId}/phone/code`, { token });
const subOf = async (s: Signup) =>
  (await call('GET', `/signup/${s.subscriptionId}/subscription`, { token: s.signupToken })).body;
const wrongOf = (s: { devCode: string }) => (s.devCode === '000000' ? '000001' : '000000');
const count = async (table: string) => (await h.rows(`SELECT 1 FROM ${table}`)).length;
const errorOf = (p: Promise<unknown>) =>
  p.then(
    () => ({ status: 200, code: null }),
    (e: { getStatus?: () => number; getResponse?: () => { code?: string } }) => ({
      status: e.getStatus?.() ?? 500,
      code: e.getResponse?.().code ?? null,
    }),
  );
const ownerOf = async (s: Signup): Promise<Actor> => ({
  kind: 'FAMILY',
  id: (
    await h.rows<{ subject: string }>('SELECT subject FROM profile.family_member WHERE protected_person_id = $1', [
      s.protectedPersonId,
    ])
  )[0]!.subject,
});

describe('S-C-001 kayıt', () => {
  it.each([
    ['STANDARD', 'TR'],
    ['STANDARD_YEARLY', 'TR'],
    ['STANDARD', 'US'],
    ['STANDARD_YEARLY', 'US'],
  ])('S-C-001: %s, %s → hesap, kişi ve 30 gün koruma', async (plan, country) => {
    const plans = await call('GET', `/plans?country=${country}`);
    expect(plans.body).toMatchObject({ country, trialDays: 30 });
    expect((plans.body.plans as { code: string }[]).map((p) => p.code)).toContain(plan);
    const s = await signup({
      plan,
      country,
      consents: { kvkkNoticeVersion: plans.body.kvkkNoticeVersion, explicitConsent: true },
    });
    expect(s).toMatchObject({ phoneVerification: 'SENT', devCode: expect.stringMatching(/^\d{6}$/) });
    expect(Math.abs(new Date(s.trialEndsAt).getTime() - Date.now() - 30 * DAY)).toBeLessThan(60_000);
    expect(await subOf(s)).toMatchObject({ status: 'TRIAL', protectionActive: true });
    expect(await h.rows('SELECT plan, country_code FROM profile.subscription')).toEqual([
      { plan, country_code: country },
    ]);
    expect(sms).toEqual([{ to: '+905321234567', body: expect.stringContaining(s.devCode) }]);
  });
});

describe('S-C-002 rıza', () => {
  it.each([
    ['rıza false', { explicitConsent: false }, 'F-ERR-EXPLICIT-CONSENT'],
    ['rıza null', { explicitConsent: null }, 'F-ERR-EXPLICIT-CONSENT'],
    ['rıza "true" metni', { explicitConsent: 'true' }, 'F-ERR-EXPLICIT-CONSENT'],
    ['rıza yok', { explicitConsent: undefined }, 'F-ERR-EXPLICIT-CONSENT'],
    ['eski aydınlatma sürümü', { kvkkNoticeVersion: 'eski' }, 'F-ERR-KVKK-VERSION'],
    ['sürüm boş', { kvkkNoticeVersion: '' }, 'F-ERR-KVKK-VERSION'],
  ])('S-C-002: %s → 400, hesap ve abonelik yok', async (_n, over, code) => {
    const b = body({ consents: { kvkkNoticeVersion: 'taslak-1', explicitConsent: true, ...over } });
    expect((await call('POST', '/signup', { body: b })).status).toBe(400);
    expect(await errorOf(billing.signup(b, 'ip'))).toEqual({ status: 400, code });
    expect([await count('profile.subscription'), await count('profile.protected_person'), accounts.users.size]).toEqual(
      [0, 0, 0],
    );
  });
});

describe('S-C-003 aynı e-posta', () => {
  it.each([
    ['aynı', 'aile@example.com'],
    ['büyük harf', 'AILE@EXAMPLE.COM'],
    ['baş / son boşluk', '  aile@example.com '],
  ])('S-C-003: %s → 409, yeni kişi / abonelik yok', async (_n, email) => {
    await signup({ account: account({ email: 'aile@example.com' }) });
    const r = await call('POST', '/signup', { body: body({ account: account({ email }) }) });
    expect(r).toMatchObject({ status: 409, body: { code: 'F-WEB-ERROR-EMAIL-TAKEN' } });
    expect([await count('profile.subscription'), await count('profile.protected_person')]).toEqual([1, 1]);
    expect(sms).toHaveLength(1);
  });
});

describe('S-C-004 telefon biçimi', () => {
  it.each([
    ['7 hane', '+9053212', null],
    ['15 hane', '+905321234567890', null],
    ['6 hane', '+905321', 'A-ERR-FIELD-E164'],
    ['16 hane (17 karakter)', '+9053212345678901', 'A-ERR-FIELD-INVALID'],
    ['ulusal biçim', '05321234567', 'A-ERR-FIELD-E164'],
    ['+0 ile', '+05321234567', 'A-ERR-FIELD-E164'],
    ['harfli', '+90532abc4567', 'A-ERR-FIELD-E164'],
    ['boş', '', 'A-ERR-FIELD-INVALID'],
  ])('S-C-004: %s', async (_n, phone, code) => {
    const b = body({ account: account({ phone }) });
    expect((await call('POST', '/signup', { body: b })).status).toBe(code ? 400 : 201);
    if (code) expect(await errorOf(billing.signup(b, 'ip'))).toEqual({ status: 400, code });
    expect(sms.map((x) => x.to)).toEqual(code ? [] : [phone]);
    expect(await count('profile.subscription')).toBe(code ? 0 : 1);
  });
});

describe('S-C-005 kötü niyetli metin', () => {
  const TEXTS = {
    HTML: '<script>alert(1)</script>',
    SQL: "'; DROP TABLE profile.subscription;--",
    emoji: '👵🏽 Fatma',
    boşluk: '   ',
  };
  it.each(
    (['displayName', 'firstName', 'lastName'] as const).flatMap((f) =>
      (Object.keys(TEXTS) as (keyof typeof TEXTS)[]).map((k) => [f, k] as const),
    ),
  )('S-C-005: %s = %s → düz metin saklanır (boşluk 400), log temiz', async (field, kind) => {
    const value = TEXTS[kind];
    const acc = account(field === 'displayName' ? {} : { [field]: value });
    const b = body({ account: acc, ...(field === 'displayName' ? { protectedPerson: { displayName: value } } : {}) });
    const r = await call('POST', '/signup', { body: b });
    expect(r.status).toBe(kind === 'boşluk' ? 400 : 201);
    expect(await count('profile.subscription')).toBe(kind === 'boşluk' ? 0 : 1);
    if (kind !== 'boşluk') {
      const [p] = await h.rows<{ display_name: string }>('SELECT display_name FROM profile.protected_person');
      const [u] = [...accounts.users.values()];
      expect(field === 'displayName' ? p!.display_name : u![field]).toBe(value);
      expect(logs.join('\n')).toContain(r.body.subscriptionId as string);
    }
    const all = logs.join('\n');
    for (const secret of [value.trim() || 'Fatma Hanım', acc.email, acc.phone, acc.phone.slice(3)])
      expect(all).not.toContain(secret);
  });

  it.each([
    ['HTML', '<script>alert(1)</script>@example.com', 201],
    ['SQL', "'; DROP TABLE x;--@example.com", 400],
    ['emoji', '👵🏽@example.com', 201],
    ['boşluk', '   ', 400],
  ])('S-C-005: email = %s', async (_n, email, status) => {
    const r = await call('POST', '/signup', { body: body({ account: account({ email }) }) });
    expect(r.status).toBe(status);
    expect([...accounts.users.values()].map((u) => u.email)).toEqual(status === 201 ? [email] : []);
    expect(await count('profile.subscription')).toBe(status === 201 ? 1 : 0);
    expect(logs.join('\n')).not.toContain(email.trim() || '@example.com');
  });

  it.each([
    ['displayName', 100, 201],
    ['displayName', 101, 400],
    ['firstName', 60, 201],
    ['firstName', 61, 400],
    ['lastName', 61, 400],
  ])('S-C-005: %s %s karakter → %s', async (field, n, status) => {
    const v = 'ğ'.repeat(n);
    const b = body(
      field === 'displayName' ? { protectedPerson: { displayName: v } } : { account: account({ [field]: v }) },
    );
    expect((await call('POST', '/signup', { body: b })).status).toBe(status);
    if (status === 400)
      expect(await errorOf(billing.signup(b, 'ip'))).toEqual({ status: 400, code: 'A-ERR-FIELD-INVALID' });
  });
});

describe('S-C-006 kayıt hız sınırı', () => {
  const send = (over: { ip?: string; hops?: string; body?: unknown } = {}) =>
    call('POST', '/signup', { body: body(), ...over });

  it('S-C-006: aynı IP 10 kayıt → 201, 11. → 429 + Retry-After; yeni hesap yok', async () => {
    for (let i = 0; i < 10; i++) expect((await send()).status).toBe(201);
    const r = await send();
    expect(r).toMatchObject({ status: 429, body: { code: 'A-ERR-RATE-LIMIT' } });
    expect(Number(r.retryAfter)).toBeGreaterThan(3500);
    expect(Number(r.retryAfter)).toBeLessThanOrEqual(3600);
    expect(accounts.users.size).toBe(10);
  });

  it('S-C-006: geçersiz gövdeli istekler de sayılır', async () => {
    for (let i = 0; i < 10; i++) expect((await send({ body: { plan: 'YOK' } })).status).toBe(400);
    expect((await send()).status).toBe(429);
  });

  it('S-C-006: RATE_LIMIT=off iken servisin kendi sayacı tutar', async () => {
    vi.stubEnv('RATE_LIMIT', 'off');
    for (let i = 0; i < 10; i++) expect((await send()).status).toBe(201);
    expect(await send()).toMatchObject({ status: 429, body: { code: 'F-WEB-ERROR-TOO-MANY' } });
  });

  // TRUST_PROXY=0: X-Forwarded-For'a güvenilmez (sahte başlıkla sınır aşılamaz); vekil arkasında herkes tek IP sayılır.
  it('S-C-006: TRUST_PROXY=0 → farklı X-Forwarded-For sınırı aşamaz', async () => {
    for (let i = 0; i < 10; i++) expect((await send({ ip: `203.0.113.${i}` })).status).toBe(201);
    expect((await send({ ip: '203.0.113.99' })).status).toBe(429);
  });

  it('S-C-006: TRUST_PROXY=1 → her istemci ayrı sayılır; istemcinin eklediği sahte adres işe yaramaz', async () => {
    for (let i = 0; i < 10; i++) expect((await send({ hops: '1', ip: `10.9.9.${i}, 203.0.113.1` })).status).toBe(201);
    expect((await send({ hops: '1', ip: '10.9.9.99, 203.0.113.1' })).status).toBe(429);
    expect((await send({ hops: '1', ip: '203.0.113.2' })).status).toBe(201);
  });
});

describe('S-C-007 SMS sağlayıcısı kesik', () => {
  const down: Record<string, Sms | null> = {
    'CPaaS yok': null,
    'sendSms hata fırlatır': { name: 'x', sendSms: () => Promise.reject(new Error('ECONNRESET +905321234567')) },
  };
  it.each(Object.keys(down))('S-C-007: %s → kayıt 201 UNAVAILABLE, koruma açık, ödeme 409', async (k) => {
    billing = build(down[k]);
    const s = await signup();
    expect(s.phoneVerification).toBe('UNAVAILABLE');
    expect(s.devCode).toBeUndefined();
    expect(await subOf(s)).toMatchObject({ status: 'TRIAL', protectionActive: true });
    const c = await call('POST', `/signup/${s.subscriptionId}/checkout`, { body: PAY, token: s.signupToken });
    expect(c).toMatchObject({ status: 409, body: { code: 'F-ERR-PHONE-NOT-VERIFIED' } });
    expect(logs.join('\n')).not.toMatch(/5321234567|example\.com/);
  });

  it.each(Object.keys(down))('S-C-007: %s → yeniden gönder anlaşılır 503 olmalı', async (k) => {
    billing = build(down[k]);
    const s = await signup();
    const r = await resend(s);
    expect(r.status).toBe(503);
    expect(catalogs.tr[r.body.code as string]).toBeDefined();
  });

  it('S-C-007: gitmeyen SMS gönderim hakkını tüketmemeli', async () => {
    billing = build(down['sendSms hata fırlatır']);
    const s = await signup();
    // Uç sınırı (saatte 5) ayrı: burada yalnız servisin sayacı.
    for (let i = 0; i < 4; i++) await errorOf(billing.resendPhoneCode(s.subscriptionId, s.signupToken));
    billing = build();
    expect(await errorOf(billing.resendPhoneCode(s.subscriptionId, s.signupToken))).toMatchObject({ status: 200 });
  });

  it('S-C-007: kesintide art arda 10 deneme ucu kilitlemez; sağlayıcı dönünce saatte 5 SMS sınırı aynen sürer', async () => {
    billing = build(down['sendSms hata fırlatır']);
    const s = await signup();
    for (let i = 0; i < 10; i++)
      expect(await resend(s)).toMatchObject({ status: 503, body: { code: 'F-ERR-SMS-DOWN' } });
    billing = build();
    const r = [];
    for (let i = 0; i < 6; i++) r.push((await resend(s)).status);
    expect(r).toEqual([200, 200, 200, 200, 200, 429]);
  });
});

describe('S-C-008…015 telefon kodu', () => {
  it('S-C-008: doğru kod 200; aynı kod ikinci kez 410', async () => {
    const s = await signup();
    expect(await verify(s, s.devCode)).toMatchObject({ status: 200, body: { phoneVerified: true } });
    expect([...accounts.users.values()][0]!.phoneVerified).toBe(true);
    expect(await verify(s, s.devCode)).toMatchObject({ status: 410, body: { code: 'F-ERR-CODE-EXPIRED' } });
    expect([...accounts.users.values()][0]!.phoneVerified).toBe(true);
  });

  it('S-C-008: aynı kod eşzamanlı iki kez → en az biri doğrular, ikisi de 500 değil', async () => {
    const s = await signup();
    const r = (await Promise.all([verify(s, s.devCode), verify(s, s.devCode)])).map((x) => x.status);
    expect(r).toContain(200);
    expect(r.every((x) => x === 200 || x === 410)).toBe(true);
    expect([...accounts.users.values()][0]!.phoneVerified).toBe(true);
  });

  it.each([
    [4, 200],
    [5, 410],
    [6, 410],
  ])('S-C-009: %s hatalı denemeden sonra doğru kod → %s', async (n, status) => {
    const s = await signup();
    for (let i = 1; i <= n; i++)
      expect(await verify(s, wrongOf(s))).toMatchObject(
        i <= 5
          ? { status: 400, body: { code: 'F-ERR-CODE-WRONG' } }
          : { status: 410, body: { code: 'F-ERR-CODE-EXPIRED' } },
      );
    expect((await verify(s, s.devCode)).status).toBe(status);
    expect([...accounts.users.values()][0]!.phoneVerified).toBe(status === 200);
    if (status === 200) return;
    // Yeni kod istenince sayaç sıfırlanır.
    const again = await resend(s);
    expect((await verify(s, again.body.devCode)).status).toBe(200);
  });

  it('S-C-009: saatte 10 doğrulama isteği; 11. → 429 + Retry-After', async () => {
    const s = await signup();
    for (let i = 0; i < 10; i++) expect([400, 410]).toContain((await verify(s, wrongOf(s))).status);
    const r = await verify(s, s.devCode);
    expect(r).toMatchObject({ status: 429, body: { code: 'A-ERR-RATE-LIMIT' } });
    expect(Number(r.retryAfter)).toBeGreaterThan(0);
  });

  it.each([
    [599, 200],
    [600, 410],
    [601, 410],
  ])('S-C-010: %s sn sonra doğru kod → %s', async (sec, status) => {
    const t0 = new Date();
    vi.useFakeTimers({ toFake: ['Date'], now: t0 });
    const s = await signup();
    vi.setSystemTime(new Date(t0.getTime() + sec * 1000));
    const r = await verify(s, s.devCode);
    expect(r.status).toBe(status);
    if (status === 410) expect(r.body.code).toBe('F-ERR-CODE-EXPIRED');
  });

  // Belge "saatte 5" der; kayıttaki ilk SMS de sayılır: saatte toplam 5 SMS, yani 4 yeniden gönderim.
  it.each([4, 5, 6])('S-C-011: %s kez yeniden gönder → saatte en çok 5 SMS', async (n) => {
    const s = await signup();
    const r = [];
    for (let i = 0; i < n; i++) r.push(await resend(s));
    expect(r.map((x) => x.status)).toEqual(r.map((_, i) => (i < 4 ? 200 : 429)));
    expect(sms).toHaveLength(5);
    if (n === 5) expect(r[4]!.body.code).toBe('F-WEB-ERROR-TOO-MANY');
    // Eski kod geçmez, son gönderilen geçer.
    const last = r[3]!.body.devCode as string;
    if (last !== s.devCode) expect((await verify(s, s.devCode)).status).toBe(400);
    expect((await verify(s, last)).status).toBe(200);
  });

  it.each(['başka abonelik', 'bozuk imza', 'yok', 'boş', '2 saat + 1 sn eski'])(
    "S-C-012: token %s → bütün kayıt uçları 403, B'nin durumu sızmaz",
    async (kind) => {
      const a = await signup();
      const b = await signup();
      const good = b.signupToken;
      const token = {
        'başka abonelik': a.signupToken,
        'bozuk imza': good.slice(0, -2) + (good.endsWith('AA') ? 'BB' : 'AA'),
        yok: undefined,
        boş: '',
        '2 saat + 1 sn eski': issueSignupToken(SIGNUP_SECRET, b.subscriptionId, new Date(Date.now() - 7_201_000)).token,
      }[kind];
      const base = `/signup/${b.subscriptionId}`;
      const out = [
        await call('GET', `${base}/subscription`, { token }),
        await call('POST', `${base}/phone/code`, { token }),
        await call('POST', `${base}/phone/verify`, { token, body: { code: b.devCode } }),
        await call('POST', `${base}/checkout`, { token, body: PAY }),
      ];
      for (const r of out) {
        expect(r).toMatchObject({ status: 403, body: { code: 'F-ERR-SIGNUP-SESSION' } });
        expect(JSON.stringify(r.body)).not.toMatch(/TRIAL|trialEndsAt|Fatma/);
      }
      expect(sms).toHaveLength(2);
      expect([...accounts.users.values()].some((u) => u.phoneVerified)).toBe(false);
    },
  );

  // T-107 (kurul): token dolduktan sonra girişli hesap sahibi telefonunu doğrular ve öder; eskiden ödeme çıkmazıydı.
  it.each([
    ['1 sa 59 dk', 119, true],
    ['2 sa 1 dk', 121, false],
    ['ertesi gün', 24 * 60, false],
  ])('S-C-013: kayıttan %s sonra', async (_n, min, tokenOk) => {
    const s = await signup();
    const token = issueSignupToken(SIGNUP_SECRET, s.subscriptionId, new Date(Date.now() - min * 60_000)).token;
    expect((await resend(s, token)).status).toBe(tokenOk ? 200 : 403);
    if (tokenOk) {
      const code = /\d{6}/.exec(sms.at(-1)!.body)![0];
      expect((await verify(s, code, token)).status).toBe(200);
      return;
    }
    expect((await verify(s, s.devCode, token)).status).toBe(403);
    const owner = await ownerOf(s);
    expect(await errorOf(billing.checkoutForPerson(owner, s.protectedPersonId, PAY))).toEqual({
      status: 409,
      code: 'F-ERR-PHONE-NOT-VERIFIED',
    });
    const sent = await billing.sendPhoneCodeForPerson(owner, s.protectedPersonId);
    expect(
      (await errorOf(billing.verifyPhoneForPerson({ kind: 'FAMILY', id: 'yabancı' }, s.protectedPersonId, {}))).status,
    ).toBe(404);
    await billing.verifyPhoneForPerson(owner, s.protectedPersonId, { code: sent.devCode });
    const c = await billing.checkoutForPerson(owner, s.protectedPersonId, PAY);
    await billing.fakePay(c.checkoutRef, {});
    expect(await billing.view(s.subscriptionId)).toMatchObject({ status: 'ACTIVE', protectionActive: true });
  });

  it.each([
    ['5 hane', '12345'],
    ['7 hane', '1234567'],
    ['harf', 'abcdef'],
    ['sayı tipi', 123456],
    ['boş metin', ''],
    ['alan yok', undefined],
    ['null', null],
  ])('S-C-014: kod %s → 400, hatalı deneme sayacı artmaz', async (_n, code) => {
    const s = await signup();
    for (let i = 0; i < 6; i++) expect((await verify(s, code)).status).toBe(400);
    expect(await errorOf(billing.verifyPhone(s.subscriptionId, s.signupToken, { code }))).toEqual({
      status: 400,
      code: 'F-ERR-CODE-FORMAT',
    });
    expect((await verify(s, s.devCode)).status).toBe(200);
  });

  it('S-C-015: doğrulanmış telefona yeniden kod → 409, SMS gitmez', async () => {
    const s = await signup();
    await verify(s, s.devCode);
    expect(await resend(s)).toMatchObject({ status: 409, body: { code: 'F-ERR-PHONE-ALREADY-VERIFIED' } });
    expect(await errorOf(billing.sendPhoneCodeForPerson(await ownerOf(s), s.protectedPersonId))).toEqual({
      status: 409,
      code: 'F-ERR-PHONE-ALREADY-VERIFIED',
    });
    expect(sms).toHaveLength(1);
  });
});

describe('S-C-016 sahte ödeme', () => {
  it.each([
    ['STANDARD', 30],
    ['STANDARD_YEARLY', 365],
  ])('S-C-016: %s → ACTIVE, dönem sonu %s gün', async (plan, days) => {
    const s = await signup({ plan });
    await verify(s, s.devCode);
    const c = await call('POST', `/signup/${s.subscriptionId}/checkout`, { body: PAY, token: s.signupToken });
    expect(c).toMatchObject({ status: 200, body: { kind: 'redirect' } });
    const pay = () => call('POST', `/payments/fake/${c.body.checkoutRef}/pay`, { body: { outcome: 'success' } });
    expect(await pay()).toMatchObject({ status: 200, body: { received: true, duplicate: false, outcome: 'applied' } });
    const v = await subOf(s);
    expect(v).toMatchObject({ status: 'ACTIVE', protectionActive: true, paymentMethodOnFile: true });
    expect(Math.abs(new Date(v.until as string).getTime() - Date.now() - days * DAY)).toBeLessThan(60_000);
    expect(await pay()).toMatchObject({ status: 200, body: { duplicate: true } }); // çift tık ikinci dönem açmaz
    expect((await subOf(s)).until).toBe(v.until);
  });
});

describe('S-C-017 denemede kart reddi', () => {
  /** Sağlayıcının imzalı ret bildirimi. */
  const decline = async (provider: string, s: { subscriptionId: string }) => {
    if (provider === 'FAKE')
      return billing.webhook(
        fake.webhook({
          id: 'evt_f',
          type: 'payment.failed',
          created: Date.now(),
          subscriptionId: s.subscriptionId,
        }),
      );
    if (provider === 'STRIPE') {
      const sec = Math.floor(Date.now() / 1000);
      const raw = JSON.stringify({
        id: 'evt_s',
        type: 'invoice.payment_failed',
        created: sec,
        data: {
          object: {
            customer: 'cus_1',
            parent: {
              subscription_details: { subscription: 'sub_1', metadata: { subscriptionId: s.subscriptionId } },
            },
          },
        },
      });
      return billing.webhook({
        rawBody: Buffer.from(raw),
        headers: { 'stripe-signature': stripeSignature(STRIPE.webhookSecret, raw, sec) },
      });
    }
    await h.pg.query(
      "UPDATE profile.subscription SET provider = 'IYZICO', provider_subscription_ref = 'isub-1' WHERE id = $1",
      [s.subscriptionId],
    );
    const b = {
      merchantId: IYZ.merchantId,
      iyziEventType: 'subscription.order.failure',
      iyziEventTime: Date.now(),
      subscriptionReferenceCode: 'isub-1',
      orderReferenceCode: 'ord-1',
      customerReferenceCode: 'cus-1',
    };
    return billing.webhook({
      rawBody: Buffer.from(JSON.stringify(b)),
      headers: { 'x-iyz-signature-v3': iyzicoWebhookSignature(IYZ, b) },
    });
  };

  // T-107 (kurul): denemede ret denemeyi kısaltmaz; eskiden koruma 7 güne iniyordu.
  it.each((['FAKE', 'STRIPE', 'IYZICO'] as const).flatMap((p) => [1, 15, 29].map((d) => [p, d] as const)))(
    'S-C-017: %s, denemenin %s. günü → durum TRIAL, bitiş değişmez',
    async (provider, day) => {
      if (provider === 'IYZICO') billing = build(workingSms, new IyzicoProvider(IYZ));
      const started = new Date(Date.now() - day * DAY);
      const s = await billing.signup(body({ country: provider === 'STRIPE' ? 'US' : 'TR' }), 'ip', started);
      expect(await decline(provider, s)).toMatchObject({ duplicate: false, outcome: 'applied' });
      const v = await billing.view(s.subscriptionId);
      expect(v).toMatchObject({ status: 'TRIAL', effectiveStatus: 'TRIAL', protectionActive: true });
      expect(new Date(v.until!).getTime()).toBe(started.getTime() + 30 * DAY);
      // Deneme bittikten sonra 7 gün bekleme de aynen verilir.
      const after = new Date(started.getTime() + 36 * DAY);
      await billing.sweep(after);
      expect(await billing.view(s.subscriptionId, after)).toMatchObject({ protectionActive: true });
      const codes = await h.rows<{ code: string }>(
        "SELECT envelope->'payload'->>'code' AS code FROM event.outbox WHERE topic = 'notify.requested'",
      );
      expect(codes.map((c) => c.code)).not.toContain('F-SUB-SUSPENDED');
    },
  );

  it('S-C-017: ret ardından aynı denemede başarılı ödeme → ACTIVE', async () => {
    const s = await signup();
    await verify(s, s.devCode);
    const c = await billing.checkoutWithToken(s.subscriptionId, s.signupToken, PAY);
    const pay = (outcome: string) => call('POST', `/payments/fake/${c.checkoutRef}/pay`, { body: { outcome } });
    expect(await pay('fail')).toMatchObject({ status: 200, body: { outcome: 'applied' } });
    expect(await subOf(s)).toMatchObject({ status: 'TRIAL', until: s.trialEndsAt });
    expect(await pay('success')).toMatchObject({ body: { outcome: 'applied' } });
    expect(await subOf(s)).toMatchObject({ status: 'ACTIVE', protectionActive: true });
  });
});
