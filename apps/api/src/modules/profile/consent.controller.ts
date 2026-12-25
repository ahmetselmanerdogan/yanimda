import { Body, Controller, HttpCode, Inject, Injectable, Param, Post, Req, UseGuards } from '@nestjs/common';

import { OpenApiBody } from '../../common/openapi-body';
import { RateLimit } from '../../common/rate-limit';
import { DB, type Db } from '../../db/client';
import { auditLog } from '../../db/schema';
import { type DeviceRequest, DeviceTokenGuard } from '../device/device-token.guard';
import { type DevicePrincipal, EnrollmentService } from '../device/enrollment.service';
import { type ConsentPurpose, latestConsent, recordConsents } from './consents';

interface DeviceConsent {
  purpose: Extract<ConsentPurpose, 'LOCATION' | 'HEALTH' | 'FAMILY_LOCATION'>;
  version: string;
  hash: string;
  accepted: boolean;
}

/**
 * T-107 kişinin kendi cihazında verdiği (ya da vermediği) izin. Yalnız kayıt: veri akışını kesmek ayrı bir karardır
 * (`ELDER_CONSENT_REQUIRED`, sahip kararı). Cihaz tekrar gönderirse (çevrimdışı kuyruk) aynı cevap bir kez yazılır.
 */
@Injectable()
export class DeviceConsentService {
  constructor(@Inject(DB) private readonly db: Db) {}

  async record(p: DevicePrincipal, c: DeviceConsent, now = new Date()): Promise<void> {
    const last = await latestConsent(this.db, p.protectedPersonId, c.purpose, { id: p.deviceId });
    if (last && last.textVersion === c.version && last.textHash === c.hash && last.accepted === c.accepted) return;
    await this.db.transaction(async (tx) => {
      await recordConsents(
        tx,
        [
          {
            personId: p.protectedPersonId,
            subjectKind: 'ELDER',
            subjectId: p.deviceId,
            purpose: c.purpose,
            text: { version: c.version, hash: c.hash },
            channel: 'DEVICE',
            accepted: c.accepted,
          },
        ],
        now,
      );
      await tx.insert(auditLog).values({
        actorKind: 'USER',
        actorId: p.deviceId,
        action: 'profile.device_consent',
        entityType: 'protected_person',
        entityId: p.protectedPersonId,
        data: { purpose: c.purpose, accepted: c.accepted, version: c.version },
      });
    });
  }
}

@Controller('devices')
@UseGuards(DeviceTokenGuard)
export class ConsentController {
  constructor(@Inject(DeviceConsentService) private readonly consents: DeviceConsentService) {}

  /** POST /v1/devices/{id}/consent — cihaz token'ı; yalnız kendi cihazı. */
  @Post(':id/consent')
  @RateLimit({ name: 'device-consent', limit: 30, windowSec: 3600, by: 'device' })
  @HttpCode(204)
  async consent(
    @Param('id') id: string,
    @Body(new OpenApiBody('deviceConsent')) body: DeviceConsent,
    @Req() req: DeviceRequest,
  ) {
    EnrollmentService.assertSelf(req.device!, id);
    await this.consents.record(req.device!, body);
  }
}
