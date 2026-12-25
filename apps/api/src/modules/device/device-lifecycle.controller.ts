import { Body, Controller, HttpCode, Inject, Param, Patch, Post, Req, UseGuards } from '@nestjs/common';
import type { DeviceSummary } from '@yanimda/contracts';

import { OpenApiBody } from '../../common/openapi-body';
import { type ActorRequest, CoverageAccess, CoverageAccessGuard, lifecycleActor } from './coverage.controller';
import { DeviceLifecycleService } from './device-lifecycle.service';
import { type DeviceRequest, DeviceTokenGuard } from './device-token.guard';
import { EnrollmentService } from './enrollment.service';

/** T-103 hesap sahibinin cihaz işlemleri: değiştirilen cihazı geri alma, Galaxy Watch düşme algılama onayı. */
@Controller('protected-persons')
@UseGuards(CoverageAccessGuard)
export class DeviceLifecycleController {
  constructor(
    @Inject(DeviceLifecycleService) private readonly lifecycle: DeviceLifecycleService,
    @Inject(CoverageAccess) private readonly access: CoverageAccess,
  ) {}

  /**
   * POST /v1/protected-persons/{id}/devices/{deviceId}/restore — cihaz-13: 24 saat içinde eski cihazı geri açar,
   * yenisini emekli eder (yalnız OWNER). Süresi geçmiş ya da ailenin kaldırdığı cihaz 409.
   */
  @Post(':id/devices/:deviceId/restore')
  @HttpCode(200)
  async restore(
    @Param('id') id: string,
    @Param('deviceId') deviceId: string,
    @Req() req: ActorRequest,
  ): Promise<DeviceSummary> {
    await this.access.person(req.coverageActor!, id, 'owner');
    return this.lifecycle.restoreReplaced(id, deviceId, lifecycleActor(req.coverageActor!));
  }

  /** POST /v1/protected-persons/{id}/devices/{deviceId}/fall-confirm — E4: "saatte düşme algılamayı açtım" (OWNER). */
  @Post(':id/devices/:deviceId/fall-confirm')
  @HttpCode(200)
  async fallConfirm(
    @Param('id') id: string,
    @Param('deviceId') deviceId: string,
    @Req() req: ActorRequest,
  ): Promise<DeviceSummary> {
    await this.access.person(req.coverageActor!, id, 'owner');
    return this.lifecycle.confirmFall(id, deviceId, lifecycleActor(req.coverageActor!));
  }
}

/** T-103 (hukuk-11): yaşlının konum kararı, kendi cihaz token'ıyla. */
@Controller('devices')
@UseGuards(DeviceTokenGuard)
export class LocationSharingController {
  constructor(@Inject(DeviceLifecycleService) private readonly lifecycle: DeviceLifecycleService) {}

  /** PATCH /v1/devices/{id}/location-sharing { enabled } → 204. */
  @Patch(':id/location-sharing')
  @HttpCode(204)
  async set(
    @Param('id') id: string,
    @Req() req: DeviceRequest,
    @Body(new OpenApiBody('patchLocationSharing')) body: unknown,
  ) {
    EnrollmentService.assertSelf(req.device!, id);
    await this.lifecycle.setLocationSharing(req.device!, body);
  }
}
