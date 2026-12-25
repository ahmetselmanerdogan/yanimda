import { createHash, randomInt } from 'node:crypto';

import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  type OnModuleDestroy,
  type OnModuleInit,
  Optional,
} from '@nestjs/common';
import { type EventState, TOPICS } from '@yanimda/contracts';
import { t } from '@yanimda/messages';
import { and, eq, gt, isNotNull, isNull, lte, ne, sql } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import { v7 as uuidv7 } from 'uuid';

import { bus as globalBus, type LocalBus } from '../../common/bus';
import { fail } from '../../common/catalog-error';
import { OutboxBus } from '../../common/outbox';
import { safeError } from '../../common/safe-error';
import { raiseSupervisorAlert } from '../../common/supervisor-alert';
import { DB, type Db, type Tx } from '../../db/client';
import {
  accountTermination,
  auditLog,
  checkoutSession,
  familyMember,
  paymentWebhook,
  protectedPerson,
  subscription,
} from '../../db/schema';
import { recordConsents } from '../profile/consents';
import type { Actor } from '../profile/contacts';
import type { ProfileService } from '../profile/profile.service';
import { REDIS } from '../signal/idempotency.store';
import type { CpaasProvider } from '../telephony/cpaas';
import { billingSweepAt } from './billing-metrics';
import type { ConsumerAccounts } from './consumer-accounts';
import { assertLaunchOpen, launchBlockers, signupCountries } from './launch-gate';
import { type LegalText, legalTexts } from './legal-texts';
import {
  CANCEL_NOTICE_DAYS,
  dueReminder,
  type EffectiveStatus,
  GRACE_DAYS,
  onAlarmClosed,
  onPaymentEvent,
  onSweep,
  type Patch,
  type PaymentEvent,
  RECONCILE_AFTER_DAYS,
  type SubscriptionStatus,
  type Transition,
  TRIAL_DAYS,
  TRIAL_ENDING_TYPES,
} from './lifecycle';
import { daytime, publishNotice } from './notice';
import {
  addInterval,
  amountText,
  type Country,
  dateText,
  isCountry,
  planOf,
  priceRefOf,
  publicPlans,
  refundMinor,
} from './plans';
import { drainProviderCancels, queueProviderCancel } from './provider-cancel';
import type { CheckoutSession, PaymentProvider, ProviderName, WebhookInput } from './providers/provider';
import { SignatureError } from './providers/provider';
import { issueSignupToken, verifySignupToken } from './signup-token';
import { currentSubscription, effectiveNow, factsOf, hasOpenEvent, iso } from './subscription-protection';
import { terminationOf, type TerminationReason, withdrawTermination } from './termination.service';

export const BILLING_CONFIG = Symbol('BILLING_CONFIG');
export const PAYMENT_PROVIDERS = Symbol('PAYMENT_PROVIDERS');
export const CONSUMER_ACCOUNTS = Symbol('CONSUMER_ACCOUNTS');
export const BILLING_PROFILE = Symbol('BILLING_PROFILE');
export const BILLING_SMS = Symbol('BILLING_SMS');

export interface BillingConfig {
  signupSecret: string;
  /** Aile web kökü (ödeme dönüş adresleri). */
  webBase: string;
  /** Sağlayıcının eriştiği genel API kökü (iyzico callback). */
  apiBase: string;
  /** KVKK aydınlatma metninin geçerli sürümü (web aynı sürümü göndermeli). */
  kvkkNoticeVersion: string;
  /** Sahte SMS sağlayıcısında doğrulama kodu yanıtta döner (yalnız geliştirme). */
  exposeDevCode: boolean;
  env: NodeJS.ProcessEnv;
  sweepMs: number;
}

/** Ülke → sağlayıcı. */
export interface ProviderRegistry {
  forCountry(c: Country): PaymentProvider | null;
  byName(n: ProviderName): PaymentProvider | null;
  all(): PaymentProvider[];
}

export interface SubscriptionView {
  id: string;
  protectedPersonId: string;
  plan: string;
  countryCode: string;
  status: SubscriptionStatus;
  effectiveStatus: EffectiveStatus | null;
  protectionActive: boolean;
  /** Deneme sonu / ödeme bekleme sonu / yenileme tarihi (duruma göre). */
  until: string | null;
  trialEndsAt: string | null;
  canceledAt: string | null;
  provider: ProviderName | null;
  /** Ödenmiş mi (sağlayıcıda abonelik var). */
  paymentMethodOnFile: boolean;
  /** Sonraki tahsilat / yenileme tarihi (ödenmiş ve iptal edilmemiş abonelikte). */
  renewsAt: string | null;
  /** İptal edildi, koruma bu ana kadar sürer. */
  cancelAt: string | null;
  /** İptal geri alınabilir mi (sağlayıcı destekliyorsa). */
  cancelUndoable: boolean;
  amountMinor: number | null;
  currency: string | null;
  /** Hesap kapatıldı / kapatılıyor (T-107): neden, süren olay bekleniyor mu, kişisel verinin silineceği an. */
  closed: { reason: TerminationReason; pending: boolean; purgeAt: string } | null;
  /** Yalnız yönetici: iptal anında kalan sürenin tutarı (kuruş / sent). Bilgi içindir, iade yapmaz. */
  refundEstimateMinor?: number | null;
}

export interface SignupResult {
  subscriptionId: string;
  protectedPersonId: string;
  signupToken: string;
  signupTokenExpiresAt: string;
  trialEndsAt: string;
  phoneVerification: 'SENT' | 'UNAVAILABLE';
  /** Yalnız geliştirmede sahte SMS ile. */
  devCode?: string;
}

export interface PhoneCodeSent {
  phoneVerification: 'SENT';
  devCode?: string;
}

export interface WebhookResult {
  received: true;
  duplicate: boolean;
  outcome: string;
}

type Row = typeof subscription.$inferSelect;
type Rows<T> = { rows: T[] };
type PaymentRefs = Pick<
  PaymentEvent,
  'subscriptionId' | 'providerSubscriptionRef' | 'providerCustomerRef' | 'checkoutRef'
>;
interface ClosedAlarm {
  personId: string;
  closedAt: Date;
  outcome: string | null;
}

const completed = (ev: PaymentEvent, tr: Transition, now: Date) => ({
  completedAt: now,
  providerSubscriptionRef: ev.providerSubscriptionRef ?? null,
  providerCustomerRef: ev.providerCustomerRef ?? null,
  doubleCharge: tr.outcome === 'double_charge',
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const E164 = /^\+[1-9]\d{6,14}$/;
export const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,255}\.[^\s@]{2,}$/;
/** Sağlayıcıya aynı abonelik için en sık bu aralıkla sorulur. */
const versionAndHash = ({ version, hash }: LegalText) => ({ version, hash });

const RECONCILE_EVERY_MS = 6 * 3_600_000;
/** Sonucu bilinmeyen ödeme sayfası bu süre boyunca sağlayıcıya sorulur (sonra bildirim eşleşmezse amir bakar). */
const CHECKOUT_RECHECK_MS = 48 * 3_600_000;
/** Eşleşmeyen ödeme bu kadar bekler: iyzico bildirimi, sayfanın sonucu okunmadan gelebilir. */
const UNMATCHED_REVIEW_MS = 30 * 60_000;
const OTP_TTL_SEC = 600;
const OTP_MAX_FAIL = 5;
const OTP_MAX_SENDS = 5;
const SIGNUP_PER_IP_HOUR = 10;

const DAY = 86_400_000;

export const text = (v: unknown, name: string, max: number): string => {
  if (typeof v !== 'string' || !v.trim() || v.trim().length > max)
    throw fail(BadRequestException, 'A-ERR-FIELD-INVALID', { field: name });
  return v.trim();
};
export const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

/**
 * T-060 (C-01) web abonelik: kayıt (Keycloak consumers hesabı + kişi + TRIAL), telefon OTP, ödeme sağlayıcısı
 * checkout'u, imzalı webhook'lar (tekrar ayıklamalı), deneme / ödeme bekleme / askı taraması, tek tık iptal.
 * Durum değişikliği, webhook kaydı, aile bildirimi (outbox `notify.requested`) ve denetim kaydı aynı transaction'da.
 * Log'larda e-posta, telefon, ad, kart, token yok — yalnız kimlikler ve sağlayıcı olay türü.
 */
@Injectable()
export class BillingService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('Billing');
  private unsub?: () => void;
  private timer?: NodeJS.Timeout;
  /** Sağlayıcı yavaşken üst üste binen taramalar yalnız kendi işlerini (süreler, bildirimler) yapar. */
  private askingProviders = false;

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(OutboxBus) private readonly outbox: OutboxBus,
    @Inject(REDIS) private readonly redis: Pick<Redis, 'set' | 'get' | 'del' | 'incr' | 'decr' | 'expire'>,
    @Inject(BILLING_PROFILE)
    private readonly profile: Pick<ProfileService, 'create' | 'authorize' | 'assertPersonLimit'>,
    @Inject(CONSUMER_ACCOUNTS) private readonly accounts: ConsumerAccounts,
    @Inject(PAYMENT_PROVIDERS) private readonly providers: ProviderRegistry,
    @Inject(BILLING_CONFIG) private readonly cfg: BillingConfig,
    @Optional() @Inject(BILLING_SMS) private readonly sms: Pick<CpaasProvider, 'sendSms' | 'name'> | null = null,
  ) {}

  onModuleInit() {
    this.subscribe();
    if (this.cfg.sweepMs > 0) {
      billingSweepAt.setToCurrentTime();
      this.timer = setInterval(
        () => void this.sweep().catch((e) => this.log.warn(`Tarama: ${safeError(e)}`)),
        this.cfg.sweepMs,
      );
      this.timer.unref();
    }
  }

  onModuleDestroy() {
    this.unsub?.();
    if (this.timer) clearInterval(this.timer);
  }

  /** Operatöre ulaşan ilk gerçek SOS / düşme kapanınca deneme sonu belirlenir. Testler için ayrı bus. */
  subscribe(bus: LocalBus = globalBus) {
    this.unsub?.();
    this.unsub = bus.subscribe<{ eventId: string; to: EventState }>(
      TOPICS.eventTransitioned,
      async (e) => {
        if (e.payload.to === 'CLOSED') await this.onEventClosed(e.payload.eventId);
      },
      { lane: 'side', name: 'billing.trial' },
    );
  }

  // ---- paketler ----

  plans(country: unknown) {
    const countries = signupCountries(this.cfg.env);
    const c = isCountry(country) && countries.includes(country) ? country : countries[0]!;
    const texts = legalTexts(this.cfg.env, this.cfg.kvkkNoticeVersion);
    return {
      country: c,
      countries,
      trialDays: TRIAL_DAYS,
      kvkkNoticeVersion: this.cfg.kvkkNoticeVersion,
      // Aile uygulaması gömülü metnin özetini kvkkNotice / explicitConsent ile karşılaştırır; ayrılırsa onay almaz.
      legal: {
        kvkkNotice: versionAndHash(texts.kvkkNotice),
        explicitConsent: versionAndHash(texts.explicitConsent),
        precontract: versionAndHash(texts.precontract),
        contract: versionAndHash(texts.contract),
      },
      plans: publicPlans(c),
    };
  }

  // ---- kayıt (adım 2: hesap) ----

  async signup(body: unknown, ip = 'unknown', now = new Date()): Promise<SignupResult> {
    this.assertOpen();
    const b = obj(body);
    const plan = planOf(b.plan);
    if (!plan) throw fail(BadRequestException, 'A-ERR-FIELD-INVALID', { field: 'plan' });
    if (!isCountry(b.country) || !signupCountries(this.cfg.env).includes(b.country))
      throw fail(BadRequestException, 'A-ERR-FIELD-INVALID', { field: 'country' });
    const country = b.country;
    const fam = obj(b.account);
    const email = text(fam.email, 'email', 254).toLowerCase();
    if (!EMAIL.test(email)) throw fail(BadRequestException, 'A-ERR-FIELD-INVALID', { field: 'email' });
    const phone = text(fam.phone, 'phone', 16);
    if (!E164.test(phone)) throw fail(BadRequestException, 'A-ERR-FIELD-E164', { field: 'phone' });
    const firstName = text(fam.firstName, 'firstName', 60);
    const lastName = text(fam.lastName, 'lastName', 60);
    const person = obj(b.protectedPerson);
    const displayName = text(person.displayName, 'protectedPerson.displayName', 100);
    const consents = obj(b.consents);
    if (consents.kvkkNoticeVersion !== this.cfg.kvkkNoticeVersion)
      throw fail(BadRequestException, 'F-ERR-KVKK-VERSION');
    if (consents.explicitConsent !== true) throw fail(BadRequestException, 'F-ERR-EXPLICIT-CONSENT');
    if (!this.providers.forCountry(country)) throw fail(HttpStatus.SERVICE_UNAVAILABLE, 'F-ERR-PAYMENT-COUNTRY-OFF');

    await this.limit(`signup:ip:${ip}`, SIGNUP_PER_IP_HOUR, 3600);

    const { subject } = await this.accounts.create({ email, phone, firstName, lastName });
    let personId: string;
    let row: Row;
    try {
      const created = await this.profile.create(
        { kind: 'FAMILY', id: subject },
        {
          displayName,
          ...(person.fullName !== undefined ? { fullName: person.fullName } : {}),
          ...(person.address !== undefined ? { address: person.address } : {}),
        },
        now,
        {
          ownerName: `${firstName} ${lastName}`.slice(0, 100),
          consent: { channel: 'WEB', kvkkNoticeVersion: this.cfg.kvkkNoticeVersion },
        },
      );
      personId = created.id;
      row = await this.db.transaction(async (tx) => {
        const [r] = await tx
          .update(subscription)
          .set({
            plan: plan.code,
            countryCode: country,
            kvkkNoticeVersion: this.cfg.kvkkNoticeVersion,
            explicitConsentAt: now,
            updatedAt: now,
          })
          .where(and(eq(subscription.protectedPersonId, personId), ne(subscription.status, 'CANCELED')))
          .returning();
        if (!r) throw new Error('abonelik satırı yok');
        await this.audit(tx, { kind: 'FAMILY', id: subject }, 'subscription.signup', r.id, {
          plan: plan.code,
          country,
          kvkkNoticeVersion: this.cfg.kvkkNoticeVersion,
          explicitConsent: true,
        });
        return r;
      });
    } catch (e) {
      await this.accounts.remove(subject).catch((x) => this.log.warn(`Hesap telafisi: ${safeError(x)}`));
      throw e;
    }

    await this.accounts
      .sendSetupEmail(subject, `${this.cfg.webBase}/kayit/tamam?sub=${row.id}`)
      .catch((e) => this.log.warn(`Kurulum e-postası (abonelik=${row.id}): ${safeError(e)}`));
    const code = await this.sendCode(row.id, phone).catch((e) => {
      this.log.warn(`Doğrulama SMS'i (abonelik=${row.id}): ${safeError(e)}`);
      return null;
    });
    const tok = issueSignupToken(this.cfg.signupSecret, row.id, now);
    this.log.log(`Kayıt: abonelik=${row.id} plan=${plan.code} ülke=${country}`);
    return {
      subscriptionId: row.id,
      protectedPersonId: personId,
      signupToken: tok.token,
      signupTokenExpiresAt: tok.expiresAt,
      trialEndsAt: row.trialEndsAt!.toISOString(),
      phoneVerification: code ? 'SENT' : 'UNAVAILABLE',
      ...(code && this.cfg.exposeDevCode && this.sms?.name === 'fake' ? { devCode: code } : {}),
    };
  }

  /** Doğrulama kodunu yeniden gönder (abonelik başına saatte toplam 5 SMS, kayıttaki ilk SMS dahil). */
  async resendPhoneCode(subscriptionId: string, token: unknown): Promise<PhoneCodeSent> {
    const sub = await this.bySignupToken(subscriptionId, token);
    return this.sendCodeTo(sub.id, await this.ownerOf(sub.protectedPersonId));
  }

  async verifyPhone(subscriptionId: string, token: unknown, body: unknown): Promise<{ phoneVerified: true }> {
    const sub = await this.bySignupToken(subscriptionId, token);
    return this.verifyCode(sub.id, await this.ownerOf(sub.protectedPersonId), body);
  }

  /**
   * T-107: giriş yapmış hesap sahibi telefonunu sonradan doğrular (kayıt oturumu 2 saatte biter; e-postadan dönen
   * müşteri ödeme adımında kilitleniyordu). Aynı kod, aynı sınırlar. Kod hesap sahibinin kendi telefonuna gider.
   */
  async sendPhoneCodeForPerson(actor: Actor, personId: string): Promise<PhoneCodeSent> {
    const { id, subject } = await this.ownedSubscription(actor, personId);
    return this.sendCodeTo(id, subject);
  }

  async verifyPhoneForPerson(actor: Actor, personId: string, body: unknown): Promise<{ phoneVerified: true }> {
    const { id, subject } = await this.ownedSubscription(actor, personId);
    return this.verifyCode(id, subject, body);
  }

  private async ownedSubscription(actor: Actor, personId: string): Promise<{ id: string; subject: string }> {
    if (actor.kind !== 'FAMILY' || !actor.id) throw fail(ForbiddenException, 'F-ERR-FAMILY-ONLY');
    await this.owner(actor, personId);
    const sub = await currentSubscription(this.db, personId);
    if (!sub) throw fail(NotFoundException, 'F-ERR-SUB-NOT-FOUND');
    return { id: sub.id, subject: actor.id };
  }

  private async sendCodeTo(subscriptionId: string, subject: string): Promise<PhoneCodeSent> {
    const c = await this.accounts.contactOf(subject);
    if (!c) throw fail(NotFoundException, 'F-ERR-ACCOUNT-NOT-FOUND');
    if (c.phoneVerified) throw fail(ConflictException, 'F-ERR-PHONE-ALREADY-VERIFIED');
    const code = await this.sendCode(subscriptionId, c.phone);
    return {
      phoneVerification: 'SENT',
      ...(this.cfg.exposeDevCode && this.sms?.name === 'fake' ? { devCode: code } : {}),
    };
  }

  private async verifyCode(subscriptionId: string, subject: string, body: unknown): Promise<{ phoneVerified: true }> {
    const code = obj(body).code;
    if (typeof code !== 'string' || !/^\d{6}$/.test(code)) throw fail(BadRequestException, 'F-ERR-CODE-FORMAT');
    const key = `signup:otp:${subscriptionId}`;
    const want = await this.redis.get(key);
    if (!want) throw fail(HttpStatus.GONE, 'F-ERR-CODE-EXPIRED');
    if (want !== this.otpHash(subscriptionId, code)) {
      const fails = await this.redis.incr(`${key}:fail`);
      await this.redis.expire(`${key}:fail`, OTP_TTL_SEC);
      if (fails >= OTP_MAX_FAIL) await this.redis.del(key); // yeni kod istensin
      throw fail(BadRequestException, 'F-ERR-CODE-WRONG');
    }
    await this.redis.del(key);
    await this.accounts.markPhoneVerified(subject);
    await this.audit(this.db, { kind: 'FAMILY', id: subject }, 'subscription.phone_verified', subscriptionId, {});
    return { phoneVerified: true };
  }

  // ---- ödeme (adım 2: ödeme) ----

  /** Kayıt akışından (signupToken ile). */
  async checkoutWithToken(subscriptionId: string, token: unknown, body: unknown): Promise<CheckoutSession> {
    return this.checkout(await this.bySignupToken(subscriptionId, token), body);
  }

  /** Giriş yapmış aile sahibi (deneme sonrası / ödeme bekliyor iken "ödemeyi tamamla"). */
  async checkoutForPerson(actor: Actor, personId: string, body: unknown): Promise<CheckoutSession> {
    await this.owner(actor, personId);
    return this.checkout(await this.openOf(personId), body);
  }

  private async checkout(sub: Row, body: unknown): Promise<CheckoutSession> {
    this.assertOpen();
    if (await terminationOf(this.db, sub.protectedPersonId)) throw fail(ConflictException, 'F-ERR-ACCOUNT-CLOSED');
    if (sub.status === 'CANCELED') throw fail(ConflictException, 'F-ERR-SUB-CANCELED');
    if (sub.status === 'ACTIVE') throw fail(ConflictException, 'F-ERR-SUB-ACTIVE');
    const country = sub.countryCode as Country;
    const provider = this.providers.forCountry(country);
    if (!provider) throw fail(HttpStatus.SERVICE_UNAVAILABLE, 'F-ERR-PAYMENT-COUNTRY-OFF');
    const plan = planOf(sub.plan) ?? planOf('STANDARD')!;
    const priceRef = priceRefOf(plan, provider.name, this.cfg.env);
    if (!priceRef) throw fail(HttpStatus.SERVICE_UNAVAILABLE, 'F-ERR-PRICE-NOT-CONFIGURED');
    const subject = await this.ownerOf(sub.protectedPersonId);
    const contact = await this.accounts.contactOf(subject);
    if (!contact) throw fail(NotFoundException, 'F-ERR-ACCOUNT-NOT-FOUND');
    if (!contact.phoneVerified) throw fail(ConflictException, 'F-ERR-PHONE-NOT-VERIFIED');
    const b = obj(body);
    const billingIn = obj(b.billing);
    const billing =
      typeof billingIn.city === 'string' && typeof billingIn.address === 'string'
        ? { city: text(billingIn.city, 'billing.city', 60), address: text(billingIn.address, 'billing.address', 200) }
        : undefined;
    // Mesafeli sözleşme: ön bilgilendirme ve sözleşme ayrı ayrı, ödemeden önce onaylanır. Web, GET /plans'tan aldığı
    // özeti geri gönderir; metin bu arada değiştiyse eski onay geçmez.
    const texts = legalTexts(this.cfg.env, this.cfg.kvkkNoticeVersion);
    const accepted = obj(b.consents);
    if (accepted.precontractHash !== texts.precontract.hash || accepted.contractHash !== texts.contract.hash)
      throw fail(BadRequestException, 'F-ERR-CONTRACT-CONSENT');
    if (provider.name === 'IYZICO' && !billing) throw fail(BadRequestException, 'F-ERR-BILLING-ADDRESS');
    let session: CheckoutSession;
    try {
      session = await provider.createCheckout({
        subscriptionId: sub.id,
        plan: { code: plan.code, providerPriceRef: priceRef },
        customer: {
          email: contact.email,
          phone: contact.phone,
          firstName: contact.firstName,
          lastName: contact.lastName,
        },
        successUrl: `${this.cfg.webBase}/kayit/tamam?sub=${sub.id}`,
        cancelUrl: `${this.cfg.webBase}/kayit?adim=odeme&sub=${sub.id}`,
        callbackUrl: `${this.cfg.apiBase}/v1/payments/iyzico/callback`,
        ...(billing ? { billing } : {}),
      });
    } catch (e) {
      this.log.warn(`Checkout (abonelik=${sub.id}, ${provider.name}): ${safeError(e)}`);
      throw fail(BadGatewayException, 'F-ERR-PROVIDER-UNREACHABLE');
    }
    const now = new Date();
    await this.db.transaction(async (tx) => {
      // Her sayfa kendi satırında durur: iki sekmede açılanların ikisi de tamamlanabilir (S-C-020).
      await tx
        .insert(checkoutSession)
        .values({ provider: provider.name, ref: session.checkoutRef, subscriptionId: sub.id, createdAt: now })
        .onConflictDoNothing();
      await tx
        .update(subscription)
        .set({ checkoutRef: session.checkoutRef, ...(sub.provider ? {} : { provider: provider.name }), updatedAt: now })
        .where(eq(subscription.id, sub.id));
      const entry = {
        personId: sub.protectedPersonId,
        subjectKind: 'OWNER',
        subjectId: subject,
        channel: 'WEB',
      } as const;
      await recordConsents(
        tx,
        [
          { ...entry, purpose: 'PRECONTRACT', text: texts.precontract },
          { ...entry, purpose: 'CONTRACT', text: texts.contract },
        ],
        now,
      );
    });
    return session;
  }

  // ---- webhook ----

  /** POST /v1/webhooks/payments — sağlayıcı başlıktan bulunur; imza geçersizse 400, tekrar 200 (duplicate). */
  async webhook(input: WebhookInput, now = new Date()): Promise<WebhookResult> {
    const provider = this.providers.all().find((p) => p.owns(input.headers));
    if (!provider) throw fail(BadRequestException, 'A-ERR-SIGNATURE-MISSING');
    let ev: PaymentEvent;
    try {
      ev = provider.parseWebhook(input, now);
    } catch (e) {
      if (e instanceof SignatureError) {
        this.log.warn(`Webhook imzası reddedildi (${provider.name})`);
        throw fail(BadRequestException, 'A-ERR-SIGNATURE');
      }
      throw e;
    }
    if (!ev.eventId) throw fail(BadRequestException, 'A-ERR-FIELD-REQUIRED', { field: 'eventId' });
    if (ev.type === 'CHARGE_REVERSED' && !ev.providerCustomerRef && ev.chargeRef && provider.customerOf)
      try {
        ev = { ...ev, providerCustomerRef: await provider.customerOf(ev.chargeRef) };
      } catch (e) {
        // Bildirim yine kaydedilir: sürekli 5xx sağlayıcının bu ucu (ödeme bildirimleriyle birlikte) kapatmasına yol açar.
        this.log.error(`İade / ters ibrazın müşterisi okunamadı (${ev.chargeRef}): ${safeError(e)}`);
      }
    return this.apply(ev, now);
  }

  /**
   * iyzico tarayıcı dönüşü: token → sonuç iyzico'dan okunur → aynı uygulama yolu. Web'e dönülecek adres. Okunamazsa
   * ya da müşteri hiç dönmezse sonucu tarama sorar (`recheckCheckouts`).
   */
  async iyzicoCallback(token: unknown): Promise<string> {
    const provider = this.providers.byName('IYZICO');
    if (!provider?.completeCheckout || typeof token !== 'string' || !token || token.length > 200)
      throw fail(BadRequestException, 'A-ERR-FIELD-INVALID', { field: 'token' });
    const page = await this.checkoutOf('IYZICO', token);
    if (!page) throw fail(NotFoundException, 'F-ERR-PAYMENT-NOT-FOUND');
    const { sub } = page;
    try {
      // Sonucu işlenmiş sayfa yeniden sorulmaz (sayfa yenileme).
      if (!page.completed) await this.apply({ ...(await provider.completeCheckout(token)), subscriptionId: sub.id });
    } catch (e) {
      if (e instanceof HttpException) throw e;
      this.log.warn(`iyzico sonuç (abonelik=${sub.id}): ${safeError(e)}`);
      return `${this.cfg.webBase}/kayit?adim=odeme&sub=${sub.id}&hata=1`;
    }
    const [r] = await this.db.select().from(subscription).where(eq(subscription.id, sub.id));
    return r?.status === 'ACTIVE'
      ? `${this.cfg.webBase}/kayit/tamam?sub=${sub.id}`
      : `${this.cfg.webBase}/kayit?adim=odeme&sub=${sub.id}&hata=1`;
  }

  /**
   * Sahte sağlayıcı ödeme sayfasının "Öde"/"Reddet" düğmesi: imzalı webhook üretilip gerçek webhook yolundan
   * geçirilir. Yalnız PAYMENT_PROVIDER=fake (üretimde açılamaz).
   */
  async fakePay(checkoutRef: string, body: unknown): Promise<WebhookResult & { redirect: string }> {
    const fake = this.providers.byName('FAKE') as (PaymentProvider & { webhook?: (b: object) => WebhookInput }) | null;
    if (!fake?.webhook) throw fail(NotFoundException, 'F-ERR-FAKE-PROVIDER-OFF');
    const page = await this.checkoutOf('FAKE', checkoutRef);
    if (!page) throw fail(NotFoundException, 'F-ERR-PAYMENT-NOT-FOUND');
    const { sub } = page;
    const ok = obj(body).outcome !== 'fail';
    const now = Date.now();
    const r = await this.webhook(
      fake.webhook(
        ok
          ? {
              id: `fake_evt_checkout_${checkoutRef}`,
              type: 'checkout.completed',
              created: now,
              subscriptionId: sub.id,
              subscriptionRef: `fake_sub_${checkoutRef.replace(/^fake_cs_/, '')}`,
              checkoutRef,
              periodEnd: now + (sub.plan.endsWith('YEARLY') ? 365 : 30) * DAY,
            }
          : { id: `fake_evt_fail_${checkoutRef}_${now}`, type: 'payment.failed', created: now, subscriptionId: sub.id },
      ),
    );
    return {
      ...r,
      redirect: ok
        ? `${this.cfg.webBase}/kayit/tamam?sub=${sub.id}`
        : `${this.cfg.webBase}/kayit?adim=odeme&sub=${sub.id}&hata=1`,
    };
  }

  /** Sağlayıcıdan bağımsız olayı uygula (idempotent). */
  async apply(event: PaymentEvent, now = new Date()): Promise<WebhookResult> {
    let ev = event;
    const res = await this.db.transaction(async (tx) => {
      const fresh = await tx
        .insert(paymentWebhook)
        .values({
          provider: ev.provider,
          providerEventId: ev.eventId,
          type: ev.rawType.slice(0, 100),
          outcome: 'pending',
          receivedAt: now,
          providerSubscriptionRef: ev.providerSubscriptionRef ?? null,
        })
        .onConflictDoNothing()
        .returning({ id: paymentWebhook.providerEventId });
      if (!fresh.length) return { duplicate: true, outcome: 'duplicate', notified: false, cancels: false };
      const sub = await this.locate(tx, ev);
      let outcome: string = 'unmatched';
      let notified = false;
      let cancels = false;
      let review = false;
      const orphan = !sub && (ev.type === 'CHECKOUT_COMPLETED' || ev.type === 'PAYMENT_SUCCEEDED');
      if (orphan)
        // iyzico bildirimi abonelik kimliğimizi taşımaz: sonucu bekleyen sayfalar hemen sorulsun, ödeyen bulunsun.
        await tx
          .update(checkoutSession)
          .set({ nextCheckAt: now })
          .where(
            and(
              eq(checkoutSession.provider, ev.provider),
              isNull(checkoutSession.completedAt),
              gt(checkoutSession.createdAt, new Date(now.getTime() - CHECKOUT_RECHECK_MS)),
            ),
          );
      if (sub) {
        ev = this.withPeriodEnd(sub, ev);
        const tr = (await this.paidTwice(tx, sub, ev))
          ? ({ patch: {}, outcome: 'double_charge' } satisfies Transition)
          : onPaymentEvent(sub.id, factsOf(sub), ev, now);
        const paid = tr.outcome === 'applied' && tr.patch.status === 'ACTIVE';
        // Referansın hangi sağlayıcıya ait olduğu da yazılsın (metadata ile eşleşme, sağlayıcı değişimi).
        if (sub.provider !== ev.provider && (paid || (!sub.provider && tr.patch.providerSubscriptionRef))) {
          await tx.update(subscription).set({ provider: ev.provider }).where(eq(subscription.id, sub.id));
        }
        const oldRef = sub.providerSubscriptionRef;
        if (paid && oldRef && tr.patch.providerSubscriptionRef && tr.patch.providerSubscriptionRef !== oldRef) {
          // Müşteri yeni kartla yeniden ödedi: eski sağlayıcı aboneliği kapanır, iki yerden tahsilat olmaz.
          await queueProviderCancel(
            tx,
            { provider: sub.provider as ProviderName, ref: oldRef, subscriptionId: sub.id, reason: 'REPLACED' },
            now,
          );
          cancels = true;
        }
        if (ev.checkoutRef && ev.type === 'CHECKOUT_COMPLETED')
          await tx
            .insert(checkoutSession)
            .values({
              provider: ev.provider,
              ref: ev.checkoutRef,
              subscriptionId: sub.id,
              createdAt: now,
              ...completed(ev, tr, now),
            })
            .onConflictDoUpdate({
              target: [checkoutSession.provider, checkoutSession.ref],
              set: completed(ev, tr, now),
            });
        if (tr.outcome === 'double_charge') {
          if (ev.providerSubscriptionRef)
            await queueProviderCancel(
              tx,
              {
                provider: ev.provider,
                ref: ev.providerSubscriptionRef,
                subscriptionId: sub.id,
                reason: 'DOUBLE_CHARGE',
              },
              now,
            );
          cancels = true;
          await this.audit(tx, { kind: 'SYSTEM', id: ev.provider }, 'subscription.double_charge', sub.id, {
            provider: ev.provider,
            providerEventId: ev.eventId.slice(0, 200),
          });
          review = await this.paymentReview(tx, { ...ev, subscriptionId: sub.id }, now, sub.countryCode);
        }
        if (ev.type === 'CHARGE_REVERSED')
          await this.audit(tx, { kind: 'SYSTEM', id: ev.provider }, 'subscription.charge_reversed', sub.id, {
            provider: ev.provider,
            type: ev.rawType.slice(0, 100),
            providerEventId: ev.eventId.slice(0, 200),
          });
        await this.write(
          tx,
          sub,
          tr,
          now,
          { kind: 'SYSTEM', id: ev.provider },
          `subscription.${ev.type.toLowerCase()}`,
        );
        outcome = tr.outcome;
        notified = !!tr.notify || review;
      }
      await tx
        .update(paymentWebhook)
        .set({ outcome, subscriptionId: sub?.id ?? null, needsReview: orphan })
        .where(and(eq(paymentWebhook.provider, ev.provider), eq(paymentWebhook.providerEventId, ev.eventId)));
      return { duplicate: false, outcome, notified, cancels, subId: sub?.id };
    });
    if (res.notified) this.outbox.notifyCommitted();
    const line = `Ödeme olayı ${ev.provider} ${ev.rawType} → ${res.outcome}${'subId' in res && res.subId ? ` (abonelik=${res.subId})` : ''}`;
    if (res.outcome === 'double_charge') this.log.error(`${line}: iade gerekiyor`);
    else if (res.outcome === 'unmatched') this.log.error(`${line}: hiçbir abonelikle eşleşmedi`);
    else this.log.log(line);
    if (res.cancels) await this.drainCancels(now);
    return { received: true, duplicate: res.duplicate, outcome: res.outcome };
  }

  /** Dönem sonu gelmeyen ödemede (iyzico webhook'u, Stripe checkout) yenileme tarihi paketten hesaplanır. */
  private withPeriodEnd(sub: Row, ev: PaymentEvent): PaymentEvent {
    if (ev.periodEnd || (ev.type !== 'CHECKOUT_COMPLETED' && ev.type !== 'PAYMENT_SUCCEEDED')) return ev;
    // Yenileme tarihi zaten ileride: aynı dönemin ikinci bildirimi (yenileme birkaç gün erken de çekilebilir).
    if (sub.status === 'ACTIVE' && sub.renewsAt && sub.renewsAt.getTime() > ev.occurredAt.getTime() + 2 * DAY)
      return ev;
    return { ...ev, periodEnd: addInterval(ev.occurredAt, (planOf(sub.plan) ?? planOf('STANDARD')!).interval) };
  }

  /** Abonelik başka bir ödeme sayfasıyla zaten ödenmiş (sağlayıcı abonelik kimliği dönmese de yakalanır). */
  private async paidTwice(tx: Tx, sub: Row, ev: PaymentEvent): Promise<boolean> {
    if (ev.type !== 'CHECKOUT_COMPLETED' || sub.status !== 'ACTIVE' || !ev.checkoutRef) return false;
    if (ev.providerSubscriptionRef && ev.providerSubscriptionRef === sub.providerSubscriptionRef) return false;
    const done = await tx
      .select({ ref: checkoutSession.ref })
      .from(checkoutSession)
      .where(and(eq(checkoutSession.subscriptionId, sub.id), isNotNull(checkoutSession.completedAt)));
    return done.some((d) => d.ref !== ev.checkoutRef);
  }

  private async checkoutOf(provider: ProviderName, ref: string): Promise<{ sub: Row; completed: boolean } | undefined> {
    const [r] = await this.db
      .select({ sub: subscription, completedAt: checkoutSession.completedAt })
      .from(checkoutSession)
      .innerJoin(subscription, eq(subscription.id, checkoutSession.subscriptionId))
      .where(and(eq(checkoutSession.provider, provider), eq(checkoutSession.ref, ref)));
    return r && { sub: r.sub, completed: !!r.completedAt };
  }

  private async locate(
    tx: Tx,
    ev: Pick<PaymentEvent, 'provider' | 'type' | keyof PaymentRefs>,
  ): Promise<Row | undefined> {
    const lock = async (where: ReturnType<typeof eq>) =>
      (await tx.select().from(subscription).where(where).for('update').limit(1))[0];
    if (ev.subscriptionId && UUID.test(ev.subscriptionId)) {
      const r = await lock(eq(subscription.id, ev.subscriptionId));
      if (r) return r;
    }
    if (ev.providerSubscriptionRef) {
      const r = await lock(
        and(
          eq(subscription.provider, ev.provider),
          eq(subscription.providerSubscriptionRef, ev.providerSubscriptionRef),
        )!,
      );
      if (r) return r;
    }
    // Müşteri kimliğiyle yalnız iade / ters ibraz eşlenir: ödeme, abonelik ya da sayfa kimliği olmadan işlenmez.
    const customer = ev.type === 'CHARGE_REVERSED' ? ev.providerCustomerRef : undefined;
    if (customer) {
      const r = await lock(
        and(eq(subscription.provider, ev.provider), eq(subscription.providerCustomerRef, customer))!,
      );
      if (r) return r;
    }
    // Açılmış herhangi bir ödeme sayfası ya da onunla başlayan sağlayıcı aboneliği.
    for (const where of [
      ev.checkoutRef && eq(checkoutSession.ref, ev.checkoutRef),
      ev.providerSubscriptionRef && eq(checkoutSession.providerSubscriptionRef, ev.providerSubscriptionRef),
      customer && eq(checkoutSession.providerCustomerRef, customer),
    ]) {
      if (!where) continue;
      const [c] = await tx
        .select({ id: checkoutSession.subscriptionId })
        .from(checkoutSession)
        .where(and(eq(checkoutSession.provider, ev.provider), where))
        .limit(1);
      if (c) return lock(eq(subscription.id, c.id));
    }
    return undefined;
  }

  /**
   * İade ya da elle eşleme bekleyen ödeme → amire O-PAYMENT-REVIEW (kalıcı kayıt; "Gördüm" diyen denetime yazılır).
   * Aynı sağlayıcı aboneliğinin aynı günkü bildirimleri (sayfa sonucu + sipariş) tek uyarıdır; sonraki tahsilat yeni
   * uyarıdır. Kişi kimliği verilmez: konsol olaysız uyarıda kişiyi görünce "SOS olayı aç" önerir.
   */
  private paymentReview(
    tx: Tx,
    ev: Pick<PaymentEvent, 'provider' | 'eventId' | 'providerSubscriptionRef' | 'subscriptionId'>,
    now: Date,
    countryCode?: string,
  ): Promise<boolean> {
    const what = ev.providerSubscriptionRef
      ? `${ev.providerSubscriptionRef}:${now.toISOString().slice(0, 10)}`
      : ev.eventId;
    return raiseSupervisorAlert(
      tx,
      this.outbox,
      {
        code: 'O-PAYMENT-REVIEW',
        dedupeKey: `O-PAYMENT-REVIEW:${ev.provider}:${what}`,
        eventId: ev.subscriptionId ? `subscription:${ev.subscriptionId}` : `payment:${ev.provider}:${ev.eventId}`,
        eventType: 'SYSTEM',
        at: now.toISOString(),
      },
      countryCode,
    );
  }

  // ---- iptal, yeniden başlatma, durum ----

  /**
   * İptal (OWNER / yönetici). Ödenmiş dönemde koruma yenileme tarihine kadar sürer (CANCELING), yeni tahsilat olmaz;
   * denemede ve ödeme beklerken hemen CANCELED. Süren acil olay (P1–P2) varken koruma kapanmaz: iptal olay kapanınca
   * işlenir. Sağlayıcıya ulaşılamazsa 502 ve hiçbir şey değişmez (ücretlendirme sürerdi).
   */
  async cancel(actor: Actor, personId: string, now = new Date()): Promise<SubscriptionView> {
    await this.owner(actor, personId);
    const sub = await this.openOf(personId);
    if (sub.cancelAt) return this.view(sub.id, now, actor);
    const end = sub.status === 'ACTIVE' ? this.paidUntil(sub, now) : null;
    if (sub.provider && sub.providerSubscriptionRef)
      await this.atProvider(sub, 'İptal', (p) => p.cancel(sub.providerSubscriptionRef!, { atPeriodEnd: !!end }));
    const until = await this.db.transaction(async (tx) => {
      const [locked] = await tx.select().from(subscription).where(eq(subscription.id, sub.id)).for('update');
      // Çift tık: ilk istek bu arada iptali yazdı; ikincisi aynı görünümü döner, bildirim ve denetim yinelenmez.
      if (!locked || locked.status === 'CANCELED' || locked.cancelAt) return null;
      const at = end ?? now;
      const wait = !!end || (await hasOpenEvent(tx, personId, 2));
      await this.write(
        tx,
        locked,
        {
          patch: wait
            ? {
                cancelAt: at,
                refundMinor: end ? refundMinor(locked, now) : null,
                // Son haftada iptalde bu bildirim zaten tarihi söyler; hatırlatma ayrıca gitmez.
                ...(at.getTime() - now.getTime() <= CANCEL_NOTICE_DAYS * DAY ? { renewNoticeAt: now } : {}),
              }
            : { status: 'CANCELED', canceledAt: now, cancelAt: null },
          outcome: 'applied',
        },
        now,
        actor,
        wait ? 'subscription.cancel_scheduled' : 'subscription.canceled',
      );
      const vars = { date: dateText(at, await this.timezoneOf(tx, personId)) };
      // Anahtar döneme değil bu iptale bağlı: "iptal → geri al → yeniden iptal" aynı dönemde de onaylanır.
      // Koruma hemen durduysa "bugüne kadar sürer" yanlış güven verir; beklerken bitişte F-CANCEL-ENDED ayrıca gider.
      for (const code of wait ? ['F-CANCEL-CONFIRM', 'F-CANCEL-MEMBERS'] : ['F-CANCEL-CONFIRM-NOW', 'F-CANCEL-ENDED'])
        await this.notice(
          tx,
          locked,
          { code, dedupeKey: `subscription:${sub.id}:cancel:${now.getTime()}:${code}`, vars },
          now,
        );
      return at;
    });
    if (until) this.outbox.notifyCommitted();
    this.log.log(`İptal: abonelik=${sub.id}`);
    return this.view(sub.id, now, actor);
  }

  /** Dönem sonu iptalini geri al. iyzico'da mümkün değil (sağlayıcı aboneliği bitirmiştir) → 409. */
  async undoCancel(actor: Actor, personId: string, now = new Date()): Promise<SubscriptionView> {
    await this.owner(actor, personId);
    const sub = await this.openOf(personId);
    if (!sub.cancelAt) throw fail(ConflictException, 'F-ERR-SUB-NOT-CANCELING');
    if (!this.undoable(sub)) throw fail(ConflictException, 'F-ERR-CANCEL-UNDO-OFF');
    if (sub.providerSubscriptionRef)
      await this.atProvider(sub, 'İptali geri alma', (p) => p.undoCancel!(sub.providerSubscriptionRef!));
    await this.db.transaction(async (tx) => {
      const [locked] = await tx.select().from(subscription).where(eq(subscription.id, sub.id)).for('update');
      if (!locked?.cancelAt) return;
      if (locked.status === 'CANCELED') throw fail(ConflictException, 'F-ERR-CANCEL-UNDO-OFF');
      await this.write(
        tx,
        locked,
        {
          // Yenileme yeniden geçerli: tahsilat ön bildirimi de yeniden gidebilir.
          patch: { cancelAt: null, refundMinor: null, renewNoticeAt: null },
          notify: { code: 'F-CANCEL-UNDONE', dedupeKey: `subscription:${sub.id}:cancel-undone:${now.getTime()}` },
          outcome: 'applied',
        },
        now,
        actor,
        'subscription.cancel_undone',
      );
    });
    this.outbox.notifyCommitted();
    return this.view(sub.id, now, actor);
  }

  /**
   * İptal edilmiş aboneliği yeniden başlat: aynı kişi, adres ve rehber; deneme yok. Koruma ödeme alınınca açılır
   * (askıda başlar): tekrarlanan iptal / başlatma bedelsiz süre kazandırmaz. Canlı kapısı kapalıyken ödeme yolu yoktur;
   * bu durumda ödeme bekleyerek, koruma açık başlar.
   * Hesabı kapatma isteği süren acil olayı bekliyorsa (henüz hiçbir şey kapanmadı) yalnız istekten vazgeçilir.
   */
  async restart(actor: Actor, personId: string, now = new Date()): Promise<SubscriptionView> {
    await this.owner(actor, personId);
    const old = await currentSubscription(this.db, personId);
    if (!old) throw fail(NotFoundException, 'F-ERR-SUB-NOT-FOUND');
    const fresh = uuidv7();
    const open = this.launchOpen();
    const id = await this.db.transaction(async (tx) => {
      await tx.select().from(protectedPerson).where(eq(protectedPerson.id, personId)).for('update');
      const [running] = await tx
        .select({ id: subscription.id })
        .from(subscription)
        .where(and(eq(subscription.protectedPersonId, personId), ne(subscription.status, 'CANCELED')));
      const [closed] = await tx
        .select()
        .from(accountTermination)
        .where(eq(accountTermination.protectedPersonId, personId))
        .for('update');
      if (running) {
        if (!closed || closed.completedAt) throw fail(ConflictException, 'F-ERR-SUB-ACTIVE');
        await withdrawTermination(tx, closed, actor, now);
        return running.id;
      }
      if (actor.kind === 'FAMILY') await this.profile.assertPersonLimit(tx, actor.id!);
      if (closed && (closed.reason === 'DECEASED' || closed.purgedAt))
        throw fail(ConflictException, 'F-ERR-ACCOUNT-CLOSED');
      if (closed) await withdrawTermination(tx, closed, actor, now);
      await tx.insert(subscription).values({
        id: fresh,
        protectedPersonId: personId,
        plan: old.plan,
        status: 'PAST_DUE',
        startedAt: now,
        countryCode: old.countryCode,
        kvkkNoticeVersion: old.kvkkNoticeVersion,
        explicitConsentAt: old.explicitConsentAt,
        trialUsed: true,
        trialSubject: old.trialSubject,
        pastDueSince: now,
        graceUntil: open ? now : new Date(now.getTime() + GRACE_DAYS * DAY),
        suspendedAt: open ? now : null,
        updatedAt: now,
      });
      await tx
        .update(protectedPerson)
        .set({ status: 'PAST_DUE', updatedAt: now })
        .where(eq(protectedPerson.id, personId));
      await this.audit(tx, actor, 'subscription.restarted', fresh, { previous: old.id });
      return fresh;
    });
    this.log.log(`Yeniden başlatma: abonelik=${id}`);
    return this.view(id, now, actor);
  }

  /** Ödenmiş dönemin sonu; yenileme tarihi yoksa (eski iyzico kayıtları) paketten hesaplanır. */
  private paidUntil(sub: Row, now: Date): Date {
    if (sub.renewsAt && sub.renewsAt > now) return sub.renewsAt;
    const interval = (planOf(sub.plan) ?? planOf('STANDARD')!).interval;
    const from = sub.renewsAt ?? sub.lastProviderEventAt ?? sub.startedAt;
    let end = addInterval(from, interval);
    for (let n = 2; end <= now && n < 1000; n++) end = addInterval(from, interval, n);
    return end;
  }

  private undoable(sub: Row): boolean {
    if (!sub.cancelAt || sub.status === 'CANCELED') return false;
    if (!sub.providerSubscriptionRef) return true;
    // PAST_DUE'de sağlayıcı aboneliği hemen bitirilir.
    return sub.status === 'ACTIVE' && !!this.providers.byName(sub.provider as ProviderName)?.undoCancel;
  }

  private async atProvider(sub: Row, what: string, call: (p: PaymentProvider) => Promise<void>): Promise<void> {
    try {
      const provider = this.providers.byName(sub.provider as ProviderName);
      if (!provider) throw new Error('sağlayıcı kapalı');
      await call(provider);
    } catch (e) {
      // Sağlayıcıda değişmeden yerelde değiştirmek ücretlendirmeyi sürdürür: kullanıcı tekrar dener.
      this.log.warn(`${what} (abonelik=${sub.id}, ${sub.provider}): ${safeError(e)}`);
      throw fail(BadGatewayException, 'F-ERR-PROVIDER-UNREACHABLE');
    }
  }

  async status(actor: Actor, personId: string, now = new Date()): Promise<SubscriptionView> {
    await this.profile.authorize(actor, personId);
    const r = await currentSubscription(this.db, personId);
    if (!r) throw fail(NotFoundException, 'F-ERR-SUB-NOT-FOUND');
    return this.view(r.id, now, actor);
  }

  /** Kayıt akışındaki web (adım 3) için: yalnız durum, kişisel veri yok. */
  async statusWithToken(subscriptionId: string, token: unknown, now = new Date()): Promise<SubscriptionView> {
    const sub = await this.bySignupToken(subscriptionId, token);
    return this.view(sub.id, now);
  }

  async view(id: string, now = new Date(), actor?: Actor): Promise<SubscriptionView> {
    const [r] = await this.db.select().from(subscription).where(eq(subscription.id, id));
    if (!r) throw fail(NotFoundException, 'F-ERR-SUB-NOT-FOUND');
    const e = await effectiveNow(this.db, r, now);
    const price = isCountry(r.countryCode) ? planOf(r.plan)?.prices[r.countryCode] : undefined;
    return {
      id: r.id,
      protectedPersonId: r.protectedPersonId,
      plan: r.plan,
      countryCode: r.countryCode,
      status: r.status as SubscriptionStatus,
      effectiveStatus: e.status,
      protectionActive: e.protectionActive,
      until: iso(e.until),
      trialEndsAt: iso(r.trialEndsAt),
      canceledAt: iso(r.canceledAt),
      provider: (r.provider as ProviderName | null) ?? null,
      paymentMethodOnFile: !!r.providerSubscriptionRef,
      renewsAt: r.status === 'ACTIVE' && !r.cancelAt ? iso(r.renewsAt) : null,
      cancelAt: iso(r.cancelAt),
      cancelUndoable: this.undoable(r),
      amountMinor: price?.amountMinor ?? null,
      currency: price?.currency ?? null,
      closed: await terminationOf(this.db, r.protectedPersonId),
      ...(actor?.kind === 'ADMIN' ? { refundEstimateMinor: r.refundMinor } : {}),
    };
  }

  // ---- deneme ve zaman ----

  /**
   * Operatör kuyruğuna ulaşmış, kişinin "İyiyim" ile iptal etmediği gerçek SOS / düşme kapandı → deneme sonu =
   * kapanış + 24 sa (acil durumda 72 sa). Olay sürerken aileye ödeme bildirimi gitmez.
   */
  async onEventClosed(eventId: string, now = new Date()): Promise<boolean> {
    if (!UUID.test(eventId)) return false;
    return this.db.transaction(async (tx) => {
      const [ev] = await this.trialAlarms(tx, sql`e.id = ${eventId}::uuid`);
      if (!ev || !UUID.test(ev.personId)) return false;
      const [sub] = await tx
        .select()
        .from(subscription)
        .where(and(eq(subscription.protectedPersonId, ev.personId), eq(subscription.status, 'TRIAL')))
        .for('update');
      return !!sub && this.endTrialAfter(tx, sub, ev, now);
    });
  }

  private async endTrialAfter(tx: Tx, sub: Row, ev: ClosedAlarm, now: Date): Promise<boolean> {
    if (ev.closedAt < sub.startedAt) return false;
    const patch = onAlarmClosed(factsOf(sub), ev.closedAt, ev.outcome);
    if (!patch || patch.trialEndsAt!.getTime() === sub.trialEndsAt?.getTime()) return false;
    await this.write(
      tx,
      sub,
      { patch, outcome: 'applied' },
      now,
      { kind: 'SYSTEM' },
      'subscription.trial_ended_by_event',
    );
    return true;
  }

  private async trialAlarms(tx: Tx, where: ReturnType<typeof sql>): Promise<ClosedAlarm[]> {
    const types = sql.join(
      TRIAL_ENDING_TYPES.map((x) => sql`${x}`),
      sql`, `,
    );
    const r = (await tx.execute(sql`
      SELECT e.protected_person_id AS person_id, e.closed_at, e.confirmed_outcome AS outcome
      FROM event.event e
      WHERE ${where} AND e.state = 'CLOSED' AND e.closed_at IS NOT NULL AND NOT e.is_test AND e.type IN (${types})
        AND EXISTS (SELECT 1 FROM event.transition t WHERE t.event_id = e.id AND t.to_state = 'OPERATOR_QUEUE')
        AND NOT EXISTS (SELECT 1 FROM event.transition t WHERE t.event_id = e.id AND t.to_state = 'CANCELLED_BY_USER')
      ORDER BY e.closed_at DESC LIMIT 1`)) as unknown as Rows<{
      person_id: string;
      closed_at: Date | string;
      outcome: string | null;
    }>;
    return r.rows.map((x) => ({ personId: x.person_id, closedAt: new Date(x.closed_at), outcome: x.outcome }));
  }

  /**
   * Zaman taraması: deneme bitti → PAST_DUE (F-SUB-TRIAL-ENDED); bekleme bitti → askıda (F-SUB-SUSPENDED); iptal
   * tarihi geldi → CANCELED; ön bildirimler; haber gelmeyen yenileme; bekleyen sağlayıcı iptalleri. Durum değişen
   * abonelik sayısını döner. Kişinin süren (test olmayan) olayı varken durum değişmez: acil durumun ortasında ödeme
   * mesajı gitmez, koruma kapanmaz; olay kapanınca sonraki taramada işlenir. Canlı kapısı kapalıyken deneme ve bekleme
   * süreleri ilerlemez (`holdDeadlines`). Hesabı kapatma isteği bekleyen kişiye bakılmaz: aboneliği kapatma işi bitirir,
   * vefatta aileye bildirim gitmesin.
   */
  async sweep(now = new Date()): Promise<number> {
    if (!this.launchOpen()) await this.holdDeadlines(now);
    const due = (await this.db.execute(sql`
      SELECT s.id FROM profile.subscription s
      WHERE s.status <> 'CANCELED'
        AND (s.cancel_at <= ${now}
          OR (s.cancel_at IS NULL AND s.status = 'TRIAL'
              AND COALESCE(s.trial_ends_at, s.started_at + interval '${sql.raw(String(TRIAL_DAYS))} days') <= ${now})
          OR (s.cancel_at IS NULL AND s.status = 'PAST_DUE' AND s.suspended_at IS NULL AND s.grace_until <= ${now}))
        AND NOT EXISTS (
          SELECT 1 FROM event.event e
          WHERE e.protected_person_id = s.protected_person_id::text AND e.state <> 'CLOSED' AND NOT e.is_test)
        AND NOT EXISTS (
          SELECT 1 FROM profile.account_termination x WHERE x.protected_person_id = s.protected_person_id)
      LIMIT 500`)) as unknown as Rows<{ id: string }>;
    let n = 0;
    for (const { id } of due.rows) {
      const changed = await this.db.transaction(async (tx) => {
        const [sub] = await tx.select().from(subscription).where(eq(subscription.id, id)).for('update');
        const tr = sub && onSweep(sub.id, factsOf(sub), now);
        if (!sub || !tr || (await hasOpenEvent(tx, sub.protectedPersonId))) return false;
        if (sub.status === 'TRIAL' && !sub.cancelAt) {
          // Kapanış bildirimi bu taramadan sonra gelebilir: az önce kapanan alarmın 24 / 72 saati burada da sayılır.
          const [ev] = await this.trialAlarms(tx, sql`e.protected_person_id = ${sub.protectedPersonId}`);
          if (ev && (onAlarmClosed(factsOf(sub), ev.closedAt, ev.outcome)?.trialEndsAt ?? now) > now) {
            await this.endTrialAfter(tx, sub, ev, now);
            return false;
          }
        }
        const action =
          tr.patch.status === 'CANCELED'
            ? 'subscription.canceled'
            : tr.notify?.code === 'F-SUB-SUSPENDED'
              ? 'subscription.suspended'
              : 'subscription.past_due';
        await this.write(tx, sub, tr, now, { kind: 'SYSTEM' }, action);
        return true;
      });
      if (changed) n++;
    }
    const reminded = await this.remind(now);
    if (n || reminded) this.outbox.notifyCommitted();
    if (n) this.log.log(`Abonelik taraması: ${n} değişti`);
    billingSweepAt.setToCurrentTime();
    await this.askProviders(now);
    return n;
  }

  /** Taramanın sağlayıcıya çıkan bölümü. Süreler ve bildirimler bundan önce biter, yavaş sağlayıcı onları bekletmez. */
  private async askProviders(now: Date): Promise<void> {
    if (this.askingProviders) return;
    this.askingProviders = true;
    try {
      // Bir adımın hatası sonrakileri (bekleyen iptaller) durdurmasın; hepsi sonraki taramada yeniden denenir.
      const steps: [string, () => Promise<unknown>][] = [
        ['ödeme sayfası sonucu', () => this.recheckCheckouts(now)],
        ['eşleşmeyen ödeme', () => this.reviewUnmatched(now)],
        ['yenileme', () => this.reconcile(now)],
        ['sağlayıcı iptali', () => this.drainCancels(now)],
      ];
      for (const [name, run] of steps)
        await run().catch((e) => this.log.error(`Abonelik taraması, ${name} adımı tamamlanmadı: ${safeError(e)}`));
    } finally {
      this.askingProviders = false;
    }
  }

  /**
   * Sonucu bilinmeyen ödeme sayfaları (S-C-031): müşteri ödedikten sonra tarayıcıyı kapattı ya da dönüşte iyzico
   * okunamadı. Açılıştan 2 dakika sonra başlayıp artan aralıkla (en çok saatte bir) 48 saat sorulur; sonuç tarayıcı
   * dönüşüyle aynı yoldan işlenir. Satır sorulmadan önce sıradaki ana ertelenir: iki API kopyası aynı sayfayı sormaz.
   * Ödenmemiş sayfada iyzico hata döner; bu beklenen durumdur.
   */
  private async recheckCheckouts(now: Date): Promise<void> {
    const asked = this.providers.all().filter((p) => p.completeCheckout);
    if (!asked.length) return;
    const names = sql.join(
      asked.map((p) => sql`${p.name}`),
      sql`, `,
    );
    const due = (await this.db.execute(sql`
      UPDATE profile.checkout_session c SET
        check_attempts = c.check_attempts + 1,
        next_check_at = ${now}::timestamptz + least(60, 2 ^ least(c.check_attempts + 1, 6)) * interval '1 minute'
      FROM (
        SELECT provider, ref FROM profile.checkout_session
        WHERE completed_at IS NULL AND provider IN (${names})
          AND created_at > ${new Date(now.getTime() - CHECKOUT_RECHECK_MS)}
          AND COALESCE(next_check_at, created_at + interval '2 minutes') <= ${now}
        ORDER BY COALESCE(next_check_at, created_at) LIMIT 10 FOR UPDATE SKIP LOCKED) d
      WHERE c.provider = d.provider AND c.ref = d.ref
      RETURNING c.provider, c.ref, c.subscription_id`)) as unknown as Rows<{
      provider: ProviderName;
      ref: string;
      subscription_id: string;
    }>;
    for (const x of due.rows) {
      const where = `(abonelik=${x.subscription_id}, ${x.provider})`;
      const ev = await this.providers.byName(x.provider)!.completeCheckout!(x.ref).catch(
        (e) => void this.log.debug(`Ödeme sayfası sonucu yok ${where}: ${safeError(e)}`),
      );
      if (!ev) continue;
      await this.apply({ ...ev, subscriptionId: x.subscription_id }, now).catch((e) =>
        this.log.error(`Ödeme sayfası sonucu işlenemedi, yeniden denenecek ${where}: ${safeError(e)}`),
      );
    }
  }

  /**
   * Eşleşmeyen ödeme (S-C-020): para alındı, abonelik bulunamadı. Bu arada ödeme sayfası sonucuyla açılmış aboneliğe
   * bağlanabiliyorsa bağlanır; yoksa amire uyarı gider.
   */
  private async reviewUnmatched(now: Date): Promise<void> {
    const rows = await this.db
      .select()
      .from(paymentWebhook)
      .where(
        and(
          eq(paymentWebhook.needsReview, true),
          lte(paymentWebhook.receivedAt, new Date(now.getTime() - UNMATCHED_REVIEW_MS)),
        ),
      )
      .limit(50);
    let raised = false;
    for (const w of rows) {
      const provider = w.provider as ProviderName;
      const alerted = await this.db.transaction(async (tx) => {
        const key = and(eq(paymentWebhook.provider, w.provider), eq(paymentWebhook.providerEventId, w.providerEventId));
        const [mine] = await tx
          .update(paymentWebhook)
          .set({ needsReview: false })
          .where(and(key, eq(paymentWebhook.needsReview, true)))
          .returning({ id: paymentWebhook.providerEventId });
        if (!mine) return false; // öbür API kopyası aldı
        const ref = w.providerSubscriptionRef ?? undefined;
        const sub = ref && (await this.locate(tx, { provider, type: 'IGNORED', providerSubscriptionRef: ref }));
        if (sub) await tx.update(paymentWebhook).set({ subscriptionId: sub.id }).where(key);
        if (sub && sub.status === 'ACTIVE') return false;
        return this.paymentReview(
          tx,
          {
            provider,
            eventId: w.providerEventId,
            providerSubscriptionRef: ref,
            ...(sub ? { subscriptionId: sub.id } : {}),
          },
          now,
          sub ? sub.countryCode : undefined,
        );
      });
      raised ||= alerted;
    }
    if (raised) this.outbox.notifyCommitted();
  }

  /**
   * Kapı kapalıyken müşteri ödeyemez: süresi dolmak üzere olan deneme ve ödeme beklemesi, kapı açıldığında en az
   * `GRACE_DAYS` gün kalacak biçimde ileri alınır. Koruma kapanmaz, "ödemeyi tamamlayın" bildirimi gitmez; kapı
   * açılınca süre buradan işler. Bir gün pay bırakılır ki satır her taramada değil günde bir yazılsın.
   */
  private async holdDeadlines(now: Date): Promise<void> {
    const min = new Date(now.getTime() + GRACE_DAYS * DAY);
    const until = new Date(min.getTime() + DAY);
    const r = (await this.db.execute(sql`
      UPDATE profile.subscription SET
        trial_ends_at = CASE WHEN status = 'TRIAL' THEN ${until}::timestamptz ELSE trial_ends_at END,
        grace_until = CASE WHEN status = 'PAST_DUE' THEN ${until}::timestamptz ELSE grace_until END,
        updated_at = ${now}
      WHERE cancel_at IS NULL AND (
        (status = 'TRIAL'
          AND COALESCE(trial_ends_at, started_at + interval '${sql.raw(String(TRIAL_DAYS))} days') <= ${min})
        OR (status = 'PAST_DUE' AND suspended_at IS NULL
          AND COALESCE(grace_until, past_due_since, started_at) <= ${min}))
      RETURNING id`)) as unknown as Rows<{ id: string }>;
    if (r.rows.length) this.log.warn(`Canlı kapısı kapalı: ${r.rows.length} aboneliğin süresi ileri alındı`);
  }

  /**
   * Deneme sonu (7 / 1 gün), yıllık yenileme (30 / 7 gün) ve iptal edilmiş korumanın bitişi (7 gün) ön bildirimleri;
   * kişinin saatinde 09–20 arası.
   */
  private async remind(now: Date): Promise<number> {
    const due = (await this.db.execute(sql`
      SELECT s.id FROM (
        SELECT *, COALESCE(trial_ends_at, started_at + interval '${sql.raw(String(TRIAL_DAYS))} days') AS trial_end
        FROM profile.subscription WHERE status IN ('TRIAL', 'ACTIVE')) s
      WHERE NOT EXISTS (
          SELECT 1 FROM profile.account_termination x WHERE x.protected_person_id = s.protected_person_id)
        AND ((s.cancel_at > ${now} AND s.cancel_at <= ${new Date(now.getTime() + CANCEL_NOTICE_DAYS * DAY)}
              AND (s.renew_notice_at IS NULL
                OR s.renew_notice_at < s.cancel_at - interval '${sql.raw(String(CANCEL_NOTICE_DAYS))} days'))
          OR (s.cancel_at IS NULL AND s.status = 'TRIAL' AND s.trial_end > ${now}
              AND s.trial_end <= ${new Date(now.getTime() + 7 * DAY)}
              AND (s.trial_end_notice_at IS NULL
                OR s.trial_end_notice_at < s.trial_end - interval '7 days'
                OR (s.trial_end_notice_at < s.trial_end - interval '1 day'
                  AND s.trial_end - interval '1 day' <= ${now})))
          OR (s.cancel_at IS NULL AND s.status = 'ACTIVE' AND s.plan LIKE '%YEARLY'
              AND s.renews_at > ${now} AND s.renews_at <= ${new Date(now.getTime() + 30 * DAY)}
              AND (s.renew_notice_at IS NULL OR s.renew_notice_at < s.renews_at - interval '30 days'
                OR (s.renew_notice_at < s.renews_at - interval '7 days' AND s.renews_at - interval '7 days' <= ${now}))))
      LIMIT 500`)) as unknown as Rows<{ id: string }>;
    let n = 0;
    for (const { id } of due.rows)
      n += await this.db.transaction(async (tx) => {
        const [sub] = await tx.select().from(subscription).where(eq(subscription.id, id)).for('update');
        const m = sub && dueReminder(sub.id, factsOf(sub), now);
        if (!sub || !m) return 0;
        const tz = await this.timezoneOf(tx, sub.protectedPersonId);
        if (!daytime(now, tz) || (await hasOpenEvent(tx, sub.protectedPersonId))) return 0;
        await tx.update(subscription).set(m.patch).where(eq(subscription.id, id));
        const code = {
          TRIAL_7D: 'F-SUB-TRIAL-7D',
          TRIAL_1D: 'F-SUB-TRIAL-1D',
          RENEW: 'F-SUB-RENEW-SOON',
          CANCEL: 'F-CANCEL-MEMBERS',
        }[m.kind];
        const vars: Record<string, string> | undefined =
          m.kind === 'RENEW'
            ? { date: dateText(sub.renewsAt!, tz), amount: amountText(sub.plan, sub.countryCode) }
            : m.kind === 'CANCEL'
              ? { date: dateText(sub.cancelAt!, tz) }
              : undefined;
        await this.notice(tx, sub, { code, dedupeKey: m.dedupeKey, ...(vars ? { vars } : {}) }, now);
        return 1;
      });
    return n;
  }

  /**
   * Yenileme tarihi 3 günden fazla geçmiş ama ne ödeme ne hata bildirimi gelmiş abonelik (kaçan webhook) sağlayıcıya
   * sorulur (aynı abonelik en sık 6 saatte bir): yeni dönem ödenmişse tarih ilerler, tahsilat başarısız ya da abonelik
   * bitmişse bekleme başlar. Sağlayıcı "etkin" dese de ödenmiş dönem gelecekte bitmiyorsa durum değişmez: tahsil
   * edilmemiş dönem ödenmiş sayılmaz. Sağlayıcı referansı olmayan (elle etkinleştirilmiş) aboneliğe bakılmaz.
   */
  private async reconcile(now: Date): Promise<void> {
    const rows = await this.db
      .select()
      .from(subscription)
      .where(
        and(
          eq(subscription.status, 'ACTIVE'),
          isNotNull(subscription.provider),
          isNotNull(subscription.providerSubscriptionRef),
          sql`${subscription.cancelAt} IS NULL`,
          sql`${subscription.renewsAt} < ${new Date(now.getTime() - RECONCILE_AFTER_DAYS * DAY)}`,
          sql`(${subscription.reconciledAt} IS NULL OR ${subscription.reconciledAt} < ${new Date(now.getTime() - RECONCILE_EVERY_MS)})`,
        ),
      )
      .limit(50);
    for (const sub of rows) {
      await this.db.update(subscription).set({ reconciledAt: now }).where(eq(subscription.id, sub.id));
      const name = sub.provider as ProviderName;
      const ref = sub.providerSubscriptionRef!;
      try {
        const provider = this.providers.byName(name);
        if (!provider?.fetchSubscription) throw new Error('sağlayıcı sorulamıyor');
        const { state, periodEnd } = await provider.fetchSubscription(ref);
        if (
          state === 'UNKNOWN' ||
          provider.reconcileLogOnly ||
          (state === 'ACTIVE' && !(periodEnd && periodEnd > now))
        ) {
          this.log.error(
            `Yenileme doğrulanamadı, elle bakılmalı (abonelik=${sub.id}, ${name}): durum=${state} dönem sonu=${iso(periodEnd) ?? '-'}`,
          );
          continue;
        }
        await this.apply(
          {
            provider: name,
            eventId: `reconcile:${sub.id}:${sub.renewsAt!.getTime()}:${state}`,
            type: ({ ACTIVE: 'PAYMENT_SUCCEEDED', UNPAID: 'PAYMENT_FAILED', ENDED: 'SUBSCRIPTION_CANCELED' } as const)[
              state
            ],
            occurredAt: now,
            subscriptionId: sub.id,
            providerSubscriptionRef: ref,
            ...(state === 'ACTIVE' ? { periodEnd } : {}),
            rawType: `reconcile.${state.toLowerCase()}`,
          },
          now,
        );
      } catch (e) {
        this.log.error(`Yenileme sorulamadı (abonelik=${sub.id}, ${name}): ${safeError(e)}`);
      }
    }
  }

  private drainCancels(now: Date): Promise<number> {
    return drainProviderCancels(
      this.db,
      (n) => this.providers.byName(n),
      now,
      (m) => this.log.error(m),
    );
  }

  // ---- iç ----

  private async write(
    tx: Tx,
    sub: Row,
    tr: Transition,
    now: Date,
    actor: { kind: string; id?: string },
    action: string,
  ) {
    const patch: Patch & { updatedAt: Date } = { ...tr.patch, updatedAt: now };
    await tx.update(subscription).set(patch).where(eq(subscription.id, sub.id));
    if (tr.patch.status && tr.patch.status !== sub.status)
      await tx
        .update(protectedPerson)
        .set({ status: tr.patch.status, updatedAt: now })
        .where(eq(protectedPerson.id, sub.protectedPersonId));
    if (tr.notify) await this.notice(tx, sub, tr.notify, now);
    if (
      tr.outcome === 'applied' &&
      (tr.patch.status || action.startsWith('subscription.trial') || action.startsWith('subscription.cancel_'))
    )
      await this.audit(tx, actor, action, sub.id, {
        from: sub.status,
        to: tr.patch.status ?? sub.status,
        ...(tr.patch.cancelAt ? { cancelAt: tr.patch.cancelAt.toISOString() } : {}),
        ...(tr.notify ? { notify: tr.notify.code } : {}),
      });
  }

  private notice(tx: Tx, sub: Row, n: NonNullable<Transition['notify']>, now: Date): Promise<void> {
    return publishNotice(this.outbox, tx, sub.protectedPersonId, n, now, sub.countryCode);
  }

  private async timezoneOf(tx: Pick<Db, 'select'>, personId: string): Promise<string> {
    const [p] = await tx
      .select({ tz: protectedPerson.timezone })
      .from(protectedPerson)
      .where(eq(protectedPerson.id, personId));
    return p?.tz ?? 'Europe/Istanbul';
  }

  /** Canlı kapısı (launch-gate.ts): üretimde taslak metin ya da fiyat varken yeni müşteri ve ödeme alınmaz. */
  assertOpen() {
    assertLaunchOpen(this.gate());
  }
  private launchOpen = () => !launchBlockers(this.gate()).length;
  private gate = () => ({ env: this.cfg.env, kvkkNoticeVersion: this.cfg.kvkkNoticeVersion });

  private async audit(
    tx: Pick<Db, 'insert'>,
    actor: { kind: string; id?: string },
    action: string,
    id: string,
    data: Record<string, unknown>,
  ) {
    await tx.insert(auditLog).values({
      actorKind: actor.kind,
      actorId: actor.id ?? null,
      action,
      entityType: 'subscription',
      entityId: id,
      data,
    });
  }

  private async bySignupToken(subscriptionId: string, token: unknown): Promise<Row> {
    const id = verifySignupToken(this.cfg.signupSecret, token);
    if (!id || id !== subscriptionId) throw fail(ForbiddenException, 'F-ERR-SIGNUP-SESSION');
    const [r] = await this.db.select().from(subscription).where(eq(subscription.id, id));
    if (!r) throw fail(NotFoundException, 'F-ERR-SUB-NOT-FOUND');
    return r;
  }

  private async openOf(personId: string): Promise<Row> {
    const [r] = await this.db
      .select()
      .from(subscription)
      .where(and(eq(subscription.protectedPersonId, personId), ne(subscription.status, 'CANCELED')));
    if (!r) throw fail(NotFoundException, 'F-ERR-SUB-NONE-OPEN');
    return r;
  }

  private async ownerOf(personId: string): Promise<string> {
    const [m] = await this.db
      .select({ subject: familyMember.subject })
      .from(familyMember)
      .where(and(eq(familyMember.protectedPersonId, personId), eq(familyMember.role, 'OWNER')))
      .orderBy(familyMember.createdAt)
      .limit(1);
    if (!m) throw fail(NotFoundException, 'F-ERR-ACCOUNT-NOT-FOUND');
    return m.subject;
  }

  /** Abonelik işlemleri yalnız sahibin (OWNER); MEMBER 403, başkası 404 (profil kuralı). */
  private async owner(actor: Actor, personId: string) {
    await this.profile.authorize(actor, personId);
    if (actor.kind !== 'FAMILY') return;
    const [m] = await this.db
      .select({ role: familyMember.role })
      .from(familyMember)
      .where(and(eq(familyMember.protectedPersonId, personId), eq(familyMember.subject, actor.id ?? '')));
    if (m?.role !== 'OWNER') throw fail(ForbiddenException, 'F-ERR-SUB-OWNER-ONLY');
  }

  private otpHash(id: string, code: string) {
    return createHash('sha256').update(`yanimda-signup:${id}:${code}`).digest('hex');
  }

  private async sendCode(subscriptionId: string, phone: string): Promise<string> {
    if (!this.sms) throw fail(HttpStatus.SERVICE_UNAVAILABLE, 'F-ERR-SMS-DOWN');
    const sent = `signup:otp-sent:${subscriptionId}`;
    await this.limit(sent, OTP_MAX_SENDS, 3600);
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    await this.redis.set(`signup:otp:${subscriptionId}`, this.otpHash(subscriptionId, code), 'EX', OTP_TTL_SEC);
    await this.redis.del(`signup:otp:${subscriptionId}:fail`);
    try {
      await this.sms.sendSms(phone, t('S-SIGNUP-CODE', 'tr', { code }));
    } catch (e) {
      // Gitmeyen SMS hakkı tüketmez: sağlayıcı dönünce kullanıcı hemen yeniden isteyebilsin (S-C-007).
      await this.redis.decr(sent).catch(() => 0);
      this.log.warn(`Doğrulama SMS'i gönderilemedi (abonelik=${subscriptionId}): ${safeError(e)}`);
      throw fail(HttpStatus.SERVICE_UNAVAILABLE, 'F-ERR-SMS-DOWN');
    }
    return code;
  }

  /** Redis sabit pencere (kayıt akışı sınırları). */
  async limit(key: string, max: number, windowSec: number) {
    const n = await this.redis.incr(key);
    if (n === 1) await this.redis.expire(key, windowSec);
    if (n > max) throw fail(HttpStatus.TOO_MANY_REQUESTS, 'F-WEB-ERROR-TOO-MANY');
  }
}
