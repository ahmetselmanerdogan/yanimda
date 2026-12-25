import { Global, Logger, Module } from '@nestjs/common';

import { DB, type Db } from '../../db/client';
import { auditLog } from '../../db/schema';
import { assertAdminTokenPolicy } from '../rules/admin-token.guard';
import { DbJwksStore } from './jwks-store';
import { AdminGuard, OidcGuard } from './oidc.guard';
import { graceSecFromEnv, oidcConfigFromEnv, OidcVerifier } from './oidc-verifier';

/** T-020 kimlik: Keycloak (operations, consumers) erişim token'ı doğrulama. Tüm modüller kullanır. */
@Global()
@Module({
  providers: [
    {
      provide: OidcVerifier,
      inject: [DB],
      useFactory: (db: Db) => {
        assertAdminTokenPolicy(); // T-081 G-4 (main.ts da açılışta denetler)
        const v = new OidcVerifier(oidcConfigFromEnv(), undefined, {
          store: new DbJwksStore(db),
          graceSec: graceSecFromEnv(),
          onGrace: async ({ sub, use }) => {
            await db.insert(auditLog).values({
              actorKind: 'OPERATOR',
              actorId: sub,
              action: 'auth.grace',
              entityType: 'operator',
              entityId: sub,
              data: { use },
            });
          },
        });
        if (!v.enabled)
          new Logger('Identity').warn('KEYCLOAK_URL / OIDC_*_ISSUER yok: kullanıcı girişi gerektiren uçlar 401 döner.');
        return v;
      },
    },
    OidcGuard,
    AdminGuard,
  ],
  exports: [OidcVerifier, OidcGuard, AdminGuard],
})
export class IdentityModule {}
