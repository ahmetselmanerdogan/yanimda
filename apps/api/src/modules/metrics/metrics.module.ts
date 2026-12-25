import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Module,
  NotFoundException,
  Param,
  Post,
  Put,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';

import { fail } from '../../common/catalog-error';
import { OpenApiBody } from '../../common/openapi-body';
import { type DeviceRequest, DeviceTokenGuard } from '../device/device-token.guard';
import { EnrollmentModule } from '../device/enrollment.module';
import { EventModule } from '../event/event.module';
import { ProtectionService } from '../event/protection.service';
import { OidcGuard, Roles, userOf, type UserRequest } from '../identity/oidc.guard';
import { TelephonyModule } from '../telephony/telephony.module';
import { AlertsService } from './alerts.service';
import { CoverageBoardService } from './coverage-board.service';
import { MetricsService } from './metrics.service';
import { OncallService } from './oncall.service';
import { type OpsStatus, OpsStatusService } from './ops-status.service';
import { SupervisorService } from './supervisor.service';
import { SyntheticService, type SyntheticStatus } from './synthetic.service';

/**
 * E-11 amir panosu (T-025, T-074). Konsol panoyu WS'den 5 sn'de bir alır; bu uçlar ilk yükleme ve eylemler içindir.
 * Olayı kuyruğa döndürme: `POST /v1/events/{id}/unclaim` (queue modülü).
 */
@Controller('supervisor')
@UseGuards(OidcGuard)
@Roles('SUPERVISOR', 'ADMIN')
export class SupervisorController {
  constructor(
    @Inject(SupervisorService) private readonly supervisor: SupervisorService,
    @Inject(AlertsService) private readonly alerts: AlertsService,
    @Inject(ProtectionService) private readonly protection: ProtectionService,
    @Inject(CoverageBoardService) private readonly board: CoverageBoardService,
    @Inject(OncallService) private readonly oncall: OncallService,
  ) {}

  /** GET /v1/supervisor/coverage — seviye başına kişi sayısı ve akşam planlı şarj (T-085, S4.11). */
  @Get('coverage')
  coverage() {
    return this.protection.coverage.supervisorSummary();
  }

  /**
   * GET /v1/supervisor/coverage/board — T-089 (S7.2) amir kapsama panosu: uyanıkken 20 dk+ YOK, kronik boşluk,
   * çevrimdışı telefon köprüleri, merdiven adımı başına ulaşılamama oranı, üstlenilmeyen P1 ve 112 bildirimleri.
   */
  @Get('coverage/board')
  coverageBoard() {
    return this.board.board();
  }

  /** GET /v1/supervisor/alerts?open=1 — kalıcı amir uyarıları (en yeni önce). */
  @Get('alerts')
  alertList(@Query('open') open?: string) {
    return this.alerts.list({ open: open === '1' || open === 'true' });
  }

  /** POST /v1/supervisor/alerts/{id}/ack — "gördüm" (audit). */
  @Post('alerts/:id/ack')
  @HttpCode(200)
  ack(@Param('id') id: string, @Req() req: UserRequest) {
    return this.alerts.ack(id, userOf(req).sub);
  }

  @Get('dashboard')
  dashboard() {
    return this.supervisor.dashboard();
  }

  /** Operatör durumu: AVAILABLE / BREAK / OFFLINE (audit). */
  @Put('operators/:sub/status')
  status(
    @Param('sub') sub: string,
    @Body(new OpenApiBody('setOperatorStatus')) body: { status?: unknown },
    @Req() req: UserRequest,
  ) {
    return this.supervisor.setStatus(sub, body?.status, userOf(req).sub);
  }

  /** Otomatik atama bayrağı (0039): açıkken kuyruktaki olay uygun operatöre atanır. */
  @Put('auto-assign')
  autoAssign(@Body(new OpenApiBody('setAutoAssign')) body: { enabled?: unknown }, @Req() req: UserRequest) {
    return this.supervisor.setAutoAssign(body?.enabled, userOf(req).sub);
  }

  /** PUT /v1/supervisor/oncall — amirin kendi nöbet numarası (şifreli saklanır, geri dönmez); null kaldırır. */
  @Put('oncall')
  @HttpCode(204)
  async setOncall(@Body(new OpenApiBody('setOncallPhone')) body: { phone?: unknown }, @Req() req: UserRequest) {
    await this.oncall.setPhone(userOf(req).sub, body.phone);
  }

  /** Yedek merkeze taşma bayrağı (v1.0'da işaret; yönlendirme v2.0). */
  @Put('overflow')
  overflow(@Body(new OpenApiBody('setOverflow')) body: { enabled?: unknown }, @Req() req: UserRequest) {
    return this.supervisor.setOverflow(body?.enabled, userOf(req).sub);
  }
}

/** T-104: konsolun 5 sn'de bir okuduğu servis durumu (müsait operatör, bekleyen P1, telefoni, kimlik sunucusu). */
@Controller('ops')
@UseGuards(OidcGuard)
@Roles('OPERATOR', 'SUPERVISOR', 'ADMIN')
export class OpsController {
  constructor(@Inject(OpsStatusService) private readonly ops: OpsStatusService) {}

  /** GET /v1/ops/status */
  @Get('status')
  status(): Promise<OpsStatus> {
    return this.ops.status();
  }
}

/**
 * E5 (T-104) sentetik sonda: cihaz token'ıyla gönderdiği TEST sinyalinin sonucunu okur. Kişi `SYNTHETIC_PERSON_IDS`'te
 * değilse 404 → sonda sinyal göndermeden durur (test olayı operatörün önünde açık kalmasın).
 */
@Controller('ops/synthetic')
@UseGuards(DeviceTokenGuard)
export class SyntheticController {
  constructor(@Inject(SyntheticService) private readonly synthetic: SyntheticService) {}

  /** GET /v1/ops/synthetic/{key} — key: sinyalin idempotencyKey'i. */
  @Get(':key')
  async status(@Param('key') key: string, @Req() req: DeviceRequest): Promise<SyntheticStatus> {
    const d = req.device!; // DeviceTokenGuard doldurur
    if (!this.synthetic.owns(d.protectedPersonId)) throw fail(NotFoundException, 'F-ERR-TEST-NOT-FOUND');
    return this.synthetic.status(d.deviceId, key);
  }
}

/** T-025 SLA ve metrikler (E-09, D-11), T-074 amir panosu. */
@Module({
  imports: [EventModule, TelephonyModule, EnrollmentModule],
  providers: [
    MetricsService,
    SupervisorService,
    AlertsService,
    CoverageBoardService,
    OncallService,
    OpsStatusService,
    SyntheticService,
  ],
  controllers: [SupervisorController, OpsController, SyntheticController],
  exports: [MetricsService, SupervisorService, AlertsService, CoverageBoardService, SyntheticService],
})
export class MetricsModule {}
