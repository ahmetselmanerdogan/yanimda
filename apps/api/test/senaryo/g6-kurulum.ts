import { randomBytes, randomUUID } from 'node:crypto';

import { bus } from '../../src/common/bus';
import { FieldCipher } from '../../src/common/field-cipher';
import { InMemoryTimers } from '../../src/common/timers/memory-timers';
import { type BillingConfig, BillingService, type ProviderRegistry } from '../../src/modules/billing/billing.service';
import { FakeConsumerAccounts } from '../../src/modules/billing/consumer-accounts';
import { legalTexts } from '../../src/modules/billing/legal-texts';
import { FakePaymentProvider } from '../../src/modules/billing/providers/fake';
import { iyzicoWebhookSignature } from '../../src/modules/billing/providers/iyzico';
import type { WebhookInput } from '../../src/modules/billing/providers/provider';
import { registryOf } from '../../src/modules/billing/providers/registry';
import { stripeSignature } from '../../src/modules/billing/providers/stripe';
import { EnrollmentService } from '../../src/modules/device/enrollment.service';
import type { EventService } from '../../src/modules/event/event.service';
import { ProtectionService } from '../../src/modules/event/protection.service';
import { loadRulePack, staticRules } from '../../src/modules/event/rules.loader';
import type { Actor } from '../../src/modules/profile/contacts';
import { ProfileService } from '../../src/modules/profile/profile.service';
import type { Harness } from '../support/harness';

/** g6 (ödeme, abonelik, yetki) senaryolarının ortak kurulumu: PGlite + gerçek servisler, sahte ödeme / SMS / hesap. */
export const MIN = 60_000;
export const HOUR = 60 * MIN;
export const DAY = 24 * HOUR;
export const STRIPE = { secretKey: 'sk_test_x', webhookSecret: 'whsec_test' };
export const IYZ = { apiKey: 'sandbox-key', secretKey: 'sandbox-secret', merchantId: '1234' };
const KVKK = 'taslak-1';

const TEXTS = legalTexts({}, KVKK);
/** Web'in GET /plans'tan aldığı özetler: iki onay olmadan ödeme açılmaz. */
export const PAY = {
  consents: { precontractHash: TEXTS.precontract.hash, contractHash: TEXTS.contract.hash },
  billing: { city: 'Ankara', address: 'Çankaya' },
};
export const signupBody = (over: Record<string, unknown> = {}) => ({
  plan: 'STANDARD',
  country: 'TR',
  account: { firstName: 'Ayşe', lastName: 'Yılmaz', email: `g6-${randomUUID()}@example.com`, phone: '+905551112233' },
  protectedPerson: { displayName: 'Fatma Hanım' },
  consents: { kvkkNoticeVersion: KVKK, explicitConsent: true },
  ...over,
});

export interface World {
  h: Harness;
  accounts: FakeConsumerAccounts;
  fake: FakePaymentProvider;
  billing: BillingService;
  profile: ProfileService;
  enrollment: EnrollmentService;
  events: EventService;
  timers: InMemoryTimers;
}

export function world(h: Harness, registry?: ProviderRegistry): World {
  const accounts = new FakeConsumerAccounts();
  const fake = new FakePaymentProvider('http://web');
  const timers = new InMemoryTimers();
  const enrollment = new EnrollmentService(
    h.db,
    h.redis as never,
    new ProtectionService(h.db, h.outbox),
    staticRules(loadRulePack()),
    'g6-device-secret-0123456789abcdef0123456789',
  );
  const events = h.events(timers);
  const profile = new ProfileService(
    h.db,
    new FieldCipher(`k1:${randomBytes(32).toString('base64')}`),
    enrollment,
    null,
    events,
  );
  const cfg: BillingConfig = {
    signupSecret: 'signup-secret-0123456789abcdef0123456789',
    webBase: 'http://web',
    apiBase: 'http://api',
    kvkkNoticeVersion: KVKK,
    exposeDevCode: true,
    env: { STRIPE_PRICE_STANDARD: 'price_std', IYZICO_PLAN_STANDARD: 'iyz-plan', SIGNUP_COUNTRIES: 'TR,US' },
    sweepMs: 0,
  };
  const billing = new BillingService(
    h.db,
    h.outbox,
    h.redis as never,
    profile,
    accounts,
    registry ?? registryOf({ TR: fake, US: fake }),
    cfg,
    { name: 'fake', sendSms: async () => ({ providerId: 'sms-1' }) },
  );
  billing.subscribe(bus);
  return { h, accounts, fake, billing, profile, enrollment, events, timers };
}

export interface Signed {
  subscriptionId: string;
  signupToken: string;
  protectedPersonId: string;
  owner: Actor;
}

/** Kayıt + telefon doğrulama; `now` geçmişse deneme o günden sayılır. */
export async function signup(w: World, over: Record<string, unknown> = {}, now = new Date()): Promise<Signed> {
  const r = await w.billing.signup(signupBody(over), `ip-${randomUUID()}`, now);
  await w.billing.verifyPhone(r.subscriptionId, r.signupToken, { code: r.devCode });
  return { ...r, owner: { kind: 'FAMILY', id: [...w.accounts.users.keys()].at(-1)! } };
}

export async function pay(w: World, r: Signed): Promise<string> {
  const s = await w.billing.checkoutWithToken(r.subscriptionId, r.signupToken, PAY);
  await w.billing.fakePay(s.checkoutRef, {});
  return s.checkoutRef;
}

/** Durumu doğrudan kur: gerçek akışla günler sürecek önkoşullar için. */
export async function setSub(w: World, r: Pick<Signed, 'subscriptionId'>, set: Record<string, unknown>) {
  const keys = Object.keys(set);
  await w.h.pg.query(
    `UPDATE profile.subscription SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')} WHERE id = $1`,
    [r.subscriptionId, ...Object.values(set)],
  );
}
export const ago = (ms: number, from = new Date()) => new Date(from.getTime() - ms);
export const ahead = (ms: number, from = new Date()) => new Date(from.getTime() + ms);

export const SUSPENDED = () => ({
  status: 'PAST_DUE',
  past_due_since: ago(8 * DAY),
  grace_until: ago(DAY),
  suspended_at: ago(DAY),
});
export const CANCELED = () => ({ status: 'CANCELED', canceled_at: ago(MIN), cancel_at: null });

export const row = async (w: World, r: Pick<Signed, 'subscriptionId'>) =>
  (await w.h.rows<Record<string, unknown>>('SELECT * FROM profile.subscription WHERE id = $1', [r.subscriptionId]))[0]!;

/** Aileye giden abonelik bildirimleri (outbox, sırayla). */
export const subCodes = async (w: World) => (await codes(w)).filter((c) => /^F-(SUB|CANCEL)-/.test(c));
export const codes = async (w: World) =>
  (
    await w.h.rows<{ code: string }>(
      `SELECT envelope->'payload'->>'code' AS code FROM event.outbox WHERE topic = 'notify.requested' ORDER BY id`,
    )
  ).map((x) => x.code);
export const audits = async (w: World, r: Pick<Signed, 'subscriptionId'>, action: string) =>
  (await w.h.rows('SELECT 1 FROM audit.log WHERE entity_id = $1 AND action = $2', [r.subscriptionId, action])).length;
export const hooks = (w: World) =>
  w.h.rows<{ type: string; outcome: string; subscription_id: string | null }>(
    'SELECT type, outcome, subscription_id FROM profile.payment_webhook ORDER BY received_at, provider_event_id',
  );
/** payment_webhook testler arasında boşaltılmaz (harness): kimlikler benzersiz, tablo burada temizlenir. */
export const clearHooks = (h: Harness) => h.pg.exec('DELETE FROM profile.payment_webhook');

export const config = async (w: World, personId: string, kind = 'WEAROS_WATCH', now?: Date) =>
  w.enrollment.config({ deviceId: '00000000-0000-4000-8000-000000000001', protectedPersonId: personId, kind }, now);

/** İmzalı Stripe bildirimi. `signedAt`: imza anı (varsayılan şimdi). */
export function stripeHook(
  type: string,
  object: Record<string, unknown>,
  created: Date,
  signedAt = new Date(),
  id = `evt_${randomUUID()}`,
): WebhookInput {
  const raw = JSON.stringify({ id, type, created: Math.floor(created.getTime() / 1000), data: { object } });
  return {
    rawBody: Buffer.from(raw),
    headers: {
      'stripe-signature': stripeSignature(STRIPE.webhookSecret, raw, Math.floor(signedAt.getTime() / 1000)),
    },
  };
}
export function iyzicoHook(type: 'success' | 'failure', subRef: string, order: string, at = new Date()): WebhookInput {
  const b = {
    merchantId: IYZ.merchantId,
    iyziReferenceCode: randomUUID(),
    iyziEventType: `subscription.order.${type}`,
    iyziEventTime: at.getTime(),
    subscriptionReferenceCode: subRef,
    orderReferenceCode: order,
    customerReferenceCode: 'cus-1',
  };
  return {
    rawBody: Buffer.from(JSON.stringify(b)),
    headers: { 'x-iyz-signature-v3': iyzicoWebhookSignature(IYZ, b) },
  };
}

export const errorOf = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'ok';
  } catch (e) {
    const code = (e as { getResponse?: () => { code?: string } }).getResponse?.().code;
    return `${(e as { status?: number }).status ?? (e as Error).message}${code ? `:${code}` : ''}`;
  }
};
