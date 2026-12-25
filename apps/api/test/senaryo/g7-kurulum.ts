import { randomBytes, randomUUID } from 'node:crypto';

import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';

import { bus } from '../../src/common/bus';
import { FieldCipher } from '../../src/common/field-cipher';
import { configureHttpSecurity } from '../../src/common/http-security';
import { configureServerTimeouts } from '../../src/common/http-server';
import { OutboxBus } from '../../src/common/outbox';
import { ProblemFilter } from '../../src/common/problem.filter';
import { InMemoryTimers } from '../../src/common/timers/memory-timers';
import { DB } from '../../src/db/client';
import { BillingController, SubscriptionController } from '../../src/modules/billing/billing.controller';
import { type BillingConfig, BillingService } from '../../src/modules/billing/billing.service';
import { FakeConsumerAccounts } from '../../src/modules/billing/consumer-accounts';
import { ContactNoticeService } from '../../src/modules/billing/contact-notice.service';
import { legalTexts } from '../../src/modules/billing/legal-texts';
import { MemberSignupService } from '../../src/modules/billing/member-signup.service';
import { FakePaymentProvider } from '../../src/modules/billing/providers/fake';
import { registryOf } from '../../src/modules/billing/providers/registry';
import { TerminationService } from '../../src/modules/billing/termination.service';
import { ChainController } from '../../src/modules/chain/chain.controller';
import { ChainService } from '../../src/modules/chain/chain.service';
import { DispatchService } from '../../src/modules/chain/dispatch.service';
import { loadProcedures } from '../../src/modules/chain/procedures';
import { CompanionService } from '../../src/modules/device/companion.service';
import {
  CoverageAccess,
  CoverageController,
  DeviceManageController,
} from '../../src/modules/device/coverage.controller';
import { defaultRegistry, DeviceService } from '../../src/modules/device/device.service';
import { EnrollmentController } from '../../src/modules/device/enrollment.controller';
import { EnrollmentService } from '../../src/modules/device/enrollment.service';
import { RecordingPush } from '../../src/modules/device/push.port';
import type { EventService } from '../../src/modules/event/event.service';
import { ProtectionService } from '../../src/modules/event/protection.service';
import { loadRulePack, staticRules } from '../../src/modules/event/rules.loader';
import { FamilyService } from '../../src/modules/family/family.service';
import { oidcConfigFromEnv, OidcVerifier } from '../../src/modules/identity/oidc-verifier';
import { NotifyWebhookController } from '../../src/modules/notify/notify.controller';
import { NotifyService } from '../../src/modules/notify/notify.service';
import { PartnerWebhookController } from '../../src/modules/partner/partner.controller';
import { RecordingPartnerGateway } from '../../src/modules/partner/partner.types';
import { PartnerWebhookService } from '../../src/modules/partner/partner-webhook.service';
import { VendorLinkService } from '../../src/modules/partner/vendor-link.service';
import { DataExportController } from '../../src/modules/privacy/data-export.controller';
import { DataExportService } from '../../src/modules/privacy/data-export.service';
import type { Actor } from '../../src/modules/profile/contacts';
import { FamilyMembersController, ProfileController } from '../../src/modules/profile/profile.controller';
import { ProfileService } from '../../src/modules/profile/profile.service';
import { IdempotencyStore, REDIS } from '../../src/modules/signal/idempotency.store';
import { SignalController } from '../../src/modules/signal/signal.controller';
import { SignalService } from '../../src/modules/signal/signal.service';
import { FakeProvider } from '../../src/modules/telephony/fake-cpaas';
import { CpaasWebhookController } from '../../src/modules/telephony/telephony.controller';
import { TelephonyService } from '../../src/modules/telephony/telephony.service';
import { type FakeOidc, startFakeOidc } from '../support/fake-oidc';
import { createHarness, type Harness, sig } from '../support/harness';

/** g7 (cihaz, yetki, HTTP güvenliği, kesinti, zaman) senaryolarının ortak kurulumu: PGlite + gerçek servisler. */
export const SN = 1000;
export const DK = 60 * SN;
export const SAAT = 60 * DK;
export const GUN = 24 * SAAT;
export const CIHAZ_SIRRI = 'g7-test-0123456789abcdef0123456789abcdef';
export const ORTAK_SIRRI = ['g7', 'sahte', 'ortak'].join('-');
export const KVKK = 'taslak-1';
const METIN = legalTexts({}, KVKK);
export const ODEME = {
  consents: { precontractHash: METIN.precontract.hash, contractHash: METIN.contract.hash },
  billing: { city: 'Ankara', address: 'Çankaya' },
};
export const kayitGovdesi = () => ({
  plan: 'STANDARD',
  country: 'TR',
  account: { firstName: 'Ayşe', lastName: 'Yılmaz', email: `g7-${randomUUID()}@example.com`, phone: '+905551112233' },
  protectedPerson: { displayName: 'Fatma Hanım' },
  consents: { kvkkNoticeVersion: KVKK, explicitConsent: true },
});

/** Redis kapalı: her komut gerçek istemcideki gibi hemen hata verir (kuyruksuz bağlantı). */
export const kapaliRedis = (hata: () => Error = () => new Error("Stream isn't writeable")) => {
  const red = () => Promise.reject(hata());
  const zincir: Record<string, () => unknown> = {};
  for (const k of ['set', 'incr', 'ttl', 'expire', 'get']) zincir[k] = () => zincir;
  zincir.exec = red;
  return {
    status: 'reconnecting',
    get: red,
    set: red,
    del: red,
    incr: red,
    expire: red,
    ttl: red,
    multi: () => zincir,
  };
};

export type Dunya = ReturnType<typeof dunya>;
export function dunya(h: Harness, o: { redis?: unknown; saat?: () => Date } = {}) {
  const redis = (o.redis ?? h.redis) as never;
  const kurallar = staticRules(loadRulePack());
  const timers = new InMemoryTimers();
  const protection = new ProtectionService(h.db, h.outbox, kurallar);
  const enrollment = new EnrollmentService(h.db, redis, protection, kurallar, CIHAZ_SIRRI, h.outbox);
  const events: EventService = h.events(timers);
  const devices = new DeviceService(h.db, defaultRegistry(new RecordingPush(), new RecordingPartnerGateway()));
  const signals = new SignalService(h.db, new IdempotencyStore(redis), h.outbox, devices);
  const cipher = new FieldCipher(`k1:${randomBytes(32).toString('base64')}`);
  const profile = new ProfileService(h.db, cipher, enrollment, null, events);
  const cpaas = new FakeProvider({ stepMs: 1, talkMs: 1, transport: async () => undefined });
  const telephony = new TelephonyService(h.db, h.outbox, cpaas, null, {
    CPAAS_WEBHOOK_BASE: 'http://api',
    CALL_SWEEP_MS: '0',
  });
  const chain = new ChainService(h.db, events, loadProcedures('TR'), telephony, profile);
  const accounts = new FakeConsumerAccounts();
  const odeme = new FakePaymentProvider('http://web');
  const cfg: BillingConfig = {
    signupSecret: 'g7-kayit-0123456789abcdef0123456789abcdef',
    webBase: 'http://web',
    apiBase: 'http://api',
    kvkkNoticeVersion: KVKK,
    exposeDevCode: true,
    env: { SIGNUP_COUNTRIES: 'TR,US' },
    sweepMs: 0,
  };
  const billing = new BillingService(
    h.db,
    h.outbox,
    redis,
    profile,
    accounts,
    registryOf({ TR: odeme, US: odeme }),
    cfg,
    {
      name: 'fake',
      sendSms: async () => ({ providerId: 'sms-1' }),
    },
  );
  billing.subscribe(bus);
  const access = new CoverageAccess(h.db, protection);
  return {
    h,
    redis,
    timers,
    protection,
    enrollment,
    events,
    devices,
    signals,
    profile,
    cpaas,
    telephony,
    chain,
    dispatch: new DispatchService(h.db, h.outbox, timers),
    accounts,
    odeme,
    billing,
    access,
    companion: new CompanionService(h.db, redis, h.outbox, enrollment, undefined, protection),
    family: new FamilyService(h.db, profile, h.outbox),
    export: new DataExportService(h.db, profile),
    notify: new NotifyService(h.db, new RecordingPush(), null, cpaas, { NOTIFY_SWEEP_MS: '0' }),
    partner: new PartnerWebhookService(
      h.db,
      signals,
      devices,
      (p) => (p === 'FAKE_PENDANT' ? ORTAK_SIRRI : null),
      o.saat ?? (() => new Date()),
    ),
    links: new VendorLinkService(h.db, h.outbox, devices, cipher),
  };
}

/** Denetleyiciler bir kez kurulur; servisler her testte yenilenir, vekil o anki servise gider. */
const vekil = <T extends object>(al: () => T | undefined): T =>
  new Proxy({} as T, {
    get: (_t, p) => {
      if (p === 'then' || typeof p === 'symbol' || /^(onModule|onApplication|before)/.test(p)) return undefined;
      const s = al() as Record<string, unknown> | undefined;
      const v = s?.[p];
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(s) : v;
    },
  });

export interface Yanit {
  status: number;
  code?: string;
  // Gövde uçtan uca değişir; testler alanı kendisi doğrular.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  body: any;
  headers: Headers;
}
export interface IstekSecenek {
  token?: string;
  govde?: unknown;
  /** Verilirse gövde olduğu gibi gider. */
  ham?: BodyInit;
  basliklar?: Record<string, string>;
  /** İstemci IP'si (TRUST_PROXY=1). */
  ip?: string;
}
export interface Uygulama {
  h: Harness;
  idp: FakeOidc;
  base: string;
  d: Dunya;
  yenile: (o?: Parameters<typeof dunya>[1]) => Promise<Dunya>;
  istek: (method: string, yol: string, o?: IstekSecenek) => Promise<Yanit>;
  aile: (sub: string) => string;
  ekip: (sub: string, ...roles: string[]) => string;
  kapat: () => Promise<void>;
}

export async function uygulama(env: NodeJS.ProcessEnv = { TRUST_PROXY: '1' }): Promise<Uygulama> {
  const h = await createHarness();
  const idp = await startFakeOidc();
  let d: Dunya | undefined;
  @Module({
    controllers: [
      SignalController,
      EnrollmentController,
      CoverageController,
      DeviceManageController,
      ProfileController,
      FamilyMembersController,
      BillingController,
      SubscriptionController,
      DataExportController,
      PartnerWebhookController,
      CpaasWebhookController,
      NotifyWebhookController,
      ChainController,
    ],
    providers: [
      { provide: OidcVerifier, useValue: new OidcVerifier(oidcConfigFromEnv({ ...idp.env, NODE_ENV: 'test' })) },
      { provide: DB, useValue: h.db },
      { provide: OutboxBus, useValue: vekil(() => h.outbox) },
      { provide: REDIS, useValue: vekil(() => d?.redis as object) },
      { provide: SignalService, useValue: vekil(() => d?.signals) },
      { provide: CompanionService, useValue: vekil(() => d?.companion) },
      { provide: EnrollmentService, useValue: vekil(() => d?.enrollment) },
      { provide: ProtectionService, useValue: vekil(() => d?.protection) },
      { provide: CoverageAccess, useValue: vekil(() => d?.access) },
      { provide: DeviceService, useValue: vekil(() => d?.devices) },
      { provide: ProfileService, useValue: vekil(() => d?.profile) },
      { provide: BillingService, useValue: vekil(() => d?.billing) },
      { provide: MemberSignupService, useValue: {} },
      { provide: ContactNoticeService, useValue: {} },
      { provide: TerminationService, useValue: {} },
      { provide: DataExportService, useValue: vekil(() => d?.export) },
      { provide: PartnerWebhookService, useValue: vekil(() => d?.partner) },
      { provide: TelephonyService, useValue: vekil(() => d?.telephony) },
      { provide: NotifyService, useValue: vekil(() => d?.notify) },
      { provide: ChainService, useValue: vekil(() => d?.chain) },
      { provide: DispatchService, useValue: vekil(() => d?.dispatch) },
    ],
  })
  class G7Modul {}
  const app = await NestFactory.create(G7Modul, { logger: false, rawBody: true, abortOnError: false });
  configureHttpSecurity(app, env);
  app.setGlobalPrefix('v1');
  app.useGlobalFilters(new ProblemFilter());
  // main.ts'teki gibi: Node'un 5 sn'lik varsayılanında boştaki bağlantı tam istek giderken kapanıp ECONNRESET verirdi.
  configureServerTimeouts(app.getHttpServer(), {});
  await app.listen(0, '127.0.0.1');
  const base = `${await app.getUrl()}/v1`.replace('[::1]', '127.0.0.1');
  return {
    h,
    idp,
    base,
    get d() {
      return d!;
    },
    yenile: async (o) => {
      await h.reset();
      await h.pg.exec(
        'TRUNCATE device.partner_delivery, device.vendor_link CASCADE; DELETE FROM profile.payment_webhook',
      );
      d = dunya(h, o);
      return d;
    },
    istek: async (method, yol, o = {}) => {
      const r = await fetch(`${base}${yol}`, {
        method,
        headers: {
          ...(o.token ? { authorization: `Bearer ${o.token}` } : {}),
          ...(o.govde !== undefined ? { 'content-type': 'application/json' } : {}),
          ...(o.ip ? { 'x-forwarded-for': o.ip } : {}),
          ...o.basliklar,
        },
        ...(o.ham !== undefined ? { body: o.ham } : o.govde !== undefined ? { body: JSON.stringify(o.govde) } : {}),
      });
      const metin = await r.text();
      const body = /^[[{]/.test(metin) ? JSON.parse(metin) : metin || null;
      return { status: r.status, code: r.ok ? undefined : body?.code, body, headers: r.headers };
    },
    aile: (sub) => idp.token({ sub, realm: 'consumers', roles: ['FAMILY'] }),
    ekip: (sub, ...roles) => idp.token({ sub, roles: roles.length ? roles : ['OPERATOR'] }),
    kapat: async () => {
      await app.close();
      await idp.close();
      await h.close();
    },
  };
}

/** "409:F-DEVICE-LIMIT" / "204". */
export const ozet = (r: Yanit) => `${r.status}${r.code ? `:${r.code}` : ''}`;
export const sonuc = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'ok';
  } catch (e) {
    const code = (e as { getResponse?: () => { code?: string } }).getResponse?.().code;
    return `${(e as { status?: number }).status ?? (e as Error).message}${code ? `:${code}` : ''}`;
  }
};
export const SAHIP: Actor = { kind: 'FAMILY', id: 'fam-sahip' };
export const UYE: Actor = { kind: 'FAMILY', id: 'fam-uye' };
/** Sahip + üye ile kişi. */
export async function kisi(d: Dunya, sahip: Actor = SAHIP, uye: Actor | null = UYE): Promise<string> {
  const { id } = await d.profile.create(sahip, { displayName: 'Fatma K.' });
  if (uye)
    await d.h.pg.query(
      `INSERT INTO profile.family_member (id, protected_person_id, subject, role) VALUES (gen_random_uuid(), $1, $2, 'MEMBER')`,
      [id, uye.id],
    );
  return id;
}
export async function cihaz(d: Dunya, kisiId: string, kind = 'WEAROS_WATCH', now = new Date(Date.now() - 5 * SN)) {
  const id = randomUUID();
  const { code } = await d.enrollment.createInvite(kisiId, now);
  const r = await d.enrollment.enroll({ inviteCode: code, deviceId: id, kind }, `ip-${id}`, now);
  return { id, token: r.body.token };
}
export const sinyal = (kind: string, deviceId: string, kisiId: string, extra: Record<string, unknown> = {}) =>
  sig(kind, { deviceId, protectedPersonId: kisiId, ...extra });
export const olaylar = (h: Harness, kisiId: string) =>
  h.rows<{ id: string; type: string; state: string; priority: number }>(
    'SELECT id, type, state, priority FROM event.event WHERE protected_person_id = $1 ORDER BY created_at',
    [kisiId],
  );
/** Kişiye giden aile bildirimleri (outbox). */
export const bildirimler = (h: Harness, code: string) =>
  h.rows<{ key: string }>(
    `SELECT envelope->'payload'->>'dedupeKey' AS key FROM event.outbox
     WHERE topic = 'notify.requested' AND envelope->'payload'->>'code' = $1 ORDER BY id`,
    [code],
  );
export const denetim = async (h: Harness, id: string, action: string) =>
  (await h.rows('SELECT 1 FROM audit.log WHERE entity_id = $1 AND action = $2', [id, action])).length;
