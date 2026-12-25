import { Body, Controller, HttpCode, Inject, Post, Req, UseGuards } from '@nestjs/common';

import { OpenApiBody } from '../../common/openapi-body';
import { RateLimit } from '../../common/rate-limit';
import { OidcGuard, Roles, userOf, type UserRequest } from '../identity/oidc.guard';
import { OpsService, type PersonHit } from './ops.service';

/** T-102 (operasyon-3): arayanı eşleşmeyen aramada kişiyi bul, olayını aç. */
@Controller()
@UseGuards(OidcGuard)
@Roles('OPERATOR', 'SUPERVISOR')
export class OpsController {
  constructor(@Inject(OpsService) private readonly ops: OpsService) {}

  /** POST /v1/operator/persons/search — arama metni gövdede (URL günlüğüne ad / numara düşmesin). */
  @Post('operator/persons/search')
  @RateLimit({ name: 'person-search', limit: 30, windowSec: 60, by: 'user' })
  @HttpCode(200)
  search(
    @Body(new OpenApiBody('searchPersons')) body: { q?: string; inboundId?: string; reason?: string },
    @Req() req: UserRequest,
  ): Promise<{ items: PersonHit[] }> {
    return this.ops.search(userOf(req).sub, body);
  }

  /** POST /v1/events/manual */
  @Post('events/manual')
  @HttpCode(201)
  manual(
    @Body(new OpenApiBody('createManualEvent')) body: { personId: string; type: 'SOS' | 'FALL'; reason: string },
    @Req() req: UserRequest,
  ): Promise<{ eventId: string }> {
    return this.ops.manual(userOf(req).sub, body);
  }
}
