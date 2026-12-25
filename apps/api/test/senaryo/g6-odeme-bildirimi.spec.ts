import { randomUUID } from 'node:crypto';

import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { configureHttpSecurity } from '../../src/common/http-security';
import { configureServerTimeouts } from '../../src/common/http-server';
import { ProblemFilter } from '../../src/common/problem.filter';
import { BillingController } from '../../src/modules/billing/billing.controller';
import { BillingService } from '../../src/modules/billing/billing.service';
import { ContactNoticeService } from '../../src/modules/billing/contact-notice.service';
import { effective, onPaymentEvent, type SubscriptionFacts } from '../../src/modules/billing/lifecycle';
import { MemberSignupService } from '../../src/modules/billing/member-signup.service';
import { FAKE_PAYMENT_SECRET, FakePaymentProvider, signFake } from '../../src/modules/billing/providers/fake';
import { IyzicoProvider } from '../../src/modules/billing/providers/iyzico';
import type { WebhookInput } from '../../src/modules/billing/providers/provider';
import { providersFromEnv, registryOf } from '../../src/modules/billing/providers/registry';
import { StripeProvider } from '../../src/modules/billing/providers/stripe';
import { REDIS } from '../../src/modules/signal/idempotency.store';
import { createHarness, type Harness } from '../support/harness';
import {
  ago,
  ahead,
  audits,
  clearHooks,
  codes,
  config,
  DAY,
  errorOf,
  hooks,
  HOUR,
  IYZ,
  iyzicoHook,
  MIN,
  PAY,
  row,
  setSub,
  signup,
  signupBody,
  STRIPE,
  stripeHook,
  subCodes,
  SUSPENDED,
  type World,
  world,
} from './g6-kurulum';

/** g6: ödeme sayfası, sağlayıcı bildirimleri, sıra ve tekrar, sağlayıcı kesintisi (S-C-018 … S-C-038). */
let h: Harness;
let w: World;
beforeAll(async () => {
  h = await createHarness();
});
beforeEach(async () => {
  await h.reset();
  await clearHooks(h);
  w = world(h);
});
afterAll(async () => {
  await h.close();
});

type Reply = [number, unknown] | Error;
interface Http {
  calls: { url: string; method: string }[];
  /** Yol parçası → sıradaki yanıtlar; biten listede sonuncusu yinelenir. */
  replies: Record<string, Reply[]>;
  fetch: typeof fetch;
}
function http(replies: Record<string, Reply[]>): Http {
  const calls: Http['calls'] = [];
  return {
    calls,
    replies,
    fetch: (async (url: string, init: RequestInit) => {
      calls.push({ url: String(url), method: init.method ?? 'GET' });
      const key = Object.keys(replies).find((k) => String(url).includes(k));
      const list = key ? replies[key]! : [];
      const r = list.length > 1 ? list.shift()! : list[0];
      if (!r || r instanceof Error) throw r ?? new Error(`beklenmeyen çağrı ${url}`);
      return new Response(JSON.stringify(r[1]), { status: r[0] });
    }) as unknown as typeof fetch,
  };
}
const NET = new TypeError('fetch failed');
const TIMEOUT = new DOMException('The operation was aborted due to timeout', 'TimeoutError') as unknown as Error;

const stripeWorld = (replies: Record<string, Reply[]> = {}) => {
  const x = http({ '/checkout/sessions': [[200, { id: 'cs_1', url: 'https://stripe.test/cs_1' }]], ...replies });
  w = world(h, registryOf({ US: new StripeProvider(STRIPE, x.fetch) }));
  return x;
};
const iyzicoWorld = (replies: Record<string, Reply[]>) => {
  const x = http(replies);
  w = world(h, registryOf({ TR: new IyzicoProvider(IYZ, x.fetch) }));
  return x;
};
const form = (token: string): Reply => [200, { status: 'success', token, checkoutFormContent: '<script></script>' }];
const result = (subscriptionStatus: string, referenceCode: string): Reply => [
  200,
  { status: 'success', data: { subscriptionStatus, referenceCode, customerReferenceCode: 'cus-1' } },
];
const OK_URL = (id: string) => `http://web/kayit/tamam?sub=${id}`;
const FAIL_URL = (id: string) => `http://web/kayit?adim=odeme&sub=${id}&hata=1`;

const fakeHook = (id: string, type: string, created: Date, subscriptionId?: string, extra: object = {}) =>
  w.fake.webhook({ id, type, created: created.getTime(), subscriptionId, ...extra } as never);
/** Amire giden ödeme uyarıları (olay ve kişi taşımaz: konsol "SOS olayı aç" önermesin). */
const reviews = async () => {
  const xs = await h.rows<{ event_id: string; protected_person_id: string | null; persistent: boolean }>(
    "SELECT event_id, protected_person_id, persistent FROM event.supervisor_alert WHERE code = 'O-PAYMENT-REVIEW' ORDER BY at",
  );
  expect(xs.every((x) => !x.protected_person_id && !x.persistent)).toBe(true);
  return xs.map((x) => x.event_id);
};
/** Sahte sağlayıcıyla ödenmiş abonelik; son sağlayıcı olayı `at`. */
const active = async (at = new Date()) => {
  const r = await signup(w);
  await w.billing.webhook(
    fakeHook(`paid-${r.subscriptionId}`, 'checkout.completed', at, r.subscriptionId, {
      subscriptionRef: `ref-${r.subscriptionId}`,
      periodEnd: at.getTime() + 30 * DAY,
    }),
    at,
  );
  expect((await row(w, r)).status).toBe('ACTIVE');
  await h.pg.exec('DELETE FROM event.outbox');
  return r;
};

describe('Stripe ödeme sayfası', () => {
  const session = (sub: string, payment_status: string, id = 'cs_1') => ({
    id,
    client_reference_id: sub,
    subscription: 'sub_1',
    customer: 'cus_1',
    payment_status,
  });
  const invoice = (end: Date, extra: object = {}) => ({
    customer: 'cus_1',
    parent: { subscription_details: { subscription: 'sub_1' } },
    lines: { data: [{ period: { end: Math.floor(end.getTime() / 1000) } }] },
    ...extra,
  });

  it.each([
    { payment_status: 'unpaid', outcome: 'ignored', status: 'TRIAL' },
    { payment_status: 'paid', outcome: 'applied', status: 'ACTIVE' },
    { payment_status: 'no_payment_required', outcome: 'applied', status: 'ACTIVE' },
  ])(
    'S-C-018: checkout.session.completed payment_status=$payment_status → $outcome, $status; referans bağlanır',
    async ({ payment_status, outcome, status }) => {
      stripeWorld();
      const r = await signup(w, { country: 'US' });
      const res = await w.billing.webhook(
        stripeHook('checkout.session.completed', session(r.subscriptionId, payment_status), new Date()),
      );
      expect(res).toEqual({ received: true, duplicate: false, outcome });
      expect(await row(w, r)).toMatchObject({ status, provider: 'STRIPE', provider_subscription_ref: 'sub_1' });
    },
  );

  it.each([
    { next: 'invoice.paid', outcome: 'applied', status: 'ACTIVE' },
    { next: 'checkout.session.expired', outcome: 'unmatched', status: 'TRIAL' },
    { next: null, outcome: null, status: 'TRIAL' },
  ])('S-C-018: ödenmemiş oturumdan sonra $next → $status', async ({ next, outcome, status }) => {
    stripeWorld();
    const r = await signup(w, { country: 'US' });
    const t = new Date();
    await w.billing.webhook(stripeHook('checkout.session.completed', session(r.subscriptionId, 'unpaid'), t));
    if (next) {
      const body = next === 'invoice.paid' ? invoice(ahead(30 * DAY)) : session(r.subscriptionId, 'unpaid');
      expect((await w.billing.webhook(stripeHook(next, body, ahead(5000, t)))).outcome).toBe(outcome);
    }
    const v = await w.billing.view(r.subscriptionId);
    expect(v).toMatchObject({ status, protectionActive: true });
    expect(await subCodes(w)).toEqual([]);
  });

  it.each([
    { sira: 'doğru (invoice.paid önce)', first: 'invoice' },
    { sira: 'ters (checkout önce)', first: 'checkout' },
  ])('S-C-025: $sira → ACTIVE ve yenileme tarihi dolu', async ({ first }) => {
    stripeWorld();
    const r = await signup(w, { country: 'US' });
    const t = new Date(Math.floor(Date.now() / 1000) * 1000);
    const end = ahead(30 * DAY, t);
    const inv = () =>
      w.billing.webhook(
        stripeHook(
          'invoice.paid',
          invoice(end, {
            parent: {
              subscription_details: { subscription: 'sub_1', metadata: { subscriptionId: r.subscriptionId } },
            },
          }),
          t,
        ),
      );
    const cs = () =>
      w.billing.webhook(stripeHook('checkout.session.completed', session(r.subscriptionId, 'paid'), ahead(1000, t)));
    const outcomes = first === 'invoice' ? [(await inv()).outcome, (await cs()).outcome] : [(await cs()).outcome];
    if (first === 'checkout') outcomes.push((await inv()).outcome);
    expect(outcomes).toEqual(first === 'invoice' ? ['applied', 'applied'] : ['applied', 'stale']);
    const v = await w.billing.view(r.subscriptionId);
    expect(v.effectiveStatus).toBe('ACTIVE');
    // Eski olay yok sayılsa da tarih boş kalmaz: paketten hesaplanır (bir ay ± 3 gün).
    expect(Math.abs(new Date(v.renewsAt!).getTime() - end.getTime())).toBeLessThan(3 * DAY);
    expect(v.until).toBe(v.renewsAt);
  });

  it.each([
    { fark: -301, ok: false },
    { fark: -300, ok: true },
    { fark: -299, ok: true },
    { fark: 299, ok: true },
    { fark: 300, ok: true },
    { fark: 301, ok: false },
  ])('S-C-028: imza anı farkı $fark sn → kabul $ok', async ({ fark, ok }) => {
    stripeWorld();
    const r = await signup(w, { country: 'US' });
    const now = new Date(Math.floor(Date.now() / 1000) * 1000);
    const hook = stripeHook(
      'checkout.session.completed',
      session(r.subscriptionId, 'paid'),
      now,
      ahead(fark * 1000, now),
    );
    expect(await errorOf(w.billing.webhook(hook, now))).toBe(ok ? 'ok' : '400:A-ERR-SIGNATURE');
    expect((await row(w, r)).status).toBe(ok ? 'ACTIVE' : 'TRIAL');
    expect(await hooks(w)).toHaveLength(ok ? 1 : 0);
  });

  it.each(['charge.refunded', 'charge.dispute.created', 'charge.dispute.closed'])(
    'S-C-030: %s → 200, abonelik ve koruma değişmez, olay kaydı kalır, aileye bildirim yok',
    async (type) => {
      stripeWorld();
      const r = await signup(w, { country: 'US' });
      await w.billing.webhook(stripeHook('checkout.session.completed', session(r.subscriptionId, 'paid'), new Date()));
      const res = await w.billing.webhook(
        stripeHook(type, { id: 'ch_1', customer: 'cus_1', payment_intent: 'pi_1' }, ahead(5000)),
      );
      expect(res).toMatchObject({ received: true, duplicate: false });
      expect(res.outcome).not.toBe('applied');
      expect(await w.billing.view(r.subscriptionId)).toMatchObject({ effectiveStatus: 'ACTIVE' });
      expect((await hooks(w)).filter((x) => x.type === type)).toHaveLength(1);
      expect(await codes(w)).toEqual([]);
    },
  );

  it('S-C-030: iade olayı müşterinin aboneliğine bağlanır', async () => {
    stripeWorld();
    const r = await signup(w, { country: 'US' });
    await w.billing.webhook(stripeHook('checkout.session.completed', session(r.subscriptionId, 'paid'), new Date()));
    await w.billing.webhook(stripeHook('charge.refunded', { id: 'ch_1', customer: 'cus_1' }, ahead(5000)));
    const [last] = (await hooks(w)).filter((x) => x.type === 'charge.refunded');
    expect(last!.subscription_id).toBe(r.subscriptionId);
    expect(await audits(w, r, 'subscription.charge_reversed')).toBe(1);
  });

  it.each([
    { govde: 'charge', object: { id: 'dp_1', charge: 'ch_1', payment_intent: 'pi_1' }, yol: '/charges/ch_1' },
    { govde: 'payment_intent', object: { id: 'dp_1', payment_intent: 'pi_1' }, yol: '/payment_intents/pi_1' },
  ])('S-C-030: müşterisiz ters ibraz → $govde üzerinden aboneliğe bağlanır', async ({ object, yol }) => {
    const x = stripeWorld({ [yol]: [[200, { customer: 'cus_1' }]] });
    const r = await signup(w, { country: 'US' });
    await w.billing.webhook(stripeHook('checkout.session.completed', session(r.subscriptionId, 'paid'), new Date()));
    const before = await row(w, r);
    await w.billing.webhook(stripeHook('charge.dispute.created', object, ahead(5000)));
    expect(x.calls.at(-1)!.url).toContain(yol);
    const [last] = (await hooks(w)).filter((y) => y.type === 'charge.dispute.created');
    expect(last!.subscription_id).toBe(r.subscriptionId);
    expect(await row(w, r)).toMatchObject({ status: 'ACTIVE', provider_customer_ref: before.provider_customer_ref });
  });

  it('S-C-030: ters ibrazın müşterisi okunamazsa bildirim yine 200 ve kayıtlı (Stripe ucu kapatmasın)', async () => {
    stripeWorld({ '/charges/ch_1': [NET] });
    const res = await w.billing.webhook(
      stripeHook('charge.dispute.created', { id: 'dp_1', charge: 'ch_1' }, new Date()),
    );
    expect(res).toMatchObject({ received: true, outcome: 'unmatched' });
    expect(await hooks(w)).toHaveLength(1);
    expect(await reviews()).toEqual([]);
  });

  it('S-C-030: çift tahsilatın iadesi (başka müşteri kimliği) aynı aboneliğe bağlanır, aboneliğin müşterisi değişmez', async () => {
    stripeWorld({ '/subscriptions/sub_2': [[200, { status: 'canceled' }]] });
    const r = await signup(w, { country: 'US' });
    const t = new Date();
    for (const n of [1, 2])
      await w.billing.webhook(
        stripeHook(
          'checkout.session.completed',
          { ...session(r.subscriptionId, 'paid', `cs_${n}`), subscription: `sub_${n}`, customer: `cus_${n}` },
          ahead(n * 1000, t),
        ),
      );
    await w.billing.webhook(stripeHook('charge.refunded', { id: 'ch_2', customer: 'cus_2' }, ahead(5000)));
    expect((await hooks(w)).find((x) => x.type === 'charge.refunded')!.subscription_id).toBe(r.subscriptionId);
    expect(await row(w, r)).toMatchObject({ status: 'ACTIVE', provider_customer_ref: 'cus_1' });
  });

  it.each([
    { kesinti: 'ağ hatası', reply: NET },
    { kesinti: 'zaman aşımı', reply: TIMEOUT },
    { kesinti: 'HTTP 500', reply: [500, {}] as Reply },
    { kesinti: 'eksik yanıt', reply: [200, { id: 'cs_9' }] as Reply },
  ])('S-C-037: checkout sırasında $kesinti → 502; durum ve ödeme sayfası değişmez', async ({ reply }) => {
    stripeWorld({ '/checkout/sessions': [reply] });
    const r = await signup(w, { country: 'US' });
    const before = await row(w, r);
    expect(await errorOf(w.billing.checkoutWithToken(r.subscriptionId, r.signupToken, PAY))).toBe(
      '502:F-ERR-PROVIDER-UNREACHABLE',
    );
    expect(await row(w, r)).toEqual(before);
    expect(await h.rows('SELECT 1 FROM profile.checkout_session')).toHaveLength(0);
    expect((await config(w, r.protectedPersonId)).body.subscription.protectionActive).toBe(true);
  });

  it('S-C-037: iki sağlayıcının her çağrısı zaman aşımıyla yapılır', async () => {
    const signals: unknown[] = [];
    const fake = (async (_: string, init: RequestInit) => {
      signals.push(init.signal);
      return Response.json({
        status: 'success',
        id: 'cs_1',
        url: 'https://x',
        token: 'tok',
        checkoutFormContent: '<i>',
      });
    }) as typeof fetch;
    const req = {
      subscriptionId: randomUUID(),
      plan: { code: 'STANDARD', providerPriceRef: 'p' },
      customer: { email: 'a@example.com', phone: '+905551112233', firstName: 'A', lastName: 'B' },
      successUrl: 'http://web/ok',
      cancelUrl: 'http://web/iptal',
      callbackUrl: 'http://api/cb',
    };
    for (const p of [new StripeProvider(STRIPE, fake), new IyzicoProvider(IYZ, fake)]) {
      await p.createCheckout(req);
      await p.fetchSubscription('sub_1');
      await p.cancel('sub_1');
    }
    expect(signals).toHaveLength(6);
    expect(signals.every((s) => s instanceof AbortSignal)).toBe(true);
  });
});

describe('iki sekmede ödeme (S-C-020)', () => {
  it.each([
    { sira: 'yalnız eski sekme', order: [0] },
    { sira: 'yalnız yeni sekme', order: [1] },
    { sira: 'önce eski, sonra yeni', order: [0, 1] },
    { sira: 'önce yeni, sonra eski', order: [1, 0] },
  ])('S-C-020: FAKE, $sira → abonelik açılır; ikinci ödeme çift tahsilat', async ({ order }) => {
    const r = await signup(w);
    const refs = [
      (await w.billing.checkoutWithToken(r.subscriptionId, r.signupToken, PAY)).checkoutRef,
      (await w.billing.checkoutWithToken(r.subscriptionId, r.signupToken, PAY)).checkoutRef,
    ];
    const out = [];
    for (const i of order) out.push((await w.billing.fakePay(refs[i]!, {})).outcome);
    expect(out).toEqual(['applied', 'double_charge'].slice(0, order.length));
    expect((await w.billing.view(r.subscriptionId)).effectiveStatus).toBe('ACTIVE');
    const done = await h.rows<{ ref: string; double_charge: boolean }>(
      'SELECT ref, double_charge FROM profile.checkout_session WHERE completed_at IS NOT NULL',
    );
    expect(done.filter((x) => !x.double_charge).map((x) => x.ref)).toEqual([refs[order[0]!]]);
    expect(done.filter((x) => x.double_charge)).toHaveLength(order.length - 1);
    // İkinci sağlayıcı aboneliği kapatılır: aile her ay iki kez ödemez.
    expect(w.fake.canceled).toHaveLength(order.length - 1);
    expect(await audits(w, r, 'subscription.double_charge')).toBe(order.length - 1);
  });

  it('S-C-020: iyzico, eski sekmenin ödemesi eşleşir; yenilemesi de o aboneliğe işlenir', async () => {
    iyzicoWorld({
      '/checkoutform/initialize': [form('tok-1'), form('tok-2')],
      '/checkoutform/tok-1': [result('ACTIVE', 'isub-1')],
    });
    const r = await signup(w);
    for (const ref of ['tok-1', 'tok-2'])
      expect((await w.billing.checkoutWithToken(r.subscriptionId, r.signupToken, PAY)).checkoutRef).toBe(ref);
    expect(await w.billing.iyzicoCallback('tok-1')).toBe(OK_URL(r.subscriptionId));
    expect(await row(w, r)).toMatchObject({ status: 'ACTIVE', provider_subscription_ref: 'isub-1' });
    const first = (await w.billing.view(r.subscriptionId)).renewsAt!;
    const next = ahead(DAY, new Date(first));
    // İmza doğrulaması bugünün saatini kullanır; yenileme anı `apply` ile verilir.
    const ev = new IyzicoProvider(IYZ, fetch, () => next).parseWebhook(iyzicoHook('success', 'isub-1', 'ord-2', next));
    expect((await w.billing.apply(ev, next)).outcome).toBe('applied');
    expect(new Date((await w.billing.view(r.subscriptionId)).renewsAt!).getTime()).toBeGreaterThan(next.getTime());
  });

  it('S-C-020: iyzico, iki sekme de ödendi → ikinci abonelik iyzico’da kapatılır', async () => {
    const x = iyzicoWorld({
      '/checkoutform/initialize': [form('tok-1'), form('tok-2')],
      '/checkoutform/tok-1': [result('ACTIVE', 'isub-1')],
      '/checkoutform/tok-2': [result('ACTIVE', 'isub-2')],
      '/subscriptions/isub-2/cancel': [[200, { status: 'success' }]],
    });
    const r = await signup(w);
    for (let i = 0; i < 2; i++) await w.billing.checkoutWithToken(r.subscriptionId, r.signupToken, PAY);
    await w.billing.iyzicoCallback('tok-2');
    expect(await w.billing.iyzicoCallback('tok-1')).toBe(OK_URL(r.subscriptionId));
    expect(await row(w, r)).toMatchObject({ status: 'ACTIVE', provider_subscription_ref: 'isub-2' });
    expect(await audits(w, r, 'subscription.double_charge')).toBe(1);
    // tok-2 önce ödendi: kapatılması gereken isub-1 (kapatma iyzico'ya ulaşamadı, sırada bekliyor).
    expect(await h.rows('SELECT provider_subscription_ref AS ref, done_at FROM profile.provider_cancel')).toEqual([
      { ref: 'isub-1', done_at: null },
    ]);
    x.replies['/subscriptions/isub-1/cancel'] = [[200, { status: 'success' }]];
    await w.billing.sweep(ahead(HOUR));
    expect(await h.rows('SELECT 1 FROM profile.provider_cancel WHERE done_at IS NOT NULL')).toHaveLength(1);
    expect((await w.billing.view(r.subscriptionId)).effectiveStatus).toBe('ACTIVE');
  });

  // Denetçi eksiği: ikinci ödeme ve eşleşmeyen ödeme yalnız günlükte kalıyordu, iade unutulabilirdi.
  it('S-C-020: çift tahsilat → amire bir uyarı; aynı ödemenin öbür bildirimi ikincisini üretmez', async () => {
    iyzicoWorld({
      '/checkoutform/initialize': [form('tok-1'), form('tok-2')],
      '/checkoutform/tok-1': [result('ACTIVE', 'isub-1')],
      '/checkoutform/tok-2': [result('ACTIVE', 'isub-2')],
      '/subscriptions/isub-2': [[200, { status: 'success' }]],
    });
    const r = await signup(w);
    for (let i = 0; i < 2; i++) await w.billing.checkoutWithToken(r.subscriptionId, r.signupToken, PAY);
    await w.billing.iyzicoCallback('tok-1');
    expect(await reviews()).toEqual([]);
    await w.billing.iyzicoCallback('tok-2');
    expect(await reviews()).toEqual([`subscription:${r.subscriptionId}`]);
    await w.billing.iyzicoCallback('tok-2');
    expect((await w.billing.webhook(iyzicoHook('success', 'isub-2', 'ord-2'))).outcome).toBe('double_charge');
    expect(await reviews()).toHaveLength(1);
    // Kapatılamayan ikinci abonelik ertesi ay yine tahsil ederse yeni uyarı.
    const next = ahead(30 * DAY);
    const ev = new IyzicoProvider(IYZ, fetch, () => next).parseWebhook(iyzicoHook('success', 'isub-2', 'ord-3', next));
    await w.billing.apply(ev, next);
    expect(await reviews()).toHaveLength(2);
  });

  it('S-C-020: eşleşmeyen ödeme → 30 dakika sonra amire bir uyarı (iki API kopyasında da)', async () => {
    const other = world(h, registryOf({ TR: w.fake }));
    const hook = fakeHook('evt-sahipsiz', 'payment.succeeded', new Date(), undefined, { subscriptionRef: 'ref-yok' });
    expect((await w.billing.webhook(hook)).outcome).toBe('unmatched');
    await w.billing.webhook(
      fakeHook('evt-ret', 'payment.failed', new Date(), undefined, { subscriptionRef: 'ref-yok' }),
    );
    await w.billing.sweep(ahead(29 * MIN));
    expect(await reviews()).toEqual([]);
    await Promise.all([w, other].map((x) => x.billing.sweep(ahead(31 * MIN))));
    await w.billing.sweep(ahead(DAY));
    expect(await reviews()).toEqual(['payment:FAKE:evt-sahipsiz']); // tahsil edilmemiş ödeme uyarı değildir
  });

  it('S-C-020: Stripe client_reference_id ile eşleşir, sayfa kaydı olmasa da', async () => {
    stripeWorld();
    const r = await signup(w, { country: 'US' });
    const res = await w.billing.webhook(
      stripeHook(
        'checkout.session.completed',
        { id: 'cs_eski', client_reference_id: r.subscriptionId, subscription: 'sub_9', payment_status: 'paid' },
        new Date(),
      ),
    );
    expect(res.outcome).toBe('applied');
    expect((await row(w, r)).status).toBe('ACTIVE');
  });
});

describe('tekrar, eşzamanlılık, sıra', () => {
  it.each([
    { tekrar: 2, aralik: 0 },
    { tekrar: 5, aralik: 10_000 },
    { tekrar: 50, aralik: 0 },
    { tekrar: 3, aralik: DAY },
  ])('S-C-021: aynı olay $tekrar kez, $aralik ms arayla → bir kez işlenir', async ({ tekrar, aralik }) => {
    const r = await active(ago(DAY));
    const t = new Date();
    const hook = fakeHook('evt-tekrar', 'payment.failed', t, r.subscriptionId);
    const out = [];
    for (let i = 0; i < tekrar; i++) out.push(await w.billing.webhook(hook, ahead(i * aralik, t)));
    expect(out[0]).toEqual({ received: true, duplicate: false, outcome: 'applied' });
    expect(out.slice(1).every((x) => x.duplicate && x.outcome === 'duplicate')).toBe(true);
    expect((await hooks(w)).filter((x) => x.type === 'payment.failed')).toHaveLength(1);
    expect(await audits(w, r, 'subscription.payment_failed')).toBe(1);
    expect(await subCodes(w)).toEqual(['F-SUB-PAY']);
    // Tekrar teslim bekleme süresini uzatmaz.
    expect((await row(w, r)).grace_until).toEqual(ahead(7 * DAY, t));
  });

  it.each([2, 10, 50])('S-C-022: aynı olay %i paralel istekle → tam 1 işlenir, hata yok', async (n) => {
    const r = await active(ago(DAY));
    const hook = fakeHook('evt-paralel', 'payment.failed', new Date(), r.subscriptionId);
    const out = await Promise.all(Array.from({ length: n }, () => w.billing.webhook(hook)));
    expect(out.filter((x) => x.outcome === 'applied')).toHaveLength(1);
    expect(out.filter((x) => x.outcome === 'duplicate')).toHaveLength(n - 1);
    expect(await audits(w, r, 'subscription.payment_failed')).toBe(1);
    expect(await subCodes(w)).toEqual(['F-SUB-PAY']);
  });

  it.each([
    { yas: '1 sn', ms: 1000 },
    { yas: '1 gün', ms: DAY },
    { yas: '30 gün', ms: 30 * DAY },
  ])('S-C-023: $yas eski ödeme hatası etkin aboneliği bozmaz', async ({ ms }) => {
    const t = new Date();
    const r = await active(t);
    const res = await w.billing.webhook(fakeHook('evt-eski', 'payment.failed', ago(ms, t), r.subscriptionId), t);
    expect(res).toMatchObject({ duplicate: false, outcome: 'stale' });
    expect(await w.billing.view(r.subscriptionId)).toMatchObject({ effectiveStatus: 'ACTIVE' });
    expect(await codes(w)).toEqual([]);
  });

  it.each([
    { gecikme: '6 gün 23 sa', ms: 7 * DAY - HOUR },
    { gecikme: '7 gün', ms: 7 * DAY },
    { gecikme: '8 gün', ms: 8 * DAY },
    { gecikme: '30 gün', ms: 30 * DAY },
  ])('S-C-024: $gecikme geç ulaşan ödeme hatası → bekleme bildirimden sayılır, 7 gün koruma', async ({ ms }) => {
    const now = new Date();
    const r = await active(ago(ms + DAY, now));
    // Yenileme tarihi geçmişte kalmasın: mutabakat bu testin konusu değil.
    await setSub(w, r, { renews_at: ahead(DAY, now) });
    const res = await w.billing.webhook(fakeHook('evt-gec', 'payment.failed', ago(ms, now), r.subscriptionId), now);
    expect(res.outcome).toBe('applied');
    for (const d of [0, 1, 6.9]) {
      const at = ahead(d * DAY, now);
      await w.billing.sweep(at);
      expect(await w.billing.view(r.subscriptionId, at)).toMatchObject({
        effectiveStatus: 'PAYMENT_PENDING',
        protectionActive: true,
      });
      expect((await config(w, r.protectedPersonId, 'WEAROS_WATCH', at)).body.subscription.messageCode).not.toBe(
        'W-SUB-OFF',
      );
    }
    expect(await subCodes(w)).toEqual(['F-SUB-PAY']);
    await w.billing.sweep(ahead(7 * DAY, now));
    expect(await subCodes(w)).toEqual(['F-SUB-PAY', 'F-SUB-SUSPENDED']);
  });
});

describe('imza ve gövde', () => {
  const nothingWritten = async (r: { subscriptionId: string }) => {
    expect(await hooks(w)).toHaveLength(0);
    expect((await row(w, r)).status).toBe('TRIAL');
  };

  it.each([
    { durum: 'başlık yok', headers: {}, code: 'A-ERR-SIGNATURE-MISSING' },
    { durum: 'yanlış hex', headers: { 'x-fake-signature': 'ab'.repeat(32) }, code: 'A-ERR-SIGNATURE' },
    { durum: 'hex değil', headers: { 'x-fake-signature': 'merhaba dünya' }, code: 'A-ERR-SIGNATURE' },
    { durum: 'kısa hex', headers: { 'x-fake-signature': 'ab' }, code: 'A-ERR-SIGNATURE' },
  ])('S-C-026: $durum → 400 $code, satır yazılmaz', async ({ headers, code }) => {
    const r = await signup(w);
    const good = fakeHook('evt-1', 'checkout.completed', new Date(), r.subscriptionId);
    expect(await errorOf(w.billing.webhook({ ...good, headers: headers as WebhookInput['headers'] }))).toBe(
      `400:${code}`,
    );
    await nothingWritten(r);
  });

  it('S-C-026: iki sağlayıcının başlığı birlikte → bozuk olan geçerliyi taşıyamaz, 400', async () => {
    w = world(h, registryOf({ TR: new IyzicoProvider(IYZ, fetch), US: new StripeProvider(STRIPE, fetch) }));
    const r = await signup(w);
    const object = { client_reference_id: r.subscriptionId, payment_status: 'paid', subscription: 'sub_1' };
    const s = stripeHook('checkout.session.completed', object, new Date());
    const both = { ...s, headers: { ...s.headers, 'x-iyz-signature-v3': 'ab'.repeat(32) } };
    expect(await errorOf(w.billing.webhook(both))).toBe('400:A-ERR-SIGNATURE');
    // Geçersiz Stripe imzası + geçerli iyzico: gövde yalnız kendi imzasıyla okunur, Stripe olayı işlenmez.
    const i = iyzicoHook('success', 'yok', 'ord-1');
    const mixed = { ...i, headers: { ...i.headers, 'stripe-signature': 't=1,v1=ab' } };
    expect((await w.billing.webhook(mixed)).outcome).toBe('unmatched');
    expect((await row(w, r)).status).toBe('TRIAL');
  });

  // İmza ham gövde üzerinden: bozuk gövde de doğru imzalanabilir.
  const signed = (raw: string): WebhookInput => ({
    rawBody: Buffer.from(raw),
    headers: { 'x-fake-signature': signFake(raw) },
  });
  it.each([
    { govde: 'JSON değil', raw: 'merhaba', want: '400:A-ERR-SIGNATURE' },
    { govde: 'boş', raw: '', want: '400:A-ERR-SIGNATURE' },
    { govde: 'dizi', raw: '[]', want: '400:A-ERR-SIGNATURE' },
    { govde: 'null', raw: 'null', want: '400:A-ERR-SIGNATURE' },
    { govde: 'id yok', raw: '{"type":"checkout.completed"}', want: '400:A-ERR-FIELD-REQUIRED' },
  ])('S-C-027: doğru imzalı ama $govde gövde → $want, satır yazılmaz', async ({ raw, want }) => {
    const r = await signup(w);
    expect(await errorOf(w.billing.webhook(signed(raw)))).toBe(want);
    await nothingWritten(r);
  });

  it.each(['1 OR 1=1', '', '../..', randomUUID()])(
    'S-C-027 / S-C-029: eşleşmeyen subscriptionId "%s" → 200 unmatched, kimse etkinleşmez, satır kalır',
    async (subscriptionId) => {
      const r = await signup(w);
      const raw = JSON.stringify({ id: 'evt-yok', type: 'checkout.completed', created: Date.now(), subscriptionId });
      expect((await w.billing.webhook(signed(raw))).outcome).toBe('unmatched');
      expect(await hooks(w)).toEqual([{ type: 'checkout.completed', outcome: 'unmatched', subscription_id: null }]);
      expect((await row(w, r)).status).toBe('TRIAL');
    },
  );

  it('S-C-026 / S-C-027: HTTP: hatalı istek 4xx problem+json, 5xx yok; satır yazılmaz', async () => {
    const r = await signup(w);
    @Module({
      controllers: [BillingController],
      providers: [
        { provide: BillingService, useValue: w.billing },
        { provide: MemberSignupService, useValue: {} },
        { provide: ContactNoticeService, useValue: {} },
        { provide: REDIS, useValue: h.redis },
      ],
    })
    class App {}
    const app = await NestFactory.create(App, { logger: false, rawBody: true, abortOnError: false });
    configureHttpSecurity(app, {});
    app.useGlobalFilters(new ProblemFilter());
    configureServerTimeouts(app.getHttpServer(), {}); // main.ts ile aynı: 5 sn boşta kapanan bağlantı ECONNRESET verir (S-B-001)
    await app.listen(0, '127.0.0.1');
    const { port } = app.getHttpServer().address() as { port: number };
    const post = async (raw: string, headers: Record<string, string> = { 'x-fake-signature': signFake(raw) }) => {
      const res = await fetch(`http://127.0.0.1:${port}/webhooks/payments`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: raw,
      });
      const body = (await res.json()) as { code?: string };
      return `${res.status}${body.code ? `:${body.code}` : ''}`;
    };
    const ok = { id: 'evt-1', type: 'checkout.completed', created: Date.now(), subscriptionId: r.subscriptionId };
    try {
      expect(await post(JSON.stringify(ok), {})).toBe('400:A-ERR-SIGNATURE-MISSING');
      expect(await post(JSON.stringify(ok), { 'x-fake-signature': 'hex-degil' })).toBe('400:A-ERR-SIGNATURE');
      expect(await post('merhaba')).toBe('400:A-ERR-BODY-NOT-JSON');
      expect(await post('')).toMatch(/^400:A-ERR-/);
      expect(await post('[]')).toBe('400:A-ERR-SIGNATURE');
      expect(await post('{"type":"checkout.completed"}')).toBe('400:A-ERR-FIELD-REQUIRED');
      expect(await post(JSON.stringify({ ...ok, dolgu: 'x'.repeat(150_000) }))).toBe('413');
      await nothingWritten(r);
      expect(await post(JSON.stringify(ok))).toBe('200'); // aynı kurulumda geçerli bildirim işlenir
      expect((await row(w, r)).status).toBe('ACTIVE');
    } finally {
      await app.close();
    }
  });

  it('S-C-029: eşleşmeyen olay yeniden gelince duplicate; yeni olay kimliğiyle gelen ödeme işlenir', async () => {
    const r = await signup(w);
    const ref = `ref-${r.subscriptionId}`;
    const t = new Date();
    const early = fakeHook('evt-erken', 'payment.succeeded', t, undefined, { subscriptionRef: ref });
    expect((await w.billing.webhook(early)).outcome).toBe('unmatched');
    expect(await w.billing.webhook(early)).toMatchObject({ duplicate: true, outcome: 'duplicate' });
    expect((await row(w, r)).status).toBe('TRIAL');
    const bind = fakeHook('evt-bag', 'checkout.completed', ahead(1000, t), r.subscriptionId, { subscriptionRef: ref });
    expect((await w.billing.webhook(bind)).outcome).toBe('applied');
    expect((await row(w, r)).status).toBe('ACTIVE');
  });
});

describe('iyzico dönüşü', () => {
  const open = async (status: Reply[]) => {
    const x = iyzicoWorld({ '/checkoutform/initialize': [form('tok-1')], '/checkoutform/tok-1': status });
    const r = await signup(w);
    await w.billing.checkoutWithToken(r.subscriptionId, r.signupToken, PAY);
    return { r, x };
  };

  it.each([
    { kesinti: 'ağ hatası', reply: NET },
    { kesinti: 'zaman aşımı', reply: TIMEOUT },
    { kesinti: 'HTTP 500', reply: [500, {}] as Reply },
    { kesinti: 'status≠success', reply: [200, { status: 'failure', errorCode: '10' }] as Reply },
  ])('S-C-031: sonuç okunurken $kesinti → hata sayfası, kayıt yok; aynı token yeniden okununca açılır', async (c) => {
    const { r } = await open([c.reply, result('ACTIVE', 'isub-1')]);
    expect(await w.billing.iyzicoCallback('tok-1')).toBe(FAIL_URL(r.subscriptionId));
    expect(await hooks(w)).toHaveLength(0);
    expect((await row(w, r)).status).toBe('TRIAL');
    expect(await w.billing.iyzicoCallback('tok-1')).toBe(OK_URL(r.subscriptionId));
    expect((await row(w, r)).status).toBe('ACTIVE');
  });

  it('S-C-031: sonucu okunamayan ödeme sayfası taramada yeniden sorulur', async () => {
    const { r } = await open([NET, result('ACTIVE', 'isub-1')]);
    await w.billing.iyzicoCallback('tok-1');
    for (const m of [1, 10, 60, 24 * 60]) await w.billing.sweep(ahead(m * MIN));
    expect((await row(w, r)).status).toBe('ACTIVE');
  });

  it('S-C-031: tarayıcı dönmeden gelen ödeme bildirimi aboneliği açar', async () => {
    const { r } = await open([result('ACTIVE', 'isub-1')]);
    await w.billing.webhook(iyzicoHook('success', 'isub-1', 'ord-1'));
    for (const m of [1, 10, 60, 24 * 60]) await w.billing.sweep(ahead(m * MIN));
    expect((await row(w, r)).status).toBe('ACTIVE');
    // Erken gelen bildirim sonradan bağlanır: amire "eşleşmeyen ödeme" gitmez.
    expect((await hooks(w)).map((x) => x.subscription_id)).toEqual([r.subscriptionId, r.subscriptionId]);
    expect(await reviews()).toEqual([]);
  });

  const asked = (x: Http) => x.calls.filter((c) => c.url.includes('/checkoutform/tok-1')).length;

  it('S-C-031: eşleşmeyen bildirim bekleyen sayfayı hemen sordurur (artan aralık beklenmez)', async () => {
    const { r, x } = await open([[200, { status: 'failure' }]]);
    for (const m of [2, 4, 8, 16, 32, 64]) await w.billing.sweep(ahead(m * MIN));
    const n = asked(x);
    x.replies['/checkoutform/tok-1'] = [result('ACTIVE', 'isub-1')];
    await w.billing.sweep(ahead(65 * MIN));
    expect(asked(x)).toBe(n);
    await w.billing.webhook(iyzicoHook('success', 'isub-1', 'ord-1'));
    await w.billing.sweep(ahead(66 * MIN));
    expect((await row(w, r)).status).toBe('ACTIVE');
  });

  it('S-C-031: ödenmeyen sayfa artan aralıkla en çok 48 saat sorulur; durum değişmez', async () => {
    const { r, x } = await open([[200, { status: 'failure' }]]);
    for (let m = 1; m <= 60; m++) await w.billing.sweep(ahead(m * MIN));
    expect(asked(x)).toBe(5); // 2, 4, 8, 16, 32. dakika
    await w.billing.sweep(ahead(2 * DAY + MIN));
    expect(asked(x)).toBe(5);
    expect(await row(w, r)).toMatchObject({ status: 'TRIAL', provider_subscription_ref: null });
    expect(await hooks(w)).toEqual([]);
  });

  it('S-C-031: iki API kopyası aynı sayfayı bir kez sorar; işlenmiş sayfa yenilenince yeniden sorulmaz', async () => {
    const { r, x } = await open([result('ACTIVE', 'isub-1')]);
    const other = world(h, registryOf({ TR: new IyzicoProvider(IYZ, x.fetch) }));
    await Promise.all([w, other].map((y) => y.billing.sweep(ahead(3 * MIN))));
    expect(asked(x)).toBe(1);
    expect((await row(w, r)).status).toBe('ACTIVE');
    expect(await w.billing.iyzicoCallback('tok-1')).toBe(OK_URL(r.subscriptionId));
    await w.billing.sweep(ahead(HOUR));
    expect(asked(x)).toBe(1);
  });

  it('S-C-031: ödeme bildirimiyle açılıp iptal edilen abonelik, geç okunan sayfa sonucuyla geri açılmaz', async () => {
    const { r, x } = await open([result('PENDING', 'isub-1'), result('ACTIVE', 'isub-1')]);
    x.replies['/subscriptions/isub-1'] = [[200, { status: 'success' }]];
    await w.billing.iyzicoCallback('tok-1');
    await w.billing.webhook(iyzicoHook('success', 'isub-1', 'ord-1'));
    const { cancelAt } = await w.billing.cancel(r.owner, r.protectedPersonId);
    expect(cancelAt).toBeTruthy();
    await w.billing.sweep(ahead(10 * MIN));
    expect(asked(x)).toBe(2);
    expect(await w.billing.view(r.subscriptionId)).toMatchObject({ effectiveStatus: 'CANCELING', cancelAt });
  });

  it('S-C-031: yanıt vermeyen sağlayıcı deneme sonu taramasını bekletmez', async () => {
    const { r } = await open([result('ACTIVE', 'isub-1')]);
    let release = () => {};
    const slow = new IyzicoProvider(IYZ, (() => new Promise((_, no) => (release = () => no(NET)))) as typeof fetch);
    const b = world(h, registryOf({ TR: slow })).billing;
    const first = b.sweep(ahead(3 * MIN));
    await expect.poll(() => String(release)).toContain('no(NET)');
    await setSub(w, r, { trial_ends_at: ago(MIN) });
    expect(await b.sweep(ahead(4 * MIN))).toBe(1);
    expect(await subCodes(w)).toEqual(['F-SUB-TRIAL-ENDED']);
    release();
    await first;
  });

  it('taramanın bir sağlayıcı adımı hata verirse bekleyen sağlayıcı iptali yine işlenir', async () => {
    iyzicoWorld({ '/subscriptions/isub-2': [[200, { status: 'success' }]] });
    await h.pg.query(
      `INSERT INTO profile.provider_cancel (provider, provider_subscription_ref, reason) VALUES ('IYZICO', 'isub-2', 'DOUBLE_CHARGE')`,
    );
    const steps = w.billing as unknown as { recheckCheckouts(): Promise<void> };
    vi.spyOn(steps, 'recheckCheckouts').mockRejectedValue(new Error('veritabanı koptu'));
    await w.billing.sweep(ahead(MIN));
    expect(await h.rows('SELECT 1 FROM profile.provider_cancel WHERE done_at IS NULL')).toEqual([]);
    expect(await h.rows('SELECT 1 FROM profile.provider_cancel')).toHaveLength(1);
  });

  it('S-C-032: dönüş önce PENDING, yeniden gelince ACTIVE → abonelik açılır', async () => {
    const { r } = await open([result('PENDING', 'isub-1'), result('ACTIVE', 'isub-1')]);
    expect(await w.billing.iyzicoCallback('tok-1')).toBe(FAIL_URL(r.subscriptionId));
    expect(await w.billing.iyzicoCallback('tok-1')).toBe(OK_URL(r.subscriptionId));
    expect((await row(w, r)).status).toBe('ACTIVE');
  });

  it('S-C-032: PENDING dönüşten sonra gelen subscription.order.success aboneliği açar', async () => {
    const { r } = await open([result('PENDING', 'isub-1')]);
    expect(await w.billing.iyzicoCallback('tok-1')).toBe(FAIL_URL(r.subscriptionId));
    expect(await row(w, r)).toMatchObject({ status: 'TRIAL', provider_subscription_ref: 'isub-1' });
    expect((await w.billing.webhook(iyzicoHook('success', 'isub-1', 'ord-1'))).outcome).toBe('applied');
    expect((await row(w, r)).status).toBe('ACTIVE');
  });
});

describe('ödeme hatası ve geri dönüş', () => {
  it.each([
    { aralik: '1 dk', ms: MIN, before: 'PAYMENT_PENDING', sent: ['F-SUB-PAY'] },
    { aralik: '6 gün 23 sa', ms: 7 * DAY - HOUR, before: 'PAYMENT_PENDING', sent: ['F-SUB-PAY'] },
    { aralik: '8 gün', ms: 8 * DAY, before: 'SUSPENDED', sent: ['F-SUB-PAY', 'F-SUB-SUSPENDED'] },
  ])('S-C-033: hatadan $aralik sonra ödeme ($before iken) → ACTIVE, bekleme temiz', async ({ ms, before, sent }) => {
    const t = new Date();
    const r = await active(ago(DAY, t));
    expect((await w.billing.webhook(fakeHook('evt-ret', 'payment.failed', t, r.subscriptionId), t)).outcome).toBe(
      'applied',
    );
    expect(await w.billing.view(r.subscriptionId, t)).toMatchObject({
      status: 'PAST_DUE',
      effectiveStatus: 'PAYMENT_PENDING',
      protectionActive: true,
      until: ahead(7 * DAY, t).toISOString(),
    });
    const at = ahead(ms, t);
    await w.billing.sweep(at);
    expect((await w.billing.view(r.subscriptionId, at)).effectiveStatus).toBe(before);
    await w.billing.webhook(fakeHook('evt-ode', 'payment.succeeded', at, r.subscriptionId), at);
    expect(await row(w, r)).toMatchObject({
      status: 'ACTIVE',
      grace_until: null,
      past_due_since: null,
      suspended_at: null,
    });
    expect((await config(w, r.protectedPersonId, 'WEAROS_WATCH', at)).body.subscription).toMatchObject({
      protectionActive: true,
      messageCode: null,
    });
    expect(await subCodes(w)).toEqual(sent);
  });

  it.each([2, 4])('S-C-034: %i ödeme hatası üst üste → bekleme uzamaz, tek bildirim', async (n) => {
    const t = new Date();
    const r = await active(ago(DAY, t));
    for (let i = 0; i < n; i++) {
      const at = ahead(i * DAY, t);
      const res = await w.billing.webhook(fakeHook(`evt-ret-${i}`, 'payment.failed', at, r.subscriptionId), at);
      expect(res.outcome).toBe('applied');
    }
    expect((await row(w, r)).grace_until).toEqual(ahead(7 * DAY, t));
    expect(await subCodes(w)).toEqual(['F-SUB-PAY']);
  });

  it('S-C-034: askıdayken yeni ödeme hatası korumayı geri açmaz, ikinci bildirim gitmez', async () => {
    const r = await active(ago(20 * DAY));
    await setSub(w, r, SUSPENDED());
    await w.billing.webhook(fakeHook('evt-ret-9', 'payment.failed', new Date(), r.subscriptionId));
    expect((await w.billing.view(r.subscriptionId)).effectiveStatus).toBe('SUSPENDED');
    expect(await subCodes(w)).toEqual([]);
  });

  it.each(['kayıt oturumu', 'giriş yapmış sahip'])('S-C-035: etkin aboneliğe yeniden ödeme (%s) → 409', async (y) => {
    const r = await active();
    const p =
      y === 'kayıt oturumu'
        ? w.billing.checkoutWithToken(r.subscriptionId, r.signupToken, PAY)
        : w.billing.checkoutForPerson(r.owner, r.protectedPersonId, PAY);
    expect(await errorOf(p)).toBe('409:F-ERR-SUB-ACTIVE');
    expect(w.fake.checkouts).toHaveLength(0); // ikinci ödeme sayfası hiç açılmaz
    expect((await row(w, r)).status).toBe('ACTIVE');
  });
});

describe('sağlayıcı seçimi', () => {
  const forged = (sub: string) =>
    new FakePaymentProvider().webhook({
      id: 'evt-sahte',
      type: 'checkout.completed',
      created: Date.now(),
      subscriptionId: sub,
    });

  it.each(['test', 'development'])('S-C-036: NODE_ENV=%s → sahte sağlayıcı açık (yerel deneme)', (NODE_ENV) => {
    expect(providersFromEnv({ NODE_ENV }).byName('FAKE')).not.toBeNull();
  });

  it.each([
    { env: { PAYMENT_PROVIDER: 'fake' }, want: /fake/ },
    { env: { PAYMENT_PROVIDER: 'baska' }, want: /PAYMENT_PROVIDER/ },
  ])('S-C-036: üretimde $env → açılış durur', ({ env, want }) => {
    expect(() => providersFromEnv({ NODE_ENV: 'production', ...env })).toThrow(want);
  });

  it('S-C-036: üretimde anahtar yoksa sahteye düşülmez; bilinen sırla imzalı bildirim 400', async () => {
    const reg = providersFromEnv({ NODE_ENV: 'production' });
    expect(reg.all()).toEqual([]);
    w = world(h, reg);
    expect(await errorOf(w.billing.webhook(forged(randomUUID())))).toBe('400:A-ERR-SIGNATURE-MISSING');
    expect(await errorOf(w.billing.fakePay('fake_cs_x', {}))).toBe('404:F-ERR-FAKE-PROVIDER-OFF');
  });

  it('S-C-036: FAKE_PAYMENT_SECRET verilirse depodaki sabit sırla imzalı bildirim 400', async () => {
    w = world(h, providersFromEnv({ NODE_ENV: 'staging', FAKE_PAYMENT_SECRET: 'yalniz-bu-ortamin-sirri' }));
    const r = await signup(w);
    expect(await errorOf(w.billing.webhook(forged(r.subscriptionId)))).toBe('400:A-ERR-SIGNATURE');
    expect((await row(w, r)).status).toBe('TRIAL');
  });

  it.each([
    { durum: 'staging, sır yok', env: { NODE_ENV: 'staging' } },
    { durum: 'staging, boş sır', env: { NODE_ENV: 'staging', FAKE_PAYMENT_SECRET: '' } },
    { durum: 'staging, depodaki sır', env: { NODE_ENV: 'staging', FAKE_PAYMENT_SECRET } },
    { durum: 'NODE_ENV unutulmuş', env: { PAYMENT_PROVIDER: 'fake' } },
  ])('S-C-036: $durum → sahte sağlayıcı açılmaz', ({ env }) => {
    expect(() => providersFromEnv(env)).toThrow(/FAKE_PAYMENT_SECRET/);
  });

  it.each([
    { anahtar: 'yalnız Stripe', kapali: 'TR', acik: 'US' },
    { anahtar: 'yalnız iyzico', kapali: 'US', acik: 'TR' },
  ])('S-C-038: $anahtar → $kapali kaydı 503, hesap ve kişi açılmaz; $acik açık', async ({ kapali, acik }) => {
    const reg = providersFromEnv(
      acik === 'US'
        ? { PAYMENT_PROVIDER: 'live', STRIPE_SECRET_KEY: 'sk_test_x', STRIPE_WEBHOOK_SECRET: 'whsec_test' }
        : { PAYMENT_PROVIDER: 'live', IYZICO_API_KEY: 'a', IYZICO_SECRET_KEY: 'b', IYZICO_MERCHANT_ID: 'c' },
    );
    w = world(h, reg);
    expect(await errorOf(w.billing.signup(signupBody({ country: kapali }), 'ip'))).toBe(
      '503:F-ERR-PAYMENT-COUNTRY-OFF',
    );
    expect(w.accounts.users.size).toBe(0);
    expect(await h.rows('SELECT 1 FROM profile.protected_person')).toHaveLength(0);
    await signup(w, { country: acik });
    expect(w.accounts.users.size).toBe(1);
  });
});

describe('deneme sonu sınırı (saf)', () => {
  const T0 = new Date('2026-11-01T09:00:00.000Z');
  const end = ahead(30 * DAY, T0);
  const f: SubscriptionFacts = {
    status: 'TRIAL',
    startedAt: T0,
    trialEndsAt: end,
    pastDueSince: null,
    graceUntil: null,
    suspendedAt: null,
    renewsAt: null,
    lastProviderEventAt: null,
  };
  it.each([
    { an: 'bitiş − 1 ms', at: ago(1, end), status: 'TRIAL', on: true },
    { an: 'bitiş', at: end, status: 'PAYMENT_PENDING', on: true },
    { an: 'bitiş + 1 ms', at: ahead(1, end), status: 'PAYMENT_PENDING', on: true },
    { an: '+7 gün − 1 ms', at: ahead(7 * DAY - 1, end), status: 'PAYMENT_PENDING', on: true },
    // S-C-042 kararı: denemesi biten satırda 7 gün, taramanın gönderdiği bildirimden başlar; bildirimsiz askı yok.
    { an: '+7 gün', at: ahead(7 * DAY, end), status: 'PAYMENT_PENDING', on: true },
    { an: '+60 gün', at: ahead(60 * DAY, end), status: 'PAYMENT_PENDING', on: true },
  ])('S-C-043: $an → $status, koruma $on', ({ at, status, on }) => {
    expect(effective(f, at)).toMatchObject({ status, protectionActive: on });
    // Trial sonu boş (eski satır) aynı sonucu verir; süren olay korumayı kapattırmaz.
    expect(effective({ ...f, trialEndsAt: null }, at).status).toBe(status);
    expect(effective(f, at, true).protectionActive).toBe(true);
  });

  it('S-C-043: ödeme bekleme sınırı aynı kurala uyar (graceUntil anında kapanır)', () => {
    const t = onPaymentEvent(
      's',
      { ...f, status: 'ACTIVE' },
      { provider: 'FAKE', eventId: 'e', type: 'PAYMENT_FAILED', occurredAt: T0, rawType: 'x' },
    );
    const g = { ...f, ...t.patch } as SubscriptionFacts;
    expect(effective(g, ago(1, g.graceUntil!)).protectionActive).toBe(true);
    expect(effective(g, g.graceUntil!).protectionActive).toBe(false);
  });
});
