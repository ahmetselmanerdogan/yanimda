import { timingSafeEqual } from 'node:crypto';

import { type CanActivate, type ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';

import { fail } from '../../common/catalog-error';

/** Paylaşılan anahtarın geçerli olabildiği ortamlar; listede olmayan (staging, tanımsız, yanlış yazılmış) kapalıdır. */
const LOCAL = new Set(['development', 'test']);

/**
 * Paylaşılan yönetici anahtarı (`x-admin-token` = ADMIN_TOKEN) yalnız geliştirme, test ve CI betikleri içindir.
 * T-081 (G-4; ASVS 1.2.4, 2.5.4, 3.5.2, 4.3.1): NODE_ENV `development` ya da `test` değilse bu yol tamamen kapalıdır —
 * MFA'sız, paylaşımlı, süresiz bir sır yönetici yetkisi vermez; yönetici yalnız OIDC ADMIN (operations realm, parola +
 * OTP). Bu ortamların dışında ADMIN_TOKEN tanımlıysa API açılmaz (`assertAdminTokenPolicy`, main.ts). ADMIN_TOKEN
 * tanımsızsa da kapalı.
 */
export function adminTokenEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return LOCAL.has(env.NODE_ENV ?? '') && !!env.ADMIN_TOKEN;
}

/** Açılış denetimi: geliştirme / test dışında ADMIN_TOKEN dolu → hata (field-cipher / device-token gibi). */
export function assertAdminTokenPolicy(env: NodeJS.ProcessEnv = process.env): void {
  if (!env.ADMIN_TOKEN || LOCAL.has(env.NODE_ENV ?? '')) return;
  throw new Error(
    env.NODE_ENV === 'production'
      ? 'ADMIN_TOKEN üretimde tanımlanamaz: yönetici uçları yalnız OIDC ADMIN (MFA) ile'
      : 'ADMIN_TOKEN yalnız NODE_ENV=development ya da test iken tanımlanabilir: yönetici uçları OIDC ADMIN (MFA) ile',
  );
}

@Injectable()
export class AdminTokenGuard implements CanActivate {
  canActivate(ctx: ExecutionContext): boolean {
    const expected = process.env.ADMIN_TOKEN;
    const given = ctx.switchToHttp().getRequest<{ headers: Record<string, string | undefined> }>().headers[
      'x-admin-token'
    ];
    if (!adminTokenEnabled() || !expected || !given) throw fail(ForbiddenException, 'A-ERR-ADMIN-REQUIRED');
    const a = Buffer.from(given);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !timingSafeEqual(a, b)) throw fail(ForbiddenException, 'A-ERR-ADMIN-REQUIRED');
    return true;
  }
}
