import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Inject,
  Param,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';

import { OpenApiBody } from '../../common/openapi-body';
import { RateLimit, type RateLimitOptions, WEBHOOK_LIMIT } from '../../common/rate-limit';
import type { Actor } from '../profile/contacts';
import { ProfileGuard } from '../profile/profile.controller';
import { BillingService } from './billing.service';
import { ContactNoticeService } from './contact-notice.service';
import { MemberSignupService } from './member-signup.service';
import { supportInfo } from './support';
import { TerminationService } from './termination.service';

/**
 * Yalnız istek seli için: giden SMS'i servis sayar (saatte 5). Bu sayaç gitmeyen SMS'leri de saydığından daha geniştir;
 * yoksa kısa bir sağlayıcı kesintisi kullanıcıyı bir saat kilitlerdi (S-C-007).
 */
const SMS_LIMIT: RateLimitOptions = { name: 'signup-sms', limit: 20, windowSec: 3600, by: 'param:id' };

interface RawRequest {
  rawBody?: Buffer;
  body?: unknown;
  ip?: string;
  headers: Record<string, string | string[] | undefined>;
  actor?: Actor;
}
interface Redirectable {
  redirect(status: number, url: string): void;
}

/**
 * T-060 (C-01) web abonelik uçları — girişsiz (kayıt akışı, `x-signup-token`) ve sağlayıcı uçları.
 * Webhook imzası ham gövde üzerinden doğrulanır (main.ts `rawBody: true`).
 */
@Controller()
export class BillingController {
  constructor(
    @Inject(BillingService) private readonly billing: BillingService,
    @Inject(MemberSignupService) private readonly members: MemberSignupService,
    @Inject(ContactNoticeService) private readonly notices: ContactNoticeService,
  ) {}

  /** GET /v1/public/support — destek, arayan numara, satıcı ve KVKK başvuru bilgisi (girişsiz). */
  @Get('public/support')
  support() {
    return supportInfo();
  }

  /** POST /v1/public/contacts/opt-out { code } — SMS'teki "Beni çıkar" (girişsiz, imzalı ve tek kullanımlık kod). */
  @Post('public/contacts/opt-out')
  @RateLimit({ name: 'contact-optout', limit: 20, windowSec: 3600, by: 'ip' })
  @HttpCode(200)
  optOut(@Body(new OpenApiBody('contactOptOut')) body: { code: string }) {
    return this.notices.optOut(body.code);
  }

  /** POST /v1/family/members/signup — hesabı olmayan davetli: hesap + üyelik (abonelik ve kişi açılmaz). */
  @Post('family/members/signup')
  @RateLimit({ name: 'member-signup', limit: 10, windowSec: 3600, by: 'ip' })
  memberSignup(@Body(new OpenApiBody('signupMember')) body: unknown) {
    return this.members.signup(body);
  }

  /** GET /v1/plans?country=TR|US — adım 1 paketleri. */
  @Get('plans')
  plans(@Query('country') country?: string) {
    return this.billing.plans(country);
  }

  /** POST /v1/signup — adım 2 hesap: Keycloak consumers hesabı + kişi + TRIAL abonelik. */
  @Post('signup')
  @RateLimit({ name: 'signup', limit: 10, windowSec: 3600, by: 'ip' })
  signup(@Body(new OpenApiBody('signup')) body: unknown, @Req() req: RawRequest) {
    return this.billing.signup(body, req.ip);
  }

  @Post('signup/:id/phone/code')
  @RateLimit(SMS_LIMIT)
  @HttpCode(200)
  resend(@Param('id') id: string, @Headers('x-signup-token') token?: string) {
    return this.billing.resendPhoneCode(id, token);
  }

  @Post('signup/:id/phone/verify')
  @RateLimit({ name: 'signup-verify', limit: 10, windowSec: 3600, by: 'param:id' })
  @HttpCode(200)
  verify(
    @Param('id') id: string,
    @Body(new OpenApiBody('verifySignupPhone')) body: unknown,
    @Headers('x-signup-token') token?: string,
  ) {
    return this.billing.verifyPhone(id, token, body);
  }

  /** POST /v1/signup/{id}/checkout — adım 2 ödeme: sağlayıcının barındırdığı sayfa. */
  @Post('signup/:id/checkout')
  @HttpCode(200)
  checkout(
    @Param('id') id: string,
    @Body(new OpenApiBody('createSignupCheckout')) body: unknown,
    @Headers('x-signup-token') token?: string,
  ) {
    return this.billing.checkoutWithToken(id, token, body);
  }

  @Get('signup/:id/subscription')
  signupStatus(@Param('id') id: string, @Headers('x-signup-token') token?: string) {
    return this.billing.statusWithToken(id, token);
  }

  /** POST /v1/webhooks/payments — iyzico (X-IYZ-SIGNATURE-V3), Stripe (Stripe-Signature), sahte (X-Fake-Signature). */
  @Post('webhooks/payments')
  @RateLimit(WEBHOOK_LIMIT)
  @HttpCode(200)
  webhook(@Req() req: RawRequest) {
    const raw = req.rawBody ?? Buffer.from(typeof req.body === 'string' ? req.body : JSON.stringify(req.body ?? {}));
    return this.billing.webhook({ rawBody: raw, headers: req.headers });
  }

  /** iyzico tarayıcı dönüşü (form POST, token) → web adım 3'e 303. */
  @Post('payments/iyzico/callback')
  @RateLimit({ ...WEBHOOK_LIMIT, signed: false }) // tarayıcı isteği, imza taşımaz: her istek sayılır
  async iyzicoCallback(@Body() body: { token?: unknown } | undefined, @Res() res: Redirectable) {
    res.redirect(303, await this.billing.iyzicoCallback(body?.token));
  }

  /** Sahte ödeme sayfasının düğmesi (yalnız PAYMENT_PROVIDER=fake). */
  @Post('payments/fake/:ref/pay')
  @HttpCode(200)
  fakePay(@Param('ref') ref: string, @Body(new OpenApiBody('fakePay')) body: unknown) {
    return this.billing.fakePay(ref, body);
  }
}

/** Giriş yapmış aile (consumers FAMILY) veya yönetici: durum, tek tık iptal, sonradan ödeme. */
@Controller('protected-persons')
@UseGuards(ProfileGuard)
export class SubscriptionController {
  constructor(
    @Inject(BillingService) private readonly billing: BillingService,
    @Inject(TerminationService) private readonly termination: TerminationService,
  ) {}

  @Get(':id/subscription')
  get(@Param('id') id: string, @Req() req: RawRequest) {
    return this.billing.status(req.actor!, id);
  }

  @Post(':id/subscription/cancel')
  @HttpCode(200)
  cancel(@Param('id') id: string, @Req() req: RawRequest) {
    return this.billing.cancel(req.actor!, id);
  }

  /** POST …/cancel/undo — dönem sonu iptalini geri al. */
  @Post(':id/subscription/cancel/undo')
  @HttpCode(200)
  undoCancel(@Param('id') id: string, @Req() req: RawRequest) {
    return this.billing.undoCancel(req.actor!, id);
  }

  /** POST …/restart — iptal edilmiş aboneliği aynı kişiyle yeniden başlat (deneme yok). */
  @Post(':id/subscription/restart')
  @HttpCode(200)
  restart(@Param('id') id: string, @Req() req: RawRequest) {
    return this.billing.restart(req.actor!, id);
  }

  /** POST …/phone/code — hesap sahibi telefonunu giriş yaptıktan sonra doğrular. */
  @Post(':id/subscription/phone/code')
  @RateLimit(SMS_LIMIT)
  @HttpCode(202)
  phoneCode(@Param('id') id: string, @Req() req: RawRequest) {
    return this.billing.sendPhoneCodeForPerson(req.actor!, id);
  }

  @Post(':id/subscription/phone/verify')
  @RateLimit({ name: 'signup-verify', limit: 10, windowSec: 3600, by: 'param:id' })
  @HttpCode(200)
  phoneVerify(
    @Param('id') id: string,
    @Body(new OpenApiBody('verifySubscriptionPhone')) body: unknown,
    @Req() req: RawRequest,
  ) {
    return this.billing.verifyPhoneForPerson(req.actor!, id, body);
  }

  /** POST /v1/protected-persons/{id}/terminate { reason } — hizmeti sonlandır (vefat, bakım evi, diğer). */
  @Post(':id/terminate')
  @HttpCode(204)
  async terminate(
    @Param('id') id: string,
    @Body(new OpenApiBody('terminatePerson')) body: unknown,
    @Req() req: RawRequest,
  ) {
    await this.termination.terminate(req.actor!, id, body);
  }

  @Post(':id/subscription/checkout')
  @HttpCode(200)
  checkout(
    @Param('id') id: string,
    @Body(new OpenApiBody('createSubscriptionCheckout')) body: unknown,
    @Req() req: RawRequest,
  ) {
    return this.billing.checkoutForPerson(req.actor!, id, body);
  }
}
