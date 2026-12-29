import { createHash, randomBytes, randomUUID } from 'node:crypto';

import { t } from '@yanimda/messages';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { FieldCipher } from '../src/common/field-cipher';
import { type BillingConfig, BillingService } from '../src/modules/billing/billing.service';
import { FakeConsumerAccounts, KeycloakConsumerAccounts } from '../src/modules/billing/consumer-accounts';
import { legalTexts } from '../src/modules/billing/legal-texts';
import {
  dueReminder,
  effective,
  GRACE_DAYS,
  onAlarmClosed,
  onPaymentEvent,
  onSweep,
  type PaymentEvent,
  type SubscriptionFacts,
  TRIAL_DAYS,
  TRIAL_HOLDING_TYPES,
} from '../src/modules/billing/lifecycle';
import { FakePaymentProvider } from '../src/modules/billing/providers/fake';
import { iyzicoAuth, IyzicoProvider, iyzicoWebhookSignature } from '../src/modules/billing/providers/iyzico';
import { SignatureError } from '../src/modules/billing/providers/provider';
import { registryOf } from '../src/modules/billing/providers/registry';
import { StripeProvider, stripeSignature } from '../src/modules/billing/providers/stripe';
import { issueSignupToken, verifySignupToken } from '../src/modules/billing/signup-token';
import { EnrollmentService } from '../src/modules/device/enrollment.service';
import { ProtectionService } from '../src/modules/event/protection.service';
import { loadRulePack, staticRules } from '../src/modules/event/rules.loader';
import type { Actor } from '../src/modules/profile/contacts';
import { ProfileService } from '../src/modules/profile/profile.service';
import { createHarness, type Harness } from './support/harness';

/**
 * T-060 (C-01) web abonelik. Kabul:
 *  - sandbox ödeme → ACTIVE (sahte sağlayıcı ve imzalı Stripe olayıyla; gerçek sandbox hesabı yok)
 *  - webhook tekrarları idempotent (tek kayıt, tek denetim, tek bildirim)
 *  - iptal → CANCELED ve koruma kapanır (cihaz config protectionActive=false)
 * Ek: deneme operatöre ulaşan ilk olay / 30 gün; ödeme bekliyor 7 gün koruma; askıda F-SUB-SUSPENDED ve cihaz metni.
 * T-107: iptal dönem sonunda, geri alma, yeniden başlatma, iki sekmede ödeme, gecikmiş ve kaçan bildirimler.
 */
const DAY = 86_400_000;
const T0 = new Date('2026-11-01T09:00:00Z');
const KEYS = `k1:${randomBytes(32).toString('base64')}`;
const SECRET = 'test-device-secret-0123456789abcdef';
const SIGNUP_SECRET = 'signup-secret-0123456789abcdef0123456789';
const STRIPE = { secretKey: 'sk_test_x', webhookSecret: 'whsec_test' };
const IYZ = { apiKey: 'sandbox-key', secretKey: 'sandbox-secret', merchantId: '1234' };

const facts = (f: Partial<SubscriptionFacts> = {}): SubscriptionFacts => ({
  status: 'TRIAL',
  startedAt: T0,
  trialEndsAt: new Date(T0.getTime() + 30 * DAY),
  pastDueSince: null,
  graceUntil: null,
  suspendedAt: null,
  renewsAt: null,
  lastProviderEventAt: null,
  ...f,
});
const pev = (type: PaymentEvent['type'], at: Date, extra: Partial<PaymentEvent> = {}): PaymentEvent => ({
  provider: 'FAKE',
  eventId: `e-${type}-${at.getTime()}`,
  type,
  occurredAt: at,
  rawType: type.toLowerCase(),
  ...extra,
});
const plus = (d: number, base = T0) => new Date(base.getTime() + d * DAY);

describe('yaşam döngüsü (saf)', () => {
  it('deneme: 30 gün koruma, sonra tarama PAST_DUE yazana dek ödeme bekliyor; bildirimsiz askı yok', () => {
    const f = facts({ trialEndsAt: null });
    expect(effective(f, plus(29))).toMatchObject({ status: 'TRIAL', protectionActive: true });
    expect(effective(f, plus(31))).toMatchObject({ status: 'PAYMENT_PENDING', protectionActive: true });
    expect(effective(f, plus(38))).toMatchObject({ status: 'PAYMENT_PENDING', protectionActive: true });
    const pd = { ...f, ...onSweep('s', f, plus(38))!.patch } as SubscriptionFacts;
    expect(effective(pd, plus(44))).toMatchObject({ status: 'PAYMENT_PENDING', protectionActive: true });
    expect(effective(pd, plus(45))).toMatchObject({ status: 'SUSPENDED', protectionActive: false });
    expect(effective(null, T0)).toMatchObject({ status: null, protectionActive: true });
  });

  it('hiçbir alarm denemeyi kısaltmaz: ilk gün de, son günlerin öncesinde de bitiş aynı', () => {
    for (const day of [0.1, 3, 15, 27])
      for (const outcome of ['EMERGENCY', 'FALSE_ALARM', 'OK', null])
        expect(onAlarmClosed(facts(), plus(day), outcome)).toBeNull();
    expect(onAlarmClosed(facts({ trialEndsAt: null }), plus(3), 'EMERGENCY')).toBeNull();
  });

  it('son günlerde kapanan alarm bitişi ileri alır: 24 saat (acil durumda 72 saat); yalnız denemede', () => {
    expect(onAlarmClosed(facts(), plus(29.5), 'FALSE_ALARM')).toEqual({
      trialEndsAt: plus(30.5),
      trialEndNoticeAt: plus(30.5),
    });
    expect(onAlarmClosed(facts(), plus(29), 'FALSE_ALARM')).toBeNull(); // tam aynı an: değişiklik yok
    expect(onAlarmClosed(facts(), plus(28), 'EMERGENCY')?.trialEndsAt).toEqual(plus(31));
    expect(onAlarmClosed(facts({ status: 'ACTIVE' }), plus(29.5), null)).toBeNull();
    expect(onAlarmClosed(facts({ cancelAt: plus(29.9) }), plus(29.5), null)).toBeNull();
    // Her hafta düğmeye basmak denemeyi sonsuza uzatmaz.
    expect(onAlarmClosed(facts({ trialEndsAt: plus(32) }), plus(32.5), 'EMERGENCY')?.trialEndsAt).toEqual(plus(33));
    expect(onAlarmClosed(facts({ trialEndsAt: plus(33) }), plus(33), 'EMERGENCY')).toBeNull();
  });

  it('iptal: cancel_at gelene kadar CANCELING ve korumalı; süren olay korumayı açık tutar', () => {
    const f = facts({ status: 'ACTIVE', renewsAt: plus(30), cancelAt: plus(30) });
    expect(effective(f, plus(29))).toEqual({ status: 'CANCELING', protectionActive: true, until: plus(30) });
    expect(effective(f, plus(31))).toMatchObject({ status: 'CANCELED', protectionActive: false });
    expect(effective(f, plus(31), true)).toMatchObject({ protectionActive: true });
    expect(onSweep('s', f, plus(29))).toBeNull();
    expect(onSweep('s', f, plus(30))?.patch).toMatchObject({ status: 'CANCELED', canceledAt: plus(30) });
    // Biz istediğimiz için sağlayıcının "bitti" bildirimi korumayı erken kapatmaz.
    expect(onPaymentEvent('s', f, pev('SUBSCRIPTION_CANCELED', plus(10))).patch.status).toBeUndefined();
  });

  it('süren olay: süresi dolan bekleme korumayı kapatmaz; askıya alınmış olanı geri açmaz (S-C-042)', () => {
    const pd = facts({ status: 'PAST_DUE', pastDueSince: plus(30), graceUntil: plus(37) });
    expect(effective(pd, plus(38))).toMatchObject({ status: 'SUSPENDED', protectionActive: false });
    expect(effective(pd, plus(38), true)).toMatchObject({ status: 'PAYMENT_PENDING', protectionActive: true });
    expect(effective({ ...pd, suspendedAt: plus(37) }, plus(38), true).protectionActive).toBe(false);
  });

  it('denemede kart reddi denemeyi kısaltmaz (S-C-017); gecikmiş ret bildirimi beklemeyi alındığı andan sayar (S-C-024)', () => {
    const t = onPaymentEvent('s', facts(), pev('PAYMENT_FAILED', plus(5)));
    expect(t).toMatchObject({ outcome: 'applied', patch: { lastProviderEventAt: plus(5) } });
    expect(t.patch.status).toBeUndefined();
    expect(t.notify).toBeUndefined();
    const late = onPaymentEvent('s', facts({ status: 'ACTIVE' }), pev('PAYMENT_FAILED', plus(40)), plus(50));
    expect(late.patch).toMatchObject({ status: 'PAST_DUE', pastDueSince: plus(40), graceUntil: plus(57) });
  });

  it('sağlayıcı aboneliği kapatırsa 7 gün bekleme, bildirim ve yeniden ödeme yolu (S-C-059)', () => {
    const t = onPaymentEvent(
      's',
      facts({ status: 'ACTIVE', providerSubscriptionRef: 'sub_1' }),
      pev('SUBSCRIPTION_CANCELED', plus(20), { providerSubscriptionRef: 'sub_1' }),
    );
    expect(t.patch).toMatchObject({ status: 'PAST_DUE', graceUntil: plus(27), providerSubscriptionRef: null });
    expect(t.notify?.code).toBe('F-SUB-PROVIDER-ENDED');
  });

  it('ikinci ödeme sayfası: farklı sağlayıcı aboneliği çift tahsilat; iptalden sonra ödenen de', () => {
    const paid = facts({ status: 'ACTIVE', providerSubscriptionRef: 'sub_1' });
    const second = pev('CHECKOUT_COMPLETED', plus(1), { providerSubscriptionRef: 'sub_2' });
    expect(onPaymentEvent('s', paid, second)).toEqual({ patch: {}, outcome: 'double_charge' });
    expect(onPaymentEvent('s', { ...paid, status: 'CANCELED' }, second).outcome).toBe('double_charge');
    // Eski aboneliğin haberi yenisini bozmaz.
    expect(
      onPaymentEvent('s', paid, pev('PAYMENT_FAILED', plus(2), { providerSubscriptionRef: 'sub_0' })).outcome,
    ).toBe('ignored');
  });

  // Denetim: açık acil olay yüzünden bekleyen iptalden (cancelAt = iptal anı) sonra ödeyen müşterinin iptali düşer.
  // Sağlayıcı kimliği sonuçtan önce bağlanmış olabilir (iyzico önce PENDING okunur; Stripe'ta invoice.paid önce gelir):
  // iptal kalırsa olay kapanınca ödenmiş abonelik CANCELED olur, koruma kapanır.
  it('bekleyen iptalden sonra ödeme: sağlayıcı kimliği önceden bağlı olsa da iptal düşer; etkin abonelikte ileri tarihli iptal kalır', () => {
    const done = pev('CHECKOUT_COMPLETED', plus(6), { providerSubscriptionRef: 'sub_1' });
    const waiting = facts({ providerSubscriptionRef: 'sub_1', cancelAt: plus(5) });
    expect(onPaymentEvent('s', waiting, done).patch).toMatchObject({ status: 'ACTIVE', cancelAt: null });
    expect(onPaymentEvent('s', { ...waiting, status: 'ACTIVE' }, done).patch).toMatchObject({ cancelAt: null });
    const canceling = facts({ status: 'ACTIVE', providerSubscriptionRef: 'sub_1', cancelAt: plus(30) });
    expect(onPaymentEvent('s', canceling, done).patch).not.toHaveProperty('cancelAt');
  });

  it('ön bildirimler: denemede 7 ve 1 gün, yıllıkta 30 ve 7 gün; her biri bir kez; aylıkta yok', () => {
    expect(dueReminder('s', facts(), plus(22))).toBeNull();
    expect(dueReminder('s', facts(), plus(23))?.kind).toBe('TRIAL_7D');
    expect(dueReminder('s', facts({ trialEndNoticeAt: plus(23) }), plus(28))).toBeNull();
    expect(dueReminder('s', facts({ trialEndNoticeAt: plus(23) }), plus(29))?.kind).toBe('TRIAL_1D');
    expect(dueReminder('s', facts({ trialEndNoticeAt: plus(29) }), plus(29.5))).toBeNull();
    const y = facts({ status: 'ACTIVE', plan: 'STANDARD_YEARLY', renewsAt: plus(365) });
    expect(dueReminder('s', y, plus(334))).toBeNull();
    expect(dueReminder('s', y, plus(336))?.dedupeKey).toMatch(/:30$/);
    expect(dueReminder('s', { ...y, renewNoticeAt: plus(336) }, plus(350))).toBeNull();
    expect(dueReminder('s', { ...y, renewNoticeAt: plus(336) }, plus(359))?.dedupeKey).toMatch(/:7$/);
    expect(dueReminder('s', { ...y, plan: 'STANDARD' }, plus(359))).toBeNull();
    // İptal edilmiş dönem yenilenmez; yalnız korumanın bitişi 7 gün önce hatırlatılır.
    const c = { ...y, cancelAt: plus(365) };
    expect(dueReminder('s', c, plus(350))).toBeNull();
    expect(dueReminder('s', c, plus(359))?.kind).toBe('CANCEL');
    expect(dueReminder('s', { ...c, renewNoticeAt: plus(359) }, plus(360))).toBeNull();
  });

  it('olay tablosu', () => {
    const id = 'sub-1';
    expect(onPaymentEvent(id, facts(), pev('CHECKOUT_COMPLETED', plus(1))).patch.status).toBe('ACTIVE');
    const failed = onPaymentEvent(id, facts({ status: 'ACTIVE' }), pev('PAYMENT_FAILED', plus(40)));
    expect(failed.patch).toMatchObject({ status: 'PAST_DUE', graceUntil: plus(40 + GRACE_DAYS) });
    expect(failed.notify?.code).toBe('F-SUB-PAY');
    // Zaten bekliyor: süre uzamaz, bildirim yok.
    const again = onPaymentEvent(
      id,
      facts({ status: 'PAST_DUE', graceUntil: plus(47) }),
      pev('PAYMENT_FAILED', plus(42)),
    );
    expect(again.notify).toBeUndefined();
    expect(again.patch.graceUntil).toBeUndefined();
    // Sıra dışı: eski olay durumu değiştirmez.
    const stale = onPaymentEvent(
      id,
      facts({ status: 'PAST_DUE', lastProviderEventAt: plus(40) }),
      pev('PAYMENT_SUCCEEDED', plus(39)),
    );
    expect(stale.outcome).toBe('stale');
    expect(stale.patch.status).toBeUndefined();
    // İptal son durum.
    expect(onPaymentEvent(id, facts({ status: 'CANCELED' }), pev('PAYMENT_SUCCEEDED', plus(50))).outcome).toBe(
      'terminal',
    );
  });

  it('tarama: deneme sonu → PAST_DUE (+F-SUB-TRIAL-ENDED), bekleme sonu → askı (+F-SUB-SUSPENDED, bir kez)', () => {
    const t1 = onSweep('s', facts(), plus(30));
    expect(t1?.patch).toMatchObject({ status: 'PAST_DUE', pastDueSince: plus(30), graceUntil: plus(37) });
    expect(t1?.notify?.code).toBe('F-SUB-TRIAL-ENDED');
    const pd = facts({ status: 'PAST_DUE', pastDueSince: plus(30), graceUntil: plus(37) });
    expect(onSweep('s', pd, plus(36))).toBeNull();
    expect(onSweep('s', pd, plus(37))?.notify?.code).toBe('F-SUB-SUSPENDED');
    expect(onSweep('s', { ...pd, suspendedAt: plus(37) }, plus(40))).toBeNull();
  });
});

describe('sağlayıcı imzaları', () => {
  it('Stripe: geçerli imza kabul, gövde değişirse / süre geçerse red', () => {
    const p = new StripeProvider(STRIPE);
    const body = JSON.stringify({
      id: 'evt_1',
      type: 'invoice.paid',
      created: T0.getTime() / 1000,
      data: {
        object: {
          customer: 'cus_1',
          parent: { subscription_details: { subscription: 'sub_1', metadata: { subscriptionId: 'abc' } } },
          lines: { data: [{ period: { end: plus(30).getTime() / 1000 } }] },
        },
      },
    });
    const sig = stripeSignature(STRIPE.webhookSecret, body, T0.getTime() / 1000);
    const ev = p.parseWebhook({ rawBody: Buffer.from(body), headers: { 'stripe-signature': sig } }, T0);
    expect(ev).toMatchObject({
      type: 'PAYMENT_SUCCEEDED',
      eventId: 'evt_1',
      subscriptionId: 'abc',
      providerSubscriptionRef: 'sub_1',
      periodEnd: plus(30),
    });
    expect(() =>
      p.parseWebhook({ rawBody: Buffer.from(body + ' '), headers: { 'stripe-signature': sig } }, T0),
    ).toThrow(SignatureError);
    expect(() => p.parseWebhook({ rawBody: Buffer.from(body), headers: { 'stripe-signature': sig } }, plus(1))).toThrow(
      SignatureError,
    );
  });

  it('iyzico: V3 imza ve IYZWSv2 yetki başlığı', () => {
    const p = new IyzicoProvider(IYZ);
    const b = {
      merchantId: '1234',
      iyziReferenceCode: 'ref-1',
      iyziEventType: 'subscription.order.failure',
      iyziEventTime: T0.getTime(),
      subscriptionReferenceCode: 'isub-1',
      orderReferenceCode: 'ord-1',
      customerReferenceCode: 'cus-1',
    };
    const raw = Buffer.from(JSON.stringify(b));
    const sig = iyzicoWebhookSignature(IYZ, b);
    expect(p.parseWebhook({ rawBody: raw, headers: { 'x-iyz-signature-v3': sig } })).toMatchObject({
      type: 'PAYMENT_FAILED',
      eventId: 'subscription.order.failure:ord-1',
      providerSubscriptionRef: 'isub-1',
    });
    // Bulgu 12: imzasız alanlar (iyziReferenceCode, iyziEventTime) değiştirilerek yeniden oynatılsa da aynı anahtar;
    // gelecek zaman şimdiye çekilir.
    const replay = Buffer.from(
      JSON.stringify({ ...b, iyziReferenceCode: 'ref-2', iyziEventTime: Date.now() + 86_400_000 }),
    );
    const r = p.parseWebhook({ rawBody: replay, headers: { 'x-iyz-signature-v3': sig } });
    expect(r.eventId).toBe('subscription.order.failure:ord-1');
    expect(r.occurredAt.getTime()).toBeLessThanOrEqual(Date.now());
    const noOrder = { ...b, orderReferenceCode: undefined };
    expect(() =>
      p.parseWebhook({
        rawBody: Buffer.from(JSON.stringify(noOrder)),
        headers: { 'x-iyz-signature-v3': iyzicoWebhookSignature(IYZ, noOrder) },
      }),
    ).toThrow(SignatureError);
    expect(() => p.parseWebhook({ rawBody: raw, headers: { 'x-iyz-signature-v3': sig.replace(/.$/, '0') } })).toThrow(
      SignatureError,
    );
    const auth = iyzicoAuth(IYZ, '/v2/x', '{}', 'rnd1');
    expect(Buffer.from(auth.replace('IYZWSv2 ', ''), 'base64').toString()).toMatch(
      /^apiKey:sandbox-key&randomKey:rnd1&signature:[0-9a-f]{64}$/,
    );
  });

  type Call = { url: string; method: string; body: string };
  /** Sırayla yanıt veren sahte HTTP; çağrıları kaydeder. */
  const scripted = (calls: Call[], ...replies: [number, unknown][]) =>
    (async (url: string, init: RequestInit) => {
      calls.push({ url: String(url), method: init.method ?? 'GET', body: String(init.body ?? '') });
      const [status, body] = replies.shift() ?? [500, {}];
      return new Response(JSON.stringify(body), { status });
    }) as unknown as typeof fetch;

  it('Stripe: dönem sonunda iptal ve geri alma aynı alan; hemen iptal siler; zaten bitmiş abonelik başarı', async () => {
    const calls: Call[] = [];
    const end = T0.getTime() / 1000;
    const p = new StripeProvider(
      STRIPE,
      scripted(
        calls,
        [200, {}],
        [200, {}],
        [200, {}],
        [400, {}],
        [200, { status: 'canceled' }],
        [500, {}],
        [200, { status: 'active', items: { data: [{ current_period_end: end }] } }],
        [404, {}],
      ),
    );
    await p.cancel('sub_1', { atPeriodEnd: true });
    await p.undoCancel('sub_1');
    await p.cancel('sub_1');
    expect(calls.map((c) => [c.method, c.body])).toEqual([
      ['POST', 'cancel_at_period_end=true'],
      ['POST', 'cancel_at_period_end=false'],
      ['DELETE', ''],
    ]);
    await p.cancel('sub_1'); // 400 + durum ENDED
    await expect(p.cancel('sub_1')).rejects.toThrow('500'); // 500 + hâlâ etkin: iptal edildi sayılmaz
    expect(await p.fetchSubscription('sub_1')).toEqual({ state: 'ENDED' });
  });

  it('iyzico: zaten iptal edilmiş abonelik başarı, etkinse hata (S-C-055); dönem sonu son başarılı siparişten (E5)', async () => {
    const calls: Call[] = [];
    const orders = [
      { orderStatus: 'SUCCESS', endPeriod: T0.getTime() },
      { orderStatus: 'WAITING', endPeriod: T0.getTime() + 1 },
    ];
    const sub = (subscriptionStatus: string) => ({
      status: 'success',
      data: { items: [{ subscriptionStatus, orders }] },
    });
    const p = new IyzicoProvider(
      IYZ,
      scripted(
        calls,
        [200, { status: 'failure', errorCode: '1' }],
        [200, sub('CANCELED')],
        [200, { status: 'failure' }],
        [200, sub('ACTIVE')],
      ),
    );
    await p.cancel('isub-1');
    await expect(p.cancel('isub-1')).rejects.toThrow('iyzico');
    expect(calls.map((c) => c.method)).toEqual(['POST', 'GET', 'POST', 'GET']);
    const q = new IyzicoProvider(IYZ, scripted([], [200, sub('ACTIVE')]));
    expect(await q.fetchSubscription('isub-1')).toEqual({ state: 'ACTIVE', periodEnd: T0 });
  });

  it("kayıt token'ı: aboneliğe ve süreye bağlı", () => {
    const { token } = issueSignupToken(SIGNUP_SECRET, 'sub-1', T0);
    expect(verifySignupToken(SIGNUP_SECRET, token, T0)).toBe('sub-1');
    expect(verifySignupToken(SIGNUP_SECRET, token, plus(1))).toBeNull();
    expect(verifySignupToken('başka-sır-0123456789abcdef0123456789', token, T0)).toBeNull();
    expect(verifySignupToken(SIGNUP_SECRET, token.replace('sub-1', 'sub-2'), T0)).toBeNull();
  });

  it('Keycloak hesabı: gerekli eylemler, telefon özniteliği, 409', async () => {
    const calls: { url: string; method: string; body?: string }[] = [];
    const http = (async (url: string, init: RequestInit) => {
      calls.push({ url, method: init.method ?? 'GET', body: init.body?.toString() });
      if (url.endsWith('/token')) return Response.json({ access_token: 'at', expires_in: 300 });
      if (init.method === 'POST' && url.endsWith('/users') && calls.filter((c) => c.url.endsWith('/users')).length > 1)
        return new Response(null, { status: 409 });
      if (init.method === 'POST')
        return new Response(null, { status: 201, headers: { location: 'http://kc/admin/realms/consumers/users/u-1' } });
      return new Response(null, { status: 204 });
    }) as typeof fetch;
    const kc = new KeycloakConsumerAccounts(
      {
        url: 'http://kc',
        realm: 'consumers',
        clientId: 'yanimda-signup',
        clientSecret: 's',
        appClientId: 'family-web',
      },
      http,
    );
    const u = { email: 'a@b.co', phone: '+905551112233', firstName: 'A', lastName: 'B' };
    expect(await kc.create(u)).toEqual({ subject: 'u-1' });
    const created = JSON.parse(calls.find((c) => c.url.endsWith('/users'))!.body!);
    expect(created).toMatchObject({
      username: 'a@b.co',
      emailVerified: false,
      requiredActions: ['VERIFY_EMAIL', 'UPDATE_PASSWORD'],
      attributes: { phone_number: ['+905551112233'], phone_number_verified: ['false'] },
    });
    expect(created.credentials).toBeUndefined(); // parola bizden geçmez
    await kc.sendSetupEmail('u-1', 'http://web/kayit/tamam');
    expect(calls.at(-1)!.url).toContain('/users/u-1/execute-actions-email?client_id=family-web');
    await expect(kc.create(u)).rejects.toMatchObject({ status: 409 });
  });
});

// ---- servis (PGlite) ----

let h: Harness;
let sms: { to: string; body: string }[];
let accounts: FakeConsumerAccounts;
let fake: FakePaymentProvider;
let stripeCalls: string[];
let billing: BillingService;
let profile: ProfileService;
let enrollment: EnrollmentService;

const cfg = (): BillingConfig => ({
  signupSecret: SIGNUP_SECRET,
  webBase: 'http://web',
  apiBase: 'http://api',
  kvkkNoticeVersion: 'taslak-1',
  exposeDevCode: true,
  env: { STRIPE_PRICE_STANDARD: 'price_std', SIGNUP_COUNTRIES: 'TR,US' },
  sweepMs: 0,
});
const stripeHttp = (async (url: string) => {
  stripeCalls.push(url);
  if (url.includes('/checkout/sessions'))
    return Response.json({ id: 'cs_1', url: 'https://checkout.stripe.test/cs_1' });
  return Response.json({ id: 'sub_1', status: 'canceled' });
}) as typeof fetch;

/** Web'in GET /plans'tan aldığı metin özetleri: ön bilgilendirme ve sözleşme ayrı ayrı onaylanır. */
const CONSENTS = (() => {
  const x = legalTexts({}, 'taslak-1');
  return { precontractHash: x.precontract.hash, contractHash: x.contract.hash };
})();
const PAY = { consents: CONSENTS };

const signupBody = (over: Record<string, unknown> = {}) => ({
  plan: 'STANDARD',
  country: 'TR',
  account: { firstName: 'Ayşe', lastName: 'Yılmaz', email: `aile${Math.random()}@example.com`, phone: '+905551112233' },
  protectedPerson: { displayName: 'Fatma Hanım' },
  consents: { kvkkNoticeVersion: 'taslak-1', explicitConsent: true },
  ...over,
});

const outboxCodes = async () =>
  (
    await h.rows<{ envelope: { payload: { code: string } } }>(
      `SELECT envelope FROM event.outbox WHERE topic = 'notify.requested' ORDER BY id`,
    )
  ).map((r) => r.envelope.payload.code);

const deviceConfig = async (protectedPersonId: string, kind = 'ANDROID_PHONE', now?: Date) =>
  (await enrollment.config({ deviceId: '00000000-0000-4000-8000-000000000001', protectedPersonId, kind }, now)).body;

const signupAndVerify = async (over: Record<string, unknown> = {}) => {
  const r = await billing.signup(signupBody(over), `ip-${Math.random()}`);
  await billing.verifyPhone(r.subscriptionId, r.signupToken, { code: r.devCode });
  return r;
};

beforeAll(async () => {
  h = await createHarness();
});
beforeEach(async () => {
  await h.reset();
  sms = [];
  stripeCalls = [];
  accounts = new FakeConsumerAccounts();
  fake = new FakePaymentProvider('http://web');
  enrollment = new EnrollmentService(
    h.db,
    h.redis as never,
    new ProtectionService(h.db, h.outbox),
    staticRules(loadRulePack()),
    SECRET,
  );
  profile = new ProfileService(h.db, new FieldCipher(KEYS), enrollment);
  billing = new BillingService(
    h.db,
    h.outbox,
    h.redis as never,
    profile,
    accounts,
    registryOf({ TR: fake, US: new StripeProvider(STRIPE, stripeHttp) }),
    cfg(),
    { name: 'fake', sendSms: async (to: string, body: string) => (sms.push({ to, body }), { providerId: 'sms-1' }) },
  );
});
afterAll(async () => {
  await h.close();
});

describe('kayıt (hesap + kişi + deneme)', () => {
  it("Keycloak hesabı, OWNER, TRIAL 30 gün, KVKK rızası, doğrulama SMS'i; log/DB'de kişisel veri yok", async () => {
    const r = await billing.signup(signupBody(), 'ip-1', T0);
    expect(r).toMatchObject({ phoneVerification: 'SENT', trialEndsAt: plus(30).toISOString() });
    expect(r.devCode).toMatch(/^\d{6}$/);
    const [user] = [...accounts.users.values()];
    expect(user).toMatchObject({ phone: '+905551112233', phoneVerified: false, setupEmails: 1 });
    expect(sms).toHaveLength(1);
    expect(sms[0]!.body).toContain(r.devCode!);
    const [sub] = await h.rows<Record<string, unknown>>(`SELECT * FROM profile.subscription WHERE id = $1`, [
      r.subscriptionId,
    ]);
    expect(sub).toMatchObject({
      status: 'TRIAL',
      plan: 'STANDARD',
      country_code: 'TR',
      kvkk_notice_version: 'taslak-1',
    });
    expect(sub!.explicit_consent_at).toBeTruthy();
    const [m] = await h.rows(`SELECT role FROM profile.family_member WHERE protected_person_id = $1`, [
      r.protectedPersonId,
    ]);
    expect(m).toEqual({ role: 'OWNER' });
    const audit = await h.rows<{ data: unknown }>(`SELECT data FROM audit.log WHERE entity_id = $1`, [
      r.subscriptionId,
    ]);
    expect(JSON.stringify(audit)).not.toMatch(/example\.com|5551112233|Ayşe/);
  });

  it('rıza yoksa / eski aydınlatma sürümü 400; aynı e-posta 409 ve yarım kişi kalmaz', async () => {
    await expect(
      billing.signup(signupBody({ consents: { kvkkNoticeVersion: 'taslak-1', explicitConsent: false } }), 'i', T0),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      billing.signup(signupBody({ consents: { kvkkNoticeVersion: 'eski', explicitConsent: true } }), 'i', T0),
    ).rejects.toMatchObject({ status: 400 });
    const body = signupBody();
    await billing.signup(body, 'i2', T0);
    await expect(billing.signup(body, 'i3', T0)).rejects.toMatchObject({ status: 409 });
    expect(await h.rows(`SELECT id FROM profile.protected_person`)).toHaveLength(1);
  });

  it("telefon: hatalı kod 400, doğru kod Keycloak'ta doğrulanmış; ödeme doğrulamasız 409", async () => {
    const r = await billing.signup(signupBody(), 'i');
    await expect(billing.checkoutWithToken(r.subscriptionId, r.signupToken, PAY)).rejects.toMatchObject({
      status: 409,
    });
    const wrong = r.devCode === '000000' ? '000001' : '000000';
    await expect(billing.verifyPhone(r.subscriptionId, r.signupToken, { code: wrong })).rejects.toMatchObject({
      status: 400,
    });
    await expect(billing.verifyPhone(r.subscriptionId, 'sahte', { code: r.devCode })).rejects.toMatchObject({
      status: 403,
    });
    await billing.verifyPhone(r.subscriptionId, r.signupToken, { code: r.devCode });
    expect([...accounts.users.values()][0]!.phoneVerified).toBe(true);
  });
});

describe('ödeme ve webhook', () => {
  it('KABUL: sahte sandbox ödeme → ACTIVE; cihaz config koruma açık', async () => {
    const r = await signupAndVerify();
    const s = await billing.checkoutWithToken(r.subscriptionId, r.signupToken, {
      ...PAY,
      billing: { city: 'İstanbul', address: 'x' },
    });
    expect(s.kind).toBe('redirect');
    const paid = await billing.fakePay(s.checkoutRef, {});
    expect(paid).toMatchObject({
      duplicate: false,
      outcome: 'applied',
      redirect: `http://web/kayit/tamam?sub=${r.subscriptionId}`,
    });
    const v = await billing.statusWithToken(r.subscriptionId, r.signupToken);
    expect(v).toMatchObject({
      status: 'ACTIVE',
      effectiveStatus: 'ACTIVE',
      protectionActive: true,
      paymentMethodOnFile: true,
    });
    expect((await deviceConfig(r.protectedPersonId)).subscription).toMatchObject({
      status: 'ACTIVE',
      protectionActive: true,
      messageCode: null,
    });
    const [p] = await h.rows(`SELECT status FROM profile.protected_person WHERE id = $1`, [r.protectedPersonId]);
    expect(p).toEqual({ status: 'ACTIVE' });
  });

  it('KABUL: webhook tekrarı idempotent (tek kayıt, tek denetim, tek bildirim); imzasız 400', async () => {
    const r = await signupAndVerify();
    const s = await billing.checkoutWithToken(r.subscriptionId, r.signupToken, PAY);
    await billing.fakePay(s.checkoutRef, {}); // sahte ödeme gerçek saati yazar: sonraki olaylar ona göre
    const at = (d: number) => plus(d, new Date());
    const failed = fake.webhook({
      id: 'evt_fail_1',
      type: 'payment.failed',
      created: at(31).getTime(),
      subscriptionId: r.subscriptionId,
    });
    const a = await billing.webhook(failed, at(31));
    const b = await billing.webhook(failed, at(31));
    const c = await billing.webhook(failed, at(32));
    expect(a).toMatchObject({ duplicate: false, outcome: 'applied' });
    expect(b).toMatchObject({ duplicate: true });
    expect(c).toMatchObject({ duplicate: true });
    expect(await h.rows(`SELECT 1 FROM profile.payment_webhook WHERE provider_event_id = 'evt_fail_1'`)).toHaveLength(
      1,
    );
    expect(await outboxCodes()).toEqual(['F-SUB-PAY']);
    const audits = await h.rows(
      `SELECT action FROM audit.log WHERE entity_id = $1 AND action = 'subscription.payment_failed'`,
      [r.subscriptionId],
    );
    expect(audits).toHaveLength(1);
    expect((await billing.view(r.subscriptionId, at(32))).effectiveStatus).toBe('PAYMENT_PENDING');

    const tampered = { ...failed, rawBody: Buffer.from(failed.rawBody.toString().replace('evt_fail_1', 'evt_fail_2')) };
    await expect(billing.webhook(tampered)).rejects.toMatchObject({ status: 400 });
    await expect(billing.webhook({ rawBody: Buffer.from('{}'), headers: {} })).rejects.toMatchObject({ status: 400 });
  });

  it('aynı webhook eşzamanlı 10 kez gelir: bir kez işlenir (S-C-022)', async () => {
    const r = await signupAndVerify();
    const w = fake.webhook({
      id: 'evt_par',
      type: 'payment.succeeded',
      created: Date.now(),
      subscriptionId: r.subscriptionId,
    });
    const out = await Promise.all(Array.from({ length: 10 }, () => billing.webhook(w)));
    expect(out.filter((x) => !x.duplicate)).toHaveLength(1);
    expect(out.every((x) => x.received)).toBe(true);
    const audits = await h.rows(
      `SELECT 1 FROM audit.log WHERE entity_id = $1 AND action = 'subscription.payment_succeeded'`,
      [r.subscriptionId],
    );
    expect(audits).toHaveLength(1);
  });

  it('iki sekmede ödeme: ikisi de eşleşir, ikincisi çift tahsilat olarak işaretlenir ve sağlayıcıda kapatılır (S-C-020)', async () => {
    const r = await signupAndVerify();
    const a = await billing.checkoutWithToken(r.subscriptionId, r.signupToken, PAY);
    const b = await billing.checkoutWithToken(r.subscriptionId, r.signupToken, PAY);
    expect(b.checkoutRef).not.toBe(a.checkoutRef);
    expect(await billing.fakePay(a.checkoutRef, {})).toMatchObject({ outcome: 'applied' }); // eski sekme kaybolmaz
    fake.down = true; // ikinci aboneliği kapatma ilk denemede başarısız
    expect(await billing.fakePay(b.checkoutRef, {})).toMatchObject({ outcome: 'double_charge' });
    expect(fake.canceled).toEqual([]);
    fake.down = false;
    await billing.sweep(plus(1, new Date()));
    expect(fake.canceled).toEqual([`fake_sub_${b.checkoutRef.replace('fake_cs_', '')}`]);
    expect((await billing.view(r.subscriptionId)).status).toBe('ACTIVE');
    const rows = await h.rows(`SELECT double_charge FROM profile.checkout_session ORDER BY created_at, ref`);
    expect(rows.filter((x) => x.double_charge)).toHaveLength(1);
    expect(await h.rows(`SELECT 1 FROM audit.log WHERE action = 'subscription.double_charge'`)).toHaveLength(1);
  });

  it('ön bilgilendirme ve sözleşme onayı olmadan ödeme açılmaz; onay sürüm ve özetiyle kaydedilir', async () => {
    const r = await signupAndVerify();
    for (const consents of [
      undefined,
      { precontractHash: CONSENTS.precontractHash },
      { ...CONSENTS, contractHash: 'eski' },
    ])
      await expect(billing.checkoutWithToken(r.subscriptionId, r.signupToken, { consents })).rejects.toMatchObject({
        response: { code: 'F-ERR-CONTRACT-CONSENT' },
      });
    await billing.checkoutWithToken(r.subscriptionId, r.signupToken, PAY);
    const rows = await h.rows(
      `SELECT purpose, text_version, text_hash, subject_kind, channel FROM profile.consent WHERE purpose IN ('PRECONTRACT', 'CONTRACT') ORDER BY purpose`,
    );
    expect(rows).toEqual([
      {
        purpose: 'CONTRACT',
        text_version: 'taslak-2026-11',
        text_hash: CONSENTS.contractHash,
        subject_kind: 'OWNER',
        channel: 'WEB',
      },
      {
        purpose: 'PRECONTRACT',
        text_version: 'taslak-2026-11',
        text_hash: CONSENTS.precontractHash,
        subject_kind: 'OWNER',
        channel: 'WEB',
      },
    ]);
  });

  it('yenileme bildirimi kaçtı: tarih 3 günden fazla geçince sağlayıcıya sorulur (E5)', async () => {
    const r = await signupAndVerify();
    const s = await billing.checkoutWithToken(r.subscriptionId, r.signupToken, PAY);
    await billing.fakePay(s.checkoutRef, {});
    const renews = new Date((await billing.view(r.subscriptionId)).renewsAt!);
    const ref = `fake_sub_${s.checkoutRef.replace('fake_cs_', '')}`;
    await billing.sweep(plus(2, renews));
    expect((await billing.view(r.subscriptionId, plus(2, renews))).renewsAt).toBe(renews.toISOString());
    // Ulaşılamıyor: durum değişmez, sonra yeniden sorulur.
    fake.down = true;
    await billing.sweep(plus(4, renews));
    expect((await billing.view(r.subscriptionId)).status).toBe('ACTIVE');
    fake.down = false;
    // Sağlayıcı "etkin" diyor ama ödenmiş dönem geçmişte: tahsilat hâlâ deneniyor, dönem ödenmiş sayılmaz.
    fake.remote.set(ref, { state: 'ACTIVE', periodEnd: plus(-1, renews) });
    await billing.sweep(plus(4.5, renews));
    fake.remote.set(ref, { state: 'ACTIVE' });
    await billing.sweep(plus(4.8, renews));
    expect((await billing.view(r.subscriptionId)).renewsAt).toBe(renews.toISOString());
    fake.remote.set(ref, { state: 'ACTIVE', periodEnd: plus(30, renews) });
    await billing.sweep(plus(5.1, renews));
    expect(new Date((await billing.view(r.subscriptionId)).renewsAt!).getTime()).toBeGreaterThan(
      plus(25, renews).getTime(),
    );
    // Sonraki dönemde sağlayıcı "bitti" diyor → bekleme ve sahibine haber.
    const next = new Date((await billing.view(r.subscriptionId)).renewsAt!);
    fake.remote.set(ref, { state: 'ENDED' });
    await billing.sweep(plus(4, next));
    expect(await billing.view(r.subscriptionId, plus(4, next))).toMatchObject({
      effectiveStatus: 'PAYMENT_PENDING',
      paymentMethodOnFile: false,
    });
    expect(await outboxCodes()).toEqual(['F-SUB-PROVIDER-ENDED']);
  });

  it('sağlayıcı referansı olmayan abonelik mutabakata girmez; yanıtı doğrulanmamış sağlayıcıda durum değişmez', async () => {
    const r = await signupAndVerify();
    const s = await billing.checkoutWithToken(r.subscriptionId, r.signupToken, PAY);
    await billing.fakePay(s.checkoutRef, {});
    const renews = new Date((await billing.view(r.subscriptionId)).renewsAt!);
    const ref = `fake_sub_${s.checkoutRef.replace('fake_cs_', '')}`;
    fake.remote.set(ref, { state: 'ENDED' });
    Object.defineProperty(fake, 'reconcileLogOnly', { value: true, configurable: true });
    await billing.sweep(plus(4, renews));
    Object.defineProperty(fake, 'reconcileLogOnly', { value: false });
    await h.pg.query(`UPDATE profile.subscription SET provider_subscription_ref = NULL, reconciled_at = NULL`);
    await billing.sweep(plus(5, renews));
    expect(await billing.view(r.subscriptionId)).toMatchObject({ status: 'ACTIVE', renewsAt: renews.toISOString() });
    expect(await outboxCodes()).toEqual([]);
    expect(new IyzicoProvider(IYZ).reconcileLogOnly).toBe(true);
  });

  it('kapalı kapı: üretimde taslak metin varken kayıt ve ödeme 503; durum okuma sürer', async () => {
    const r = await signupAndVerify();
    Object.assign((billing as unknown as { cfg: BillingConfig }).cfg.env, { NODE_ENV: 'production' });
    const off = { status: 503, response: { code: 'F-ERR-SIGNUP-OFF' } };
    await expect(billing.signup(signupBody(), 'x')).rejects.toMatchObject(off);
    await expect(billing.checkoutWithToken(r.subscriptionId, r.signupToken, PAY)).rejects.toMatchObject(off);
    expect((await billing.statusWithToken(r.subscriptionId, r.signupToken)).effectiveStatus).toBe('TRIAL');
  });

  it('kayda kapalı ülke 400; GET /plans yalnız açık ülkeyi ve metin özetlerini verir', async () => {
    const c = (billing as unknown as { cfg: BillingConfig }).cfg;
    c.env = {};
    await expect(billing.signup(signupBody({ country: 'US' }), 'x')).rejects.toMatchObject({ status: 400 });
    expect(billing.plans('US')).toMatchObject({
      country: 'TR',
      countries: ['TR'],
      legal: { precontract: { hash: CONSENTS.precontractHash }, contract: { hash: CONSENTS.contractHash } },
    });
  });

  it('GET /plans aydınlatma ve açık rıza metninin sürümünü ve özetini de verir (aile uygulaması gösterdiği metni karşılaştırır)', () => {
    const { legal, kvkkNoticeVersion } = billing.plans('TR');
    const sha = (code: string) => createHash('sha256').update(t(code), 'utf8').digest('hex');
    expect(legal.kvkkNotice).toEqual({ version: kvkkNoticeVersion, hash: sha('F-WEB-KVKK-BODY') });
    expect(legal.explicitConsent).toEqual({ version: kvkkNoticeVersion, hash: sha('F-WEB-CONSENT-BODY') });
  });

  it('F-WEB-TRIAL koddaki kuralı anlatır: yardım istemek denemeyi kısaltmaz, 7 ve 1 gün önce haber, 7 gün ek süre', () => {
    expect(TRIAL_HOLDING_TYPES).toEqual(['SOS', 'FALL']);
    const text = t('F-WEB-TRIAL', 'tr', { days: TRIAL_DAYS });
    expect(text).toContain('Yardım istemek denemeyi kısaltmaz');
    expect(text).toContain('7 gün ve 1 gün önce');
    expect(text).toContain(`${GRACE_DAYS} gün süreniz`);
    expect(text).not.toMatch(/erken biter/i);
  });

  it('giriş yapmış sahip telefonunu sonradan doğrular ve ödemeye geçer; üye doğrulayamaz', async () => {
    const r = await billing.signup(signupBody(), 'i');
    const me: Actor = { kind: 'FAMILY', id: [...accounts.users.keys()][0]! };
    await expect(billing.checkoutForPerson(me, r.protectedPersonId, PAY)).rejects.toMatchObject({
      response: { code: 'F-ERR-PHONE-NOT-VERIFIED' },
    });
    const sent = await billing.sendPhoneCodeForPerson(me, r.protectedPersonId);
    expect(sent.phoneVerification).toBe('SENT');
    expect(await billing.verifyPhoneForPerson(me, r.protectedPersonId, { code: sent.devCode })).toEqual({
      phoneVerified: true,
    });
    await expect(billing.sendPhoneCodeForPerson(me, r.protectedPersonId)).rejects.toMatchObject({ status: 409 });
    expect((await billing.checkoutForPerson(me, r.protectedPersonId, PAY)).kind).toBe('redirect');
    await expect(billing.sendPhoneCodeForPerson({ kind: 'ADMIN' }, r.protectedPersonId)).rejects.toMatchObject({
      status: 403,
    });
    await expect(
      billing.sendPhoneCodeForPerson({ kind: 'FAMILY', id: 'x' }, r.protectedPersonId),
    ).rejects.toMatchObject({ status: 404 });
  });

  it('Stripe (US): checkout oturumu, imzalı checkout.session.completed → ACTIVE, ödeme hatası → PAST_DUE', async () => {
    const r = await signupAndVerify({ country: 'US' });
    const s = await billing.checkoutWithToken(r.subscriptionId, r.signupToken, PAY);
    expect(s).toEqual({ kind: 'redirect', url: 'https://checkout.stripe.test/cs_1', checkoutRef: 'cs_1' });
    const send = (body: object, at: Date) => {
      const raw = JSON.stringify(body);
      return billing.webhook(
        {
          rawBody: Buffer.from(raw),
          headers: { 'stripe-signature': stripeSignature(STRIPE.webhookSecret, raw, Math.floor(at.getTime() / 1000)) },
        },
        at,
      );
    };
    const now = new Date();
    await send(
      {
        id: 'evt_cs',
        type: 'checkout.session.completed',
        created: Math.floor(now.getTime() / 1000),
        data: {
          object: {
            id: 'cs_1',
            client_reference_id: r.subscriptionId,
            subscription: 'sub_1',
            customer: 'cus_1',
            payment_status: 'paid',
          },
        },
      },
      now,
    );
    expect((await billing.view(r.subscriptionId)).status).toBe('ACTIVE');
    const later = new Date(now.getTime() + 60_000);
    await send(
      {
        id: 'evt_fail',
        type: 'invoice.payment_failed',
        created: Math.floor(later.getTime() / 1000),
        data: { object: { customer: 'cus_1', parent: { subscription_details: { subscription: 'sub_1' } } } },
      },
      later,
    );
    expect((await billing.view(r.subscriptionId, later)).effectiveStatus).toBe('PAYMENT_PENDING');
    expect(await outboxCodes()).toEqual(['F-SUB-PAY']);
  });

  it('iyzico dönüşü: token ile sonuç okunur → ACTIVE ve web adım 3', async () => {
    const r = await signupAndVerify();
    const iyz = {
      ...fake,
      name: 'IYZICO' as const,
      owns: () => false,
      createCheckout: async () => ({ kind: 'embed' as const, html: '<script></script>', checkoutRef: 'tok-1' }),
      parseWebhook: fake.parseWebhook.bind(fake),
      cancel: async () => undefined,
      completeCheckout: async (token: string): Promise<PaymentEvent> => ({
        provider: 'IYZICO',
        eventId: `checkout:${token}`,
        type: 'CHECKOUT_COMPLETED',
        occurredAt: new Date(),
        checkoutRef: token,
        providerSubscriptionRef: 'isub-1',
        rawType: 'checkoutform.active',
      }),
    };
    billing = new BillingService(
      h.db,
      h.outbox,
      h.redis as never,
      profile,
      accounts,
      registryOf({ TR: iyz }),
      { ...cfg(), env: { IYZICO_PLAN_STANDARD: 'iyz-plan' } },
      {
        name: 'fake',
        sendSms: async () => ({ providerId: 'x' }),
      },
    );
    await expect(billing.checkoutWithToken(r.subscriptionId, r.signupToken, PAY)).rejects.toMatchObject({
      status: 400,
    });
    const s = await billing.checkoutWithToken(r.subscriptionId, r.signupToken, {
      ...PAY,
      billing: { city: 'Ankara', address: 'Çankaya' },
    });
    expect(s.kind).toBe('embed');
    expect(await billing.iyzicoCallback('tok-1')).toBe(`http://web/kayit/tamam?sub=${r.subscriptionId}`);
    expect(await billing.iyzicoCallback('tok-1')).toBe(`http://web/kayit/tamam?sub=${r.subscriptionId}`); // tekrar
    expect((await billing.view(r.subscriptionId)).status).toBe('ACTIVE');
    await expect(billing.iyzicoCallback('bilinmeyen')).rejects.toMatchObject({ status: 404 });
  });
});

describe('deneme, bekleme, askı', () => {
  /** Olay + geçişleri; `path` operatör kuyruğundan geçmiş / kişi iptal etmiş olabilir. */
  const alarm = async (
    pp: string,
    o: {
      type?: string;
      path?: string[];
      closedAt?: Date;
      outcome?: string;
      test?: boolean;
      at?: Date;
      priority?: number;
    },
  ) => {
    const id = randomUUID();
    const at = o.at ?? plus(2);
    await h.pg.query(
      `INSERT INTO event.event (id, protected_person_id, type, priority, state, created_at, closed_at, confirmed_outcome,
         source_signal_ids, is_test) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, '{}', $9)`,
      [
        id,
        pp,
        o.type ?? 'SOS',
        o.priority ?? 1,
        o.closedAt ? 'CLOSED' : 'OPERATOR_QUEUE',
        at,
        o.closedAt ?? null,
        o.outcome ?? null,
        !!o.test,
      ],
    );
    for (const to of o.path ?? ['OPERATOR_QUEUE', 'CLOSED'])
      await h.pg.query(
        `INSERT INTO event.transition (id, event_id, from_state, to_state, actor_kind, at) VALUES (gen_random_uuid(), $1, 'CREATED', $2, 'SYSTEM', $3)`,
        [id, to, at],
      );
    return id;
  };
  const close = (id: string, at: Date, outcome = 'EMERGENCY') =>
    h.pg.query(`UPDATE event.event SET state = 'CLOSED', closed_at = $2, confirmed_outcome = $3 WHERE id = $1`, [
      id,
      at,
      outcome,
    ]);

  it('ilk haftadaki gerçek acil durum denemeyi kısaltmaz; son günlerdeki 72 saat ileri alır', async () => {
    const r = await billing.signup(signupBody(), 'i', T0);
    const pp = r.protectedPersonId;
    const first = await alarm(pp, { closedAt: plus(3), outcome: 'EMERGENCY' });
    expect(await billing.onEventClosed(first, plus(3))).toBe(false);
    expect(await billing.sweep(plus(6))).toBe(0);
    expect(await billing.view(r.subscriptionId, plus(6))).toMatchObject({
      status: 'TRIAL',
      protectionActive: true,
      trialEndsAt: plus(30).toISOString(),
    });
    expect(await outboxCodes()).toEqual([]);

    const last = await alarm(pp, { closedAt: plus(29), at: plus(28.9), outcome: 'EMERGENCY' });
    expect(await billing.onEventClosed(last, plus(29))).toBe(true);
    expect(await billing.onEventClosed(last, plus(29))).toBe(false); // tekrar teslim
    expect((await billing.view(r.subscriptionId, plus(29))).trialEndsAt).toBe(plus(32).toISOString());
    expect(await billing.sweep(plus(31))).toBe(0);
    expect(await outboxCodes()).toEqual([]); // hastane günlerinde ödeme mesajı yok
    expect(await billing.sweep(plus(32))).toBe(1);
    expect(await outboxCodes()).toEqual(['F-SUB-TRIAL-ENDED']);
  });

  it('deneme 30. günde biter → 7 gün bekleme → askı, cihazda koruma kapalı', async () => {
    const r = await billing.signup(signupBody(), 'i', T0);
    const pp = r.protectedPersonId;
    expect(await billing.sweep(plus(22))).toBe(0);
    expect(await outboxCodes()).toEqual([]);
    expect(await billing.sweep(plus(30))).toBe(1);
    expect(await outboxCodes()).toEqual(['F-SUB-TRIAL-ENDED']);
    const pending = await deviceConfig(pp, 'ANDROID_PHONE', plus(31));
    expect(pending.subscription).toMatchObject({
      status: 'PAYMENT_PENDING',
      protectionActive: true,
      messageCode: 'P-SUB-PAY',
    });
    expect(pending.messages['P-SUB-PAY']).toBeDefined();
    expect(await billing.sweep(plus(36))).toBe(0);
    expect(await billing.sweep(plus(37))).toBe(1);
    expect(await billing.sweep(plus(38))).toBe(0);
    expect(await outboxCodes()).toEqual(['F-SUB-TRIAL-ENDED', 'F-SUB-SUSPENDED']);
    expect(await billing.view(r.subscriptionId, plus(38))).toMatchObject({
      status: 'PAST_DUE',
      effectiveStatus: 'SUSPENDED',
      protectionActive: false,
    });

    // Ödeme gelince askı kalkar.
    await billing.apply(
      pev('PAYMENT_SUCCEEDED', plus(39), { subscriptionId: r.subscriptionId, eventId: 'late-pay' }),
      plus(39),
    );
    expect(await billing.view(r.subscriptionId, plus(39))).toMatchObject({ status: 'ACTIVE', protectionActive: true });
  });

  it('son günde bitişi ileri almayanlar: test, "İyiyim" ile iptal, kuyruğa ulaşmayan, hareketsizlik, sistem olayları', async () => {
    const r = await billing.signup(signupBody(), 'i', T0);
    const pp = r.protectedPersonId;
    const closedAt = plus(29.5);
    const none = [
      await alarm(pp, { closedAt, test: true }),
      await alarm(pp, { type: 'FALL', closedAt, path: ['DEVICE_PROMPT', 'CANCELLED_BY_USER', 'CLOSED'] }),
      await alarm(pp, { type: 'FALL', closedAt, path: ['OPERATOR_QUEUE', 'CANCELLED_BY_USER', 'CLOSED'] }),
      await alarm(pp, { type: 'FALL', closedAt, path: ['DEVICE_PROMPT', 'CLOSED'] }),
    ];
    for (const type of ['INACTIVITY', 'BATTERY_LOW', 'CONNECTION_LOST', 'WATCH_OFF', 'CALLBACK', 'FOLLOW_UP'])
      none.push(await alarm(pp, { type, closedAt }));
    for (const id of none) expect(await billing.onEventClosed(id, closedAt)).toBe(false);
    expect(await billing.onEventClosed(await alarm(pp, {}), closedAt)).toBe(false); // hâlâ açık
    expect(await billing.onEventClosed('kötü-kimlik')).toBe(false);
    expect((await billing.view(r.subscriptionId, plus(29.6))).trialEndsAt).toBe(plus(30).toISOString());
  });

  it('deneme biterken az önce kapanan alarm: kapanış bildirimi gecikse de 24 / 72 saat beklenir', async () => {
    const r = await billing.signup(signupBody(), 'i', T0);
    await alarm(r.protectedPersonId, { closedAt: plus(29.9), outcome: 'EMERGENCY', at: plus(29.8) });
    expect(await billing.sweep(plus(30))).toBe(0);
    expect(await outboxCodes()).not.toContain('F-SUB-TRIAL-ENDED');
    expect((await billing.view(r.subscriptionId, plus(30))).effectiveStatus).toBe('TRIAL');
    expect(await billing.sweep(plus(32.9))).toBe(1);
  });

  it('süren olay varken tarama ertelenir ve koruma kapanmaz: ödeme mesajı / askı olaydan sonra (S-C-042)', async () => {
    const r = await billing.signup(signupBody(), 'i', T0);
    const pp = r.protectedPersonId;
    const ev = await alarm(pp, { type: 'BATTERY_LOW', priority: 3, at: plus(29) });
    expect(await billing.sweep(plus(31))).toBe(0);
    expect(await outboxCodes()).not.toContain('F-SUB-TRIAL-ENDED');
    await close(ev, plus(31), 'OK');
    expect(await billing.sweep(plus(31))).toBe(1);

    const ev2 = await alarm(pp, { type: 'FALL', at: plus(37) });
    expect(await billing.sweep(plus(39))).toBe(0);
    // Bekleme doldu ama olay sürüyor: cihaz ve aile korumayı açık görür.
    expect((await deviceConfig(pp, 'ANDROID_PHONE', plus(39))).subscription.protectionActive).toBe(true);
    expect((await billing.view(r.subscriptionId, plus(39))).protectionActive).toBe(true);
    await close(ev2, plus(39));
    expect((await billing.view(r.subscriptionId, plus(39))).protectionActive).toBe(false);
    expect(await billing.sweep(plus(39))).toBe(1);
    expect((await outboxCodes()).at(-1)).toBe('F-SUB-SUSPENDED');
  });

  it('deneme sonu ön bildirimi 7 ve 1 gün önce, gündüz, birer kez', async () => {
    await billing.signup(signupBody(), 'i', T0);
    await billing.sweep(new Date(plus(23).getTime() + 14 * 3_600_000)); // gece 02:00
    expect(await outboxCodes()).toEqual([]);
    for (const d of [24, 24.1, 25, 29, 29.1]) await billing.sweep(plus(d));
    expect(await outboxCodes()).toEqual(['F-SUB-TRIAL-7D', 'F-SUB-TRIAL-1D']);
  });

  it('canlı kapısı kapalı: ödeme yolu yokken deneme ve bekleme işlemez, koruma kapanmaz; kapı açılınca süre başlar', async () => {
    const trial = await billing.signup(signupBody(), 'i', T0);
    const due = await billing.signup(signupBody(), 'i', T0);
    const env = (billing as unknown as { cfg: BillingConfig }).cfg.env;
    expect(await billing.sweep(plus(30))).toBe(2);
    await h.pg.query(`UPDATE profile.subscription SET status = 'TRIAL', trial_ends_at = $2 WHERE id = $1`, [
      trial.subscriptionId,
      plus(30),
    ]);
    await h.pg.query(`DELETE FROM event.outbox`);
    env.NODE_ENV = 'production';
    // Taramalar bir süre durmuş olsa da ilk tarama korumayı geri açar.
    for (const d of [40, 41, 47, 60, 90]) {
      expect(await billing.sweep(plus(d))).toBe(0);
      for (const r of [trial, due]) {
        expect((await billing.view(r.subscriptionId, plus(d))).protectionActive).toBe(true);
        expect((await deviceConfig(r.protectedPersonId, 'WEAROS_WATCH', plus(d))).subscription.protectionActive).toBe(
          true,
        );
      }
    }
    expect(await outboxCodes()).toEqual([]);
    delete env.NODE_ENV;
    // Kapı açıldı: ön bildirimler gider, süreler en az 7 gün sürer.
    expect(await billing.sweep(plus(91))).toBe(0);
    expect(await billing.sweep(plus(97))).toBe(0);
    expect(await outboxCodes()).toEqual(['F-SUB-TRIAL-7D', 'F-SUB-TRIAL-1D']);
    expect(await billing.sweep(plus(98))).toBe(2);
    expect((await outboxCodes()).slice(2).sort()).toEqual(['F-SUB-SUSPENDED', 'F-SUB-TRIAL-ENDED']);
  });

  it('uygulamadan eklenen kişide de deneme sonu yazılır ve ön bildirimler gider', async () => {
    const me: Actor = { kind: 'FAMILY', id: 'fam-app' };
    const consents = { kvkkNoticeVersion: 'taslak-2026-11', explicitConsent: true };
    const p = await profile.add(me, { displayName: 'Fatma', consents }, T0);
    expect((await billing.status(me, p.id, T0)).trialEndsAt).toBe(plus(30).toISOString());
    for (const d of [22, 23, 24, 29]) await billing.sweep(plus(d));
    expect(await outboxCodes()).toEqual(['F-SUB-TRIAL-7D', 'F-SUB-TRIAL-1D']);
    // Eski, deneme sonu boş satır da aynı sayılır.
    await h.pg.query(`DELETE FROM event.outbox`);
    await h.pg.query(`UPDATE profile.subscription SET trial_ends_at = NULL, trial_end_notice_at = NULL`);
    await billing.sweep(plus(24));
    expect(await outboxCodes()).toEqual(['F-SUB-TRIAL-7D']);
  });

  it('olay olmazsa 30. gün PAST_DUE', async () => {
    const r = await billing.signup(signupBody(), 'i', T0);
    expect(await billing.sweep(plus(29))).toBe(0);
    expect(await billing.sweep(plus(30))).toBe(1);
    expect((await billing.view(r.subscriptionId, plus(30))).effectiveStatus).toBe('PAYMENT_PENDING');
  });
});

describe('tek tık iptal', () => {
  const owner = (): Actor => ({ kind: 'FAMILY', id: [...accounts.users.keys()][0]! });
  const pay = async (r: { subscriptionId: string; signupToken: string }) => {
    const s = await billing.checkoutWithToken(r.subscriptionId, r.signupToken, PAY);
    await billing.fakePay(s.checkoutRef, {});
    return (
      await h.rows<{ ref: string }>(`SELECT provider_subscription_ref AS ref FROM profile.subscription WHERE id = $1`, [
        r.subscriptionId,
      ])
    )[0]!.ref;
  };

  it('KABUL: ödenmiş dönemde iptal → CANCELING, koruma yenileme tarihine kadar; tarih gelince CANCELED', async () => {
    const r = await signupAndVerify();
    const ref = await pay(r);
    const v = await billing.cancel(owner(), r.protectedPersonId);
    expect(v).toMatchObject({
      status: 'ACTIVE',
      effectiveStatus: 'CANCELING',
      protectionActive: true,
      cancelUndoable: true,
      renewsAt: null,
    });
    expect(v.until).toBe(v.cancelAt);
    expect(new Date(v.until!).getTime()).toBeGreaterThan(Date.now() + 27 * DAY);
    expect(v).not.toHaveProperty('refundEstimateMinor');
    expect([...fake.cancelAtPeriodEnd]).toEqual([ref]);
    // Cihazda koruma açık; sözleşmede olmayan durum gitmez.
    expect((await deviceConfig(r.protectedPersonId)).subscription).toMatchObject({
      status: 'ACTIVE',
      protectionActive: true,
    });
    expect(await outboxCodes()).toEqual(['F-CANCEL-CONFIRM', 'F-CANCEL-MEMBERS']);
    // İkinci basış aynı durumu döner, bildirim tekrarlanmaz.
    expect((await billing.cancel(owner(), r.protectedPersonId)).cancelAt).toBe(v.cancelAt);
    expect(await outboxCodes()).toHaveLength(2);

    const end = new Date(new Date(v.until!).getTime() + 1000);
    expect(await billing.sweep(end)).toBe(1);
    expect((await outboxCodes()).at(-1)).toBe('F-CANCEL-ENDED');
    expect((await billing.view(r.subscriptionId, end)).status).toBe('CANCELED');
    for (const kind of ['ANDROID_PHONE', 'WEAROS_WATCH']) {
      const c = await deviceConfig(r.protectedPersonId, kind, end);
      expect(c.subscription).toMatchObject({ status: 'CANCELED', protectionActive: false });
      expect(c.messages[c.subscription.messageCode!]).toBeDefined();
    }
    const late = fake.webhook({
      id: 'evt_late',
      type: 'payment.succeeded',
      created: Date.now() + 1000,
      subscriptionId: r.subscriptionId,
    });
    expect(await billing.webhook(late)).toMatchObject({ outcome: 'terminal' });
    expect((await billing.view(r.subscriptionId)).status).toBe('CANCELED');
    await expect(billing.cancel(owner(), r.protectedPersonId)).rejects.toMatchObject({ status: 404 });
  });

  it('T-113 denemede iptal: koruma hemen durur; "bugüne kadar sürer" denmez, sahip ve üyeler doğrusunu öğrenir', async () => {
    const r = await signupAndVerify();
    const v = await billing.cancel(owner(), r.protectedPersonId);
    expect(v).toMatchObject({ status: 'CANCELED', protectionActive: false });
    expect(await outboxCodes()).toEqual(['F-CANCEL-CONFIRM-NOW', 'F-CANCEL-ENDED']);
    expect(t('F-CANCEL-CONFIRM-NOW')).toBe(
      "Aboneliğiniz iptal edildi. Koruma durdu. Yardım düğmesi çalışır. Acil durumda 112'yi arayın.",
    );
  });

  it('iptal edilmiş koruma bitmeden 7 gün önce ve bittiği gün aile haber alır; son haftada iptalde hatırlatma yok', async () => {
    const r = await signupAndVerify();
    await pay(r);
    const until = plus(300, T0);
    await h.pg.query(`UPDATE profile.subscription SET renews_at = $1`, [until]);
    await billing.cancel(owner(), r.protectedPersonId);
    const sent = async () => (await outboxCodes()).slice(2);
    await billing.sweep(plus(-8, until));
    expect(await sent()).toEqual([]);
    for (const d of [-7, -6, -1]) await billing.sweep(plus(d, until));
    expect(await sent()).toEqual(['F-CANCEL-MEMBERS']);
    for (const d of [0, 1]) await billing.sweep(plus(d, until));
    expect(await sent()).toEqual(['F-CANCEL-MEMBERS', 'F-CANCEL-ENDED']);

    await billing.restart(owner(), r.protectedPersonId);
    await h.pg.query(
      `UPDATE profile.subscription SET status = 'ACTIVE', suspended_at = NULL, renews_at = $1
                      WHERE status <> 'CANCELED'`,
      [plus(5, new Date())],
    );
    await h.pg.query(`DELETE FROM event.outbox`);
    await billing.cancel(owner(), r.protectedPersonId);
    for (const x of [1, 2, 3]) await billing.sweep(plus(x, new Date()));
    expect(await outboxCodes()).toEqual(['F-CANCEL-CONFIRM', 'F-CANCEL-MEMBERS']);
  });

  it('iptal geri alınır; iptal yoksa ve sağlayıcı desteklemiyorsa 409; sağlayıcıya ulaşılamazsa 502 ve durum değişmez', async () => {
    const r = await signupAndVerify();
    await pay(r);
    await expect(billing.undoCancel(owner(), r.protectedPersonId)).rejects.toMatchObject({ status: 409 });
    fake.down = true;
    await expect(billing.cancel(owner(), r.protectedPersonId)).rejects.toMatchObject({ status: 502 });
    expect((await billing.view(r.subscriptionId)).cancelAt).toBeNull();
    fake.down = false;
    await billing.cancel(owner(), r.protectedPersonId);
    const v = await billing.undoCancel(owner(), r.protectedPersonId);
    expect(v).toMatchObject({ effectiveStatus: 'ACTIVE', cancelAt: null });
    expect(fake.cancelAtPeriodEnd.size).toBe(0);
    expect((await outboxCodes()).at(-1)).toBe('F-CANCEL-UNDONE');
    await billing.cancel(owner(), r.protectedPersonId);
    Object.defineProperty(fake, 'undoCancel', { value: undefined });
    expect((await billing.status(owner(), r.protectedPersonId)).cancelUndoable).toBe(false);
    await expect(billing.undoCancel(owner(), r.protectedPersonId)).rejects.toMatchObject({
      response: { code: 'F-ERR-CANCEL-UNDO-OFF' },
    });
  });

  it('kalan sürenin tutarı yalnız yöneticiye görünür; iade yapılmaz (E6)', async () => {
    const r = await signupAndVerify();
    await pay(r);
    await billing.cancel(owner(), r.protectedPersonId);
    const admin = await billing.status({ kind: 'ADMIN' }, r.protectedPersonId);
    expect(admin.refundEstimateMinor).toBeGreaterThan(admin.amountMinor! * 0.9); // ilk gün: dönemin tamamına yakını
    expect(admin.refundEstimateMinor).toBeLessThanOrEqual(admin.amountMinor!);
    expect(await billing.status(owner(), r.protectedPersonId)).not.toHaveProperty('refundEstimateMinor');
  });

  it('süren acil olay varken iptal: koruma sürer, olay kapanınca CANCELED (S-C-056)', async () => {
    const r = await signupAndVerify();
    const id = randomUUID();
    await h.pg.query(
      `INSERT INTO event.event (id, protected_person_id, type, priority, state, source_signal_ids, is_test)
       VALUES ($1, $2, 'SOS', 1, 'OPERATOR_QUEUE', '{}', false)`,
      [id, r.protectedPersonId],
    );
    const v = await billing.cancel(owner(), r.protectedPersonId);
    expect(v).toMatchObject({ status: 'TRIAL', effectiveStatus: 'CANCELING', protectionActive: true });
    expect(await billing.sweep(plus(1, new Date()))).toBe(0);
    await h.pg.query(`UPDATE event.event SET state = 'CLOSED', closed_at = now() WHERE id = $1`, [id]);
    expect(await billing.sweep(plus(1, new Date()))).toBe(1);
    expect((await billing.view(r.subscriptionId)).status).toBe('CANCELED');
  });

  it('yeniden başlatma: aynı kişi, deneme yok, koruma ödemeyle açılır; iptal edilmemişse 409', async () => {
    const r = await signupAndVerify();
    await expect(billing.restart(owner(), r.protectedPersonId)).rejects.toMatchObject({ status: 409 });
    await billing.cancel(owner(), r.protectedPersonId);
    const v = await billing.restart(owner(), r.protectedPersonId);
    expect(v.id).not.toBe(r.subscriptionId);
    expect(v).toMatchObject({ status: 'PAST_DUE', effectiveStatus: 'SUSPENDED', protectionActive: false });
    expect(await outboxCodes()).toEqual(['F-CANCEL-CONFIRM-NOW', 'F-CANCEL-ENDED']); // "ödeme alınamadı" yok
    await expect(billing.restart(owner(), r.protectedPersonId)).rejects.toMatchObject({ status: 409 });
    const s = await billing.checkoutForPerson(owner(), r.protectedPersonId, PAY);
    await billing.fakePay(s.checkoutRef, {});
    expect(await billing.status(owner(), r.protectedPersonId)).toMatchObject({ id: v.id, effectiveStatus: 'ACTIVE' });
    expect(await h.rows(`SELECT id FROM profile.protected_person`)).toHaveLength(1);
  });

  it('canlı kapısı kapalıyken yeniden başlatma: ödeme yolu yok, koruma açık başlar', async () => {
    const r = await signupAndVerify();
    await billing.cancel(owner(), r.protectedPersonId);
    (billing as unknown as { cfg: BillingConfig }).cfg.env.NODE_ENV = 'production';
    expect(await billing.restart(owner(), r.protectedPersonId)).toMatchObject({
      effectiveStatus: 'PAYMENT_PENDING',
      protectionActive: true,
    });
    const later = plus(40, new Date());
    expect(await billing.sweep(later)).toBe(0);
    expect((await billing.status(owner(), r.protectedPersonId, later)).protectionActive).toBe(true);
  });

  it('yalnız sahip iptal eder: MEMBER 403, başka aile 404; deneme (ödemesiz) iptal sağlayıcıya gitmez', async () => {
    const r = await billing.signup(signupBody(), 'i', T0);
    await h.pg.query(
      `INSERT INTO profile.family_member (id, protected_person_id, subject, role) VALUES (gen_random_uuid(), $1, 'member-1', 'MEMBER')`,
      [r.protectedPersonId],
    );
    await expect(billing.cancel({ kind: 'FAMILY', id: 'member-1' }, r.protectedPersonId)).rejects.toMatchObject({
      status: 403,
    });
    await expect(billing.cancel({ kind: 'FAMILY', id: 'yabancı' }, r.protectedPersonId)).rejects.toMatchObject({
      status: 404,
    });
    await billing.cancel({ kind: 'FAMILY', id: [...accounts.users.keys()][0]! }, r.protectedPersonId);
    expect(fake.canceled).toEqual([]);
    expect((await billing.view(r.subscriptionId)).status).toBe('CANCELED');
  });

  it('abonelik dışı kişi (yönetici oluşturdu) cihazda korumalı kalır', async () => {
    const p = await profile.create({ kind: 'ADMIN' }, { displayName: 'Kurumsal' });
    await h.pg.query(`DELETE FROM profile.subscription WHERE protected_person_id = $1`, [p.id]);
    expect((await deviceConfig(p.id)).subscription).toEqual({
      status: null,
      protectionActive: true,
      until: null,
      messageCode: null,
    });
  });
});
