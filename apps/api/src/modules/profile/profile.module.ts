import { Module } from '@nestjs/common';

import { FieldCipher } from '../../common/field-cipher';
import { EnrollmentModule } from '../device/enrollment.module';
import { EventModule } from '../event/event.module';
import { ConsentController, DeviceConsentService } from './consent.controller';
import { GEOCODER, geocoderFromEnv } from './geocoder';
import { FamilyMembersController, ProfileController, ProfileGuard } from './profile.controller';
import { FIELD_CIPHER, ProfileService } from './profile.service';
import { SetupReminderService } from './setup-reminder.service';

/** T-040 profil + sağlık (health.medical_summary). Davet kodu EnrollmentService'ten (T-041). */
@Module({
  imports: [EnrollmentModule, EventModule],
  controllers: [ProfileController, FamilyMembersController, ConsentController],
  providers: [
    ProfileService,
    ProfileGuard,
    DeviceConsentService,
    SetupReminderService,
    { provide: FIELD_CIPHER, useFactory: () => FieldCipher.fromEnv() },
    { provide: GEOCODER, useFactory: () => geocoderFromEnv() },
  ],
  exports: [ProfileService, ProfileGuard],
})
export class ProfileModule {}
