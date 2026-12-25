import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  Inject,
  NotFoundException,
  Param,
  ParseIntPipe,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';

import { fail } from '../../common/catalog-error';
import { OpenApiBody } from '../../common/openapi-body';
import { OidcGuard, Roles, userOf, type UserRequest } from '../identity/oidc.guard';
import { ChainService } from './chain.service';
import { type DispatchActor, DispatchService } from './dispatch.service';

const dispatchActor = (req: UserRequest): DispatchActor => {
  const u = userOf(req);
  const kind = u.roles.includes('ADMIN') ? 'ADMIN' : u.roles.includes('SUPERVISOR') ? 'SUPERVISOR' : 'OPERATOR';
  return { kind, id: u.sub };
};

/** 112 süreci uçları: yalnız ADMIN rolü olan yönetici de her süreci görür ve günceller (DispatchService kuralı). */
const DISPATCH_ROLES = ['OPERATOR', 'SUPERVISOR', 'ADMIN'] as const;

/** E-02 üstlenme, E-03/E-04 zincir adımları, E-06 112 kısayolu, E-07 kapatma (T-021). */
@Controller('events')
@UseGuards(OidcGuard)
@Roles('OPERATOR', 'SUPERVISOR')
export class ChainController {
  constructor(
    @Inject(ChainService) private readonly chain: ChainService,
    @Inject(DispatchService) private readonly dispatch: DispatchService,
  ) {}

  /** GET /v1/events/dispatches?open=1 — 112 süreçleri (süren veya son 30 gün). Amir panosu ve yönetim. */
  @Get('dispatches')
  @Roles(...DISPATCH_ROLES)
  dispatches(@Query('open') open?: string) {
    return this.dispatch.list({ open: open === '1' || open === 'true' });
  }

  /**
   * GET /v1/events/{id}/dispatch — 112 süreci ve zaman çizelgesi (yoksa 404). 112'ye söylenen yer yalnız olayı yürüten
   * operatöre ve amire (denetimli).
   */
  @Get(':id/dispatch')
  @Roles(...DISPATCH_ROLES)
  async dispatchOf(@Param('id') id: string, @Req() req: UserRequest) {
    const v = await this.dispatch.viewFor(id, dispatchActor(req));
    if (!v) throw fail(NotFoundException, 'O-ERR-DISPATCH-NOT-FOUND');
    return v;
  }

  /** POST /v1/events/{id}/dispatch — 112 aşaması / vaka no / tahmini varış / hastane / not (olay kapalıyken de). */
  @Post(':id/dispatch')
  @HttpCode(200)
  @Roles(...DISPATCH_ROLES)
  updateDispatch(
    @Param('id') id: string,
    @Req() req: UserRequest,
    @Body(new OpenApiBody('updateDispatch')) body: unknown,
  ) {
    // Amir/yönetici her süreci, operatör yalnız yürüttüğü olayınkini günceller (DispatchService.update).
    return this.dispatch.update(id, dispatchActor(req), body);
  }

  /** GET /v1/events/{id} — olay + zincir. Aranan kişinin adı ve dört soru yalnız olayı yürüten operatöre (T-105). */
  @Get(':id')
  get(@Param('id') id: string, @Req() req: UserRequest) {
    return this.chain.get(id, userOf(req).sub);
  }

  /** GET /v1/events/{id}/person — kişi kartı + tıbbi özet (yalnız olayı yürüten operatör; T-040). */
  @Get(':id/person')
  person(@Param('id') id: string, @Req() req: UserRequest) {
    return this.chain.personCard(id, userOf(req).sub);
  }

  /** GET /v1/events/{id}/script?kind=dispatch112 — 112 şablonu (yalnız olayı yürüten operatör). */
  @Get(':id/script')
  script(@Param('id') id: string, @Query('kind') kind: string, @Req() req: UserRequest) {
    return this.chain.dispatchScript(id, userOf(req).sub, kind);
  }

  /** POST /v1/events/{id}/claim — üstlen; zincir oluşur. Başka operatörde 409. */
  @Post(':id/claim')
  @HttpCode(200)
  claim(@Param('id') id: string, @Req() req: UserRequest) {
    return this.chain.claim(id, userOf(req).sub);
  }

  /** POST /v1/events/{id}/heartbeat — operatör kilidini uzatır. */
  @Post(':id/heartbeat')
  @HttpCode(200)
  heartbeat(@Param('id') id: string, @Req() req: UserRequest) {
    return this.chain.heartbeat(id, userOf(req).sub);
  }

  @Post(':id/chain/steps/:n/call')
  @HttpCode(200)
  call(@Param('id') id: string, @Param('n', ParseIntPipe) n: number, @Req() req: UserRequest) {
    return this.chain.call(id, n, userOf(req).sub);
  }

  @Post(':id/chain/steps/:n/script-read')
  @HttpCode(200)
  scriptRead(@Param('id') id: string, @Param('n', ParseIntPipe) n: number, @Req() req: UserRequest) {
    return this.chain.scriptRead(id, n, userOf(req).sub);
  }

  /** POST /v1/events/{id}/chain/steps/{n}/result — sıra zorunlu (409), SKIPPED gerekçe ister. */
  @Post(':id/chain/steps/:n/result')
  @HttpCode(200)
  result(
    @Param('id') id: string,
    @Param('n', ParseIntPipe) n: number,
    @Req() req: UserRequest,
    @Body(new OpenApiBody('stepResult')) body: unknown,
  ) {
    return this.chain.stepResult(id, n, userOf(req).sub, body);
  }

  /** POST /v1/events/{id}/chain/steps/{n}/reopen — atlanmış adımı geri aç (gerekçeli, denetimli). */
  @Post(':id/chain/steps/:n/reopen')
  @HttpCode(200)
  reopen(
    @Param('id') id: string,
    @Param('n', ParseIntPipe) n: number,
    @Req() req: UserRequest,
    @Body(new OpenApiBody('reopenStep')) body: unknown,
  ) {
    return this.chain.reopen(id, n, userOf(req).sub, body);
  }

  /** POST /v1/events/{id}/chain/steps/{n}/reveal-number — aranacak numara (yalnız olayı yürüten operatör, denetimli). */
  @Post(':id/chain/steps/:n/reveal-number')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  revealNumber(
    @Param('id') id: string,
    @Param('n', ParseIntPipe) n: number,
    @Req() req: UserRequest,
    @Body(new OpenApiBody('revealStepNumber')) body: unknown,
  ) {
    return this.chain.revealNumber(id, n, userOf(req).sub, body);
  }

  /** POST /v1/events/{id}/escalate-112 — gerekçe isteğe bağlı ("iyi" teyidi geri alınıyorsa zorunlu). */
  @Post(':id/escalate-112')
  @HttpCode(200)
  escalate(@Param('id') id: string, @Req() req: UserRequest, @Body(new OpenApiBody('escalate112')) body: unknown) {
    return this.chain.escalate112(id, userOf(req).sub, body);
  }

  /** POST /v1/events/{id}/close — sonuç zorunlu, not ≤ 2000. */
  @Post(':id/close')
  @HttpCode(204)
  async close(@Param('id') id: string, @Req() req: UserRequest, @Body(new OpenApiBody('closeEvent')) body: unknown) {
    await this.chain.close(id, userOf(req).sub, body);
  }
}
