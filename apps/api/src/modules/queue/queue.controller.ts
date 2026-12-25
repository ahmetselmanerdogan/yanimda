import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Optional,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { AvailableOperator } from '@yanimda/contracts';

import { fail } from '../../common/catalog-error';
import { OpenApiBody } from '../../common/openapi-body';
import { EventService } from '../event/event.service';
import { loadRulePack, RULES, type RulesProvider, staticRules } from '../event/rules.loader';
import { OidcGuard, Roles, userOf, type UserRequest } from '../identity/oidc.guard';
import { SyntheticService } from '../metrics/synthetic.service';
import { HandoverService } from './handover.service';
import { queueRows, visibleQueue } from './queue-view';

const intParam = (field: string, v: string | undefined, def: number, min: number, max: number) => {
  if (v === undefined || v === '') return def;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max)
    throw fail(BadRequestException, 'A-ERR-FIELD-RANGE', { field, min, max });
  return n;
};

/** E-02 canlı kuyruk (T-022). Canlı değişiklikler: WebSocket /v1/ws/queue (QueueGateway). */
@Controller()
@UseGuards(OidcGuard)
@Roles('OPERATOR', 'SUPERVISOR')
export class QueueController {
  private readonly rules: RulesProvider;

  constructor(
    @Inject(EventService) private readonly events: EventService,
    @Inject(HandoverService) private readonly handovers: HandoverService,
    @Optional() @Inject(RULES) rules?: RulesProvider,
    @Optional() @Inject(SyntheticService) private readonly synthetic?: SyntheticService,
  ) {
    this.rules = rules ?? staticRules(loadRulePack());
  }

  /**
   * GET /v1/queue?limit=50&offset=0 — öncelik; P1'ler 112 sınırına kalan süreye göre, diğerleri yaş; operatördeki
   * olaylar `lockedBy` ile.
   */
  @Get('queue')
  async queue(@Query('limit') limit?: string, @Query('offset') offset?: string) {
    const page = { limit: intParam('limit', limit, 50, 1, 200), offset: intParam('offset', offset, 0, 0, 100_000) };
    const { items, total } = await visibleQueue(this.events, page, this.synthetic);
    return { items: queueRows(items, this.rules.current()), total, ...page };
  }

  /** POST /v1/events/{id}/unclaim — amir: olayı kuyruğa döndür (zincir kaldığı yerden sürer). */
  @Post('events/:id/unclaim')
  @HttpCode(200)
  @Roles('SUPERVISOR')
  async unclaim(
    @Param('id') id: string,
    @Req() req: UserRequest,
    @Body(new OpenApiBody('unclaimEvent')) body: { reason?: unknown } = {},
  ) {
    const reason = typeof body?.reason === 'string' ? body.reason.trim().slice(0, 500) || undefined : undefined;
    const ev = await this.events.unclaim(id, userOf(req).sub, reason);
    return { eventId: ev.id, state: ev.state };
  }

  /** POST /v1/events/{id}/handover — olayın operatörü: kuyruğa bırak (null) ya da başka operatöre teklif et. */
  @Post('events/:id/handover')
  @HttpCode(204)
  async handover(
    @Param('id') id: string,
    @Req() req: UserRequest,
    @Body(new OpenApiBody('handoverEvent')) body: { toOperatorId: string | null; note: string },
  ) {
    await this.handovers.handover(id, userOf(req).sub, body.toOperatorId, body.note);
  }

  /** GET /v1/operators/available — devir hedefi seçimi (operatöre açık; amir panosu yalnız amirde). */
  @Get('operators/available')
  async available(@Req() req: UserRequest): Promise<{ items: AvailableOperator[] }> {
    return { items: await this.handovers.targets(userOf(req).sub) };
  }

  /** POST /v1/supervisor/events/{id}/assign — amir: olayı seçtiği operatöre teklif eder. */
  @Post('supervisor/events/:id/assign')
  @HttpCode(204)
  @Roles('SUPERVISOR', 'ADMIN')
  async assign(
    @Param('id') id: string,
    @Req() req: UserRequest,
    @Body(new OpenApiBody('assignEvent')) body: { operatorId: string },
  ) {
    await this.handovers.assign(id, body.operatorId, userOf(req).sub);
  }
}
