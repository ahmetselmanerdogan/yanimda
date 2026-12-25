import {
  type CanActivate,
  type ExecutionContext,
  ForbiddenException,
  Inject,
  Injectable,
  SetMetadata,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';

import { fail } from '../../common/catalog-error';
import { adminTokenEnabled, AdminTokenGuard } from '../rules/admin-token.guard';
import { OidcVerifier, type Role, TokenError, type UserPrincipal } from './oidc-verifier';

export const ROLES_KEY = 'yanimda:roles';
/** Uca erişebilecek roller (herhangi biri yeter). Boşsa geçerli token yeterlidir. */
export const Roles = (...roles: Role[]) => SetMetadata(ROLES_KEY, roles);

export interface UserRequest {
  headers: Record<string, string | string[] | undefined>;
  user?: UserPrincipal;
  method?: string;
  originalUrl?: string;
}

/**
 * T-104 (sistem-12): kimlik sunucusu kapalıyken süresi dolan operatör token'ının geçici kabul edildiği uçlar — açık olayı
 * yürütmek için gerekenler; yazılım telefonu (Voice token'ı, bekletme, konferans, kapatma) dahil. `/v1/ops/status` yalnız sayı döndürür; konsol "oturum korunuyor" bandını oradan öğrenir.
 */
const GRACE_PATHS = /^\/v1\/(events\/|queue(\?|$)|telephony\/(token(\?|$)|calls\/)|ops\/status(\?|$))/;

export const bearer = (req: UserRequest): string | undefined => {
  const h = req.headers.authorization;
  const v = Array.isArray(h) ? h[0] : h;
  const m = v && /^Bearer\s+(\S+)$/i.exec(v);
  return m ? m[1] : undefined;
};

/** Operatör kimliği token'dan (T-020): `X-Operator-Id` kaldırıldı. */
export const userOf = (req: UserRequest): UserPrincipal => req.user!; // OidcGuard doldurur

/**
 * T-020 OidcGuard: `Authorization: Bearer <Keycloak erişim token'ı>` zorunlu; `req.user` doldurulur.
 * Token yok/geçersiz → 401, rol yetmiyor → 403. Ayrıntı istemciye verilmez, log'a kimlik yazılmaz.
 */
@Injectable()
export class OidcGuard implements CanActivate {
  constructor(
    @Inject(OidcVerifier) private readonly verifier: OidcVerifier,
    @Inject(Reflector) private readonly reflector: Reflector,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<UserRequest>();
    req.user = await authenticate(this.verifier, req, GRACE_PATHS.test(req.originalUrl ?? ''));
    const roles = this.reflector.getAllAndOverride<Role[] | undefined>(ROLES_KEY, [ctx.getHandler(), ctx.getClass()]);
    if (roles?.length && !roles.some((r) => req.user!.roles.includes(r)))
      throw fail(ForbiddenException, 'A-ERR-FORBIDDEN');
    if (req.user.graceExp !== undefined)
      await this.verifier.auditGrace(req.user, {
        method: req.method ?? '?',
        what: `${ctx.getClass().name}.${ctx.getHandler().name}`,
      });
    return true;
  }
}

export async function authenticate(verifier: OidcVerifier, req: UserRequest, grace = false): Promise<UserPrincipal> {
  const token = bearer(req);
  if (!token || !verifier.enabled) throw fail(UnauthorizedException, 'A-ERR-LOGIN-REQUIRED');
  try {
    return await verifier.verify(token, new Date(), { grace });
  } catch (e) {
    if (e instanceof TokenError) throw fail(UnauthorizedException, 'A-ERR-LOGIN-REQUIRED');
    throw e;
  }
}

/**
 * Yönetici uçları: OIDC ADMIN rolü veya (yalnız geliştirme/test betikleri, CI için) `x-admin-token` = ADMIN_TOKEN.
 * Bearer gelirse yalnız OIDC denenir; geçersizse paylaşılan token'a düşülmez. Üretimde paylaşılan yol yok (T-081 G-4):
 * Bearer'sız istek 401.
 */
@Injectable()
export class AdminGuard implements CanActivate {
  private readonly shared = new AdminTokenGuard();
  constructor(@Inject(OidcVerifier) private readonly verifier: OidcVerifier) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<UserRequest>();
    if (!req.headers.authorization) {
      if (!adminTokenEnabled()) throw fail(UnauthorizedException, 'A-ERR-LOGIN-REQUIRED');
      return this.shared.canActivate(ctx);
    }
    req.user = await authenticate(this.verifier, req);
    if (!req.user.roles.includes('ADMIN')) throw fail(ForbiddenException, 'A-ERR-ADMIN-REQUIRED');
    return true;
  }
}
