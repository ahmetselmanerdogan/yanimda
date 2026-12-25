import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Headers,
  HttpCode,
  Inject,
  Param,
  Post,
  Put,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';

import { fail } from '../../common/catalog-error';
import { OpenApiBody } from '../../common/openapi-body';
import { RateLimit, WEBHOOK_LIMIT } from '../../common/rate-limit';
import { OidcGuard, Roles, userOf, type UserRequest } from '../identity/oidc.guard';
import { NotifyService } from './notify.service';

/** T-053 aile/kişi uygulaması: push token'ı ve bildirim teslim onayı (consumers realm). */
@Controller()
@UseGuards(OidcGuard)
@Roles('FAMILY', 'ELDER')
export class NotifyController {
  constructor(@Inject(NotifyService) private readonly notify: NotifyService) {}

  /** PUT /v1/me/push-target — {platform: 'FCM', token}. */
  @Put('me/push-target')
  @HttpCode(204)
  async setTarget(@Body(new OpenApiBody('setPushTarget')) body: unknown, @Req() req: UserRequest) {
    await this.notify.setPushTarget(userOf(req).sub, body);
  }

  /** DELETE /v1/me/push-target?token=… — çıkışta. */
  @Delete('me/push-target')
  @HttpCode(204)
  async deleteTarget(@Query('token') token: string, @Req() req: UserRequest) {
    if (token) await this.notify.deletePushTarget(userOf(req).sub, token);
  }

  /** POST /v1/notifications/{id}/ack — uygulama bildirimi gösterdi (SMS yedeği iptal). */
  @Post('notifications/:id/ack')
  @HttpCode(204)
  async ack(@Param('id') id: string, @Req() req: UserRequest) {
    await this.notify.ack(userOf(req).sub, id);
  }
}

type WebhookReq = { originalUrl: string };
type WebhookRes = { setHeader(name: string, value: string): void };

/**
 * CPaaS geri çağrıları (Twilio imzası; bozuksa 403), `?n=<bildirim>`:
 *  - `sms`: SMS teslim raporu (T-053)
 *  - `voice`: sesli bildirim aramasının durumu ve telesekreter algılama sonucu (T-106)
 *  - `voice-repeat`: basılan tuş, 1 duydum / 2 tekrar (`&r=<kaçıncı istem>`); teslim onayı budur
 */
@Controller('webhooks/notify')
export class NotifyWebhookController {
  constructor(@Inject(NotifyService) private readonly notify: NotifyService) {}

  @Post('sms')
  @RateLimit(WEBHOOK_LIMIT)
  @HttpCode(200)
  async sms(
    @Query('n') id: string,
    @Body() body: Record<string, unknown>,
    @Headers('x-twilio-signature') signature: string | undefined,
    @Req() req: WebhookReq,
    @Res({ passthrough: true }) res: WebhookRes,
  ) {
    await this.notify.smsStatus(id ?? '', this.verified(req, body, signature, res));
    return '<Response/>';
  }

  @Post('voice')
  @RateLimit(WEBHOOK_LIMIT)
  @HttpCode(200)
  async voice(
    @Query('n') id: string,
    @Body() body: Record<string, unknown>,
    @Headers('x-twilio-signature') signature: string | undefined,
    @Req() req: WebhookReq,
    @Res({ passthrough: true }) res: WebhookRes,
  ) {
    await this.notify.voiceStatus(id ?? '', this.verified(req, body, signature, res));
    return '<Response/>';
  }

  @Post('voice-repeat')
  @RateLimit(WEBHOOK_LIMIT)
  @HttpCode(200)
  async voiceRepeat(
    @Query('n') id: string,
    @Query('r') round: string,
    @Body() body: Record<string, unknown>,
    @Headers('x-twilio-signature') signature: string | undefined,
    @Req() req: WebhookReq,
    @Res({ passthrough: true }) res: WebhookRes,
  ) {
    return this.notify.voiceKey(id ?? '', Number(round), this.verified(req, body, signature, res));
  }

  /** İmza denetimi; geçerse form alanları ve TwiML içerik türü. */
  private verified(
    req: WebhookReq,
    body: Record<string, unknown>,
    signature: string | undefined,
    res: WebhookRes,
  ): Record<string, string> {
    const params = Object.fromEntries(
      Object.entries(body ?? {}).filter((e): e is [string, string] => typeof e[1] === 'string'),
    );
    const base = (process.env.CPAAS_WEBHOOK_BASE ?? '').replace(/\/+$/, '');
    if (!this.notify.verifyWebhook(`${base}${req.originalUrl}`, params, signature))
      throw fail(ForbiddenException, 'A-ERR-SIGNATURE');
    res.setHeader('content-type', 'text/xml; charset=utf-8');
    return params;
  }
}
