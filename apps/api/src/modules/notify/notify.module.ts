import { Module } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';

import { TelephonyModule } from '../telephony/telephony.module';
import { NotifyController, NotifyWebhookController } from './notify.controller';
import { NotifyService } from './notify.service';
import { OWNER_CONTACTS, ownerContactsFrom } from './owner-contacts';

/**
 * T-053 (D-08) bildirimler: aile push (FCM), SMS ve sesli (CPaaS), kişinin cihazına push (PUSH, DeviceModule).
 * FCM ve PUSH global DeviceModule'den, CPAAS TelephonyModule'den. Hesap sahibinin telefonu (T-106) BillingModule'ün
 * hesap kaynağından, gönderim anında okunur.
 */
@Module({
  imports: [TelephonyModule],
  controllers: [NotifyController, NotifyWebhookController],
  providers: [
    NotifyService,
    { provide: OWNER_CONTACTS, inject: [ModuleRef], useFactory: (ref: ModuleRef) => ownerContactsFrom(ref) },
  ],
  exports: [NotifyService],
})
export class NotifyModule {}
