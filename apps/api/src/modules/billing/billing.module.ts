import {
  Inject,
  Logger,
  Module,
  type OnModuleDestroy,
  type OnModuleInit,
  ServiceUnavailableException,
} from '@nestjs/common';

import { fail } from '../../common/catalog-error';
import { safeError } from '../../common/safe-error';
import { EnrollmentModule } from '../device/enrollment.module';
import { EventModule } from '../event/event.module';
import { MetricsModule } from '../metrics/metrics.module';
import { MetricsService } from '../metrics/metrics.service';
import { ProfileModule } from '../profile/profile.module';
import { ProfileService } from '../profile/profile.service';
import type { CpaasProvider } from '../telephony/cpaas';
import { TelephonyModule } from '../telephony/telephony.module';
import { CPAAS } from '../telephony/telephony.service';
import { BillingController, SubscriptionController } from './billing.controller';
import {
  BILLING_CONFIG,
  BILLING_PROFILE,
  BILLING_SMS,
  type BillingConfig,
  BillingService,
  CONSUMER_ACCOUNTS,
  PAYMENT_PROVIDERS,
} from './billing.service';
import { registerBillingMetrics } from './billing-metrics';
import {
  type ConsumerAccounts,
  FakeConsumerAccounts,
  keycloakAdminConfigFromEnv,
  KeycloakConsumerAccounts,
} from './consumer-accounts';
import { ContactNoticeService } from './contact-notice.service';
import { kvkkNoticeVersionOf } from './legal-texts';
import { MemberSignupService } from './member-signup.service';
import { providersFromEnv } from './providers/registry';
import { devSecretAllowed, signupSecret } from './signup-token';
import { TerminationService } from './termination.service';

/**
 * Tarama aralığı (ms). Bozuk değer her ortamda, kapalı tarama (0) geliştirme / test dışında açılışı durdurur: tarama
 * çalışmazsa deneme sonu bildirimi gitmez, iptal ve askı işlenmez, hiçbir hata da görünmez (S-C-121).
 */
function sweepMsOf(env: NodeJS.ProcessEnv): number {
  const raw = env.BILLING_SWEEP_MS?.trim() || '60000';
  const ms = Number(raw);
  const dev = devSecretAllowed(env);
  if (!Number.isInteger(ms) || ms < (dev ? 0 : 1000) || ms > 3_600_000)
    throw new Error(`BILLING_SWEEP_MS 1000–3600000 arası tam sayı olmalı (0 yalnız NODE_ENV=development / test)`);
  return ms;
}

export function billingConfigFromEnv(env: NodeJS.ProcessEnv = process.env): BillingConfig {
  return {
    signupSecret: signupSecret(env),
    webBase: (env.FAMILY_WEB_URL || 'http://localhost:5175').replace(/\/+$/, ''),
    apiBase: (env.PUBLIC_API_URL || env.CPAAS_WEBHOOK_BASE || 'http://localhost:3000').replace(/\/+$/, ''),
    kvkkNoticeVersion: kvkkNoticeVersionOf(env),
    exposeDevCode: env.NODE_ENV !== 'production' && env.SIGNUP_DEV_CODE !== 'off',
    env,
    sweepMs: sweepMsOf(env),
  };
}

function accountsFromEnv(env: NodeJS.ProcessEnv = process.env): ConsumerAccounts {
  const cfg = keycloakAdminConfigFromEnv(env);
  if (cfg) return new KeycloakConsumerAccounts(cfg);
  const log = new Logger('Billing');
  if (env.NODE_ENV === 'production') {
    log.error('KEYCLOAK_SIGNUP_CLIENT_SECRET yok: web kaydı kapalı');
    const off = () => Promise.reject(fail(ServiceUnavailableException, 'F-ERR-SIGNUP-OFF'));
    return { create: off, sendSetupEmail: off, markPhoneVerified: off, contactOf: off, remove: off };
  }
  log.warn('KEYCLOAK_SIGNUP_CLIENT_SECRET yok: kayıt hesapları bellekte (sahte Keycloak)');
  return new FakeConsumerAccounts();
}

/** T-060 (C-01) web abonelik ve ödeme. Profil (kişi + sahiplik) ProfileModule'den, SMS TelephonyModule'den. */
@Module({
  imports: [ProfileModule, TelephonyModule, EnrollmentModule, EventModule, MetricsModule],
  controllers: [BillingController, SubscriptionController],
  providers: [
    BillingService,
    MemberSignupService,
    TerminationService,
    ContactNoticeService,
    { provide: BILLING_CONFIG, useFactory: () => billingConfigFromEnv() },
    { provide: PAYMENT_PROVIDERS, useFactory: () => providersFromEnv() },
    { provide: CONSUMER_ACCOUNTS, useFactory: () => accountsFromEnv() },
    { provide: BILLING_PROFILE, useExisting: ProfileService },
    { provide: BILLING_SMS, inject: [CPAAS], useFactory: (c: CpaasProvider | null) => c },
  ],
  exports: [BillingService],
})
export class BillingModule implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('Billing');
  private timer?: NodeJS.Timeout;

  constructor(
    @Inject(BILLING_CONFIG) private readonly cfg: BillingConfig,
    @Inject(TerminationService) private readonly termination: TerminationService,
    @Inject(ContactNoticeService) private readonly notices: ContactNoticeService,
    @Inject(MetricsService) private readonly metrics: MetricsService,
  ) {}

  /** Bekleyen hesap kapatmaları / silmeleri ve "sizi ekledi" SMS'leri abonelik taramasıyla aynı aralıkta. */
  onModuleInit() {
    registerBillingMetrics(this.metrics.registry);
    if (!(this.cfg.sweepMs > 0)) return;
    this.timer = setInterval(() => {
      for (const s of [this.termination, this.notices])
        void s.sweep().catch((e) => this.log.warn(`Tarama: ${safeError(e)}`));
    }, this.cfg.sweepMs);
    this.timer.unref();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }
}
