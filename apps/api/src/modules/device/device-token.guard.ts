import { type CanActivate, type ExecutionContext, Inject, Injectable, UnauthorizedException } from '@nestjs/common';

import { fail } from '../../common/catalog-error';
import { alarmBatch } from '../../common/rate-limit';
import { DEVICE_TOKEN_ALARM_GRACE_SEC } from './device-token';
import { type DevicePrincipal, EnrollmentService } from './enrollment.service';
import { simulatorEnabled } from './simulator-mode';

export interface DeviceRequest {
  headers: Record<string, string | string[] | undefined>;
  body?: unknown;
  device?: DevicePrincipal;
}

const authHeader = (req: DeviceRequest) => {
  const h = req.headers.authorization;
  return Array.isArray(h) ? h[0] : h;
};

/** Yanıt başlığı: cihaz `POST /devices/{id}/token` ile token'ını yenilemeli. */
export const TOKEN_REFRESH_HEADER = ['X-Device-Token', 'refresh-required'] as const;

/**
 * T-103: süresi dolmuş ama yenilenebilir token kaldırılmış cihazdan ayrılır — 401 `P-ERR-TOKEN-EXPIRED` ve yenileme
 * başlığı ("yenile"); kaldırılmış / geçersiz token `P-ERR-TOKEN-INVALID` ("yeniden eşleştir"). Aynı kodu alan istemci
 * token'ı silip sonraki SOS'u da kaybederdi.
 */
function rejectExpired(ctx: ExecutionContext): never {
  ctx
    .switchToHttp()
    .getResponse<{ setHeader(k: string, v: string): void }>()
    .setHeader(...TOKEN_REFRESH_HEADER);
  throw fail(UnauthorizedException, 'P-ERR-TOKEN-EXPIRED');
}

/** T-041 DeviceTokenGuard: geçerli cihaz token'ı zorunlu; `req.device` doldurulur. */
@Injectable()
export class DeviceTokenGuard implements CanActivate {
  constructor(@Inject(EnrollmentService) private readonly enrollment: EnrollmentService) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<DeviceRequest>();
    const h = authHeader(req);
    if (!h) throw fail(UnauthorizedException, 'P-ERR-TOKEN-REQUIRED');
    const p = await this.enrollment.authenticate(h, new Date(), DEVICE_TOKEN_ALARM_GRACE_SEC);
    if (p.tokenExpired) rejectExpired(ctx);
    req.device = p;
    return true;
  }
}

/**
 * T-103 (S-C-089) POST /devices/{id}/token: süresi dolmuş ama ek süresi içindeki token da yenilenebilir (cihaz etkin,
 * imza geçerli) — yoksa "token'ını yenile" denilen cihazın tek yolu yeniden eşleştirme olurdu.
 */
@Injectable()
export class DeviceTokenRefreshGuard implements CanActivate {
  constructor(@Inject(EnrollmentService) private readonly enrollment: EnrollmentService) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<DeviceRequest>();
    const h = authHeader(req);
    if (!h) throw fail(UnauthorizedException, 'P-ERR-TOKEN-REQUIRED');
    req.device = await this.enrollment.authenticate(h, new Date(), DEVICE_TOKEN_ALARM_GRACE_SEC);
    return true;
  }
}

/**
 * POST /v1/signals: token varsa doğrulanır (geçersiz → 401, simülatör açık olsa da). Token yoksa yalnız
 * simülatör açıkken (geliştirme, test) ve kayıtla gelmemiş cihazlar için kabul edilir; üretimde 401.
 * T-103 (S-C-089): partide alarm sinyali varsa süresi dolmuş token ek süre içinde kabul edilir
 * (`req.device.tokenExpired`); rutin sinyaller o partide de reddedilir (CompanionService.authorizeBatch). Alarmsız parti
 * 401 `P-ERR-TOKEN-EXPIRED` alır: cihaz yenileyip aynen yeniden gönderir.
 */
@Injectable()
export class SignalAuthGuard implements CanActivate {
  constructor(@Inject(EnrollmentService) private readonly enrollment: EnrollmentService) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<DeviceRequest>();
    const h = authHeader(req);
    if (!h) {
      if (!simulatorEnabled()) throw fail(UnauthorizedException, 'P-ERR-TOKEN-REQUIRED');
      await this.enrollment.assertTokenless(req.body); // kayıtlı/kaldırılmış cihaz token'sız gönderemez
      return true;
    }
    const p = await this.enrollment.authenticate(h, new Date(), DEVICE_TOKEN_ALARM_GRACE_SEC);
    if (p.tokenExpired && !alarmBatch(req.body)) rejectExpired(ctx);
    req.device = p;
    return true;
  }
}
