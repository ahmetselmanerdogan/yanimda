import { Inject, Injectable, Optional } from '@nestjs/common';
import { sql } from 'drizzle-orm';

import { DB, type Db } from '../../db/client';
import { OidcVerifier } from '../identity/oidc-verifier';
import { respondingOperator, unclaimedEvent } from './operators';

/**
 * Telefoni sağlık kaynağı (isteğe bağlı). Sağlayıcısı `telephony/cpaas-health.service.ts`'tedir; kurulu değilse
 * durum "unknown" döner.
 */
export const CPAAS_HEALTH = 'CPAAS_HEALTH';
export interface CpaasHealth {
  status(): 'up' | 'down' | 'unknown';
}

/** `GET /v1/ops/status`: konsolun 5 sn'de bir okuduğu servis durumu (kalıcı bantlar). Kişi verisi yok. */
export interface OpsStatus {
  operatorsAvailable: number;
  waitingP1: number;
  cpaas: 'up' | 'down' | 'unknown';
  auth: 'ok' | 'grace';
}

@Injectable()
export class OpsStatusService {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Optional() @Inject(CPAAS_HEALTH) private readonly cpaas?: CpaasHealth,
    @Optional() @Inject(OidcVerifier) private readonly verifier?: Pick<OidcVerifier, 'authState'>,
  ) {}

  async status(now = new Date()): Promise<OpsStatus> {
    const r = (await this.db.execute(sql`
      SELECT (SELECT count(*)::int FROM identity.operator o WHERE ${respondingOperator(now)}) AS ops,
             (SELECT count(*)::int FROM event.event e
              WHERE ${unclaimedEvent(now)} AND e.priority = 1 AND NOT e.is_test) AS p1`)) as unknown as {
      rows: { ops: number; p1: number }[];
    };
    return {
      operatorsAvailable: Number(r.rows[0]?.ops ?? 0),
      waitingP1: Number(r.rows[0]?.p1 ?? 0),
      cpaas: this.cpaas?.status() ?? 'unknown',
      auth: this.verifier?.authState(now) ?? 'ok',
    };
  }
}
