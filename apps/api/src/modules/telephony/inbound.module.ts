import { Inject, Module, type OnModuleInit } from '@nestjs/common';

import { registerAlarmMetrics } from '../../common/alarm-metrics';
import { FieldCipher } from '../../common/field-cipher';
import { ChainModule } from '../chain/chain.module';
import { EventModule } from '../event/event.module';
import { MetricsModule } from '../metrics/metrics.module';
import { MetricsService } from '../metrics/metrics.service';
import {
  InboundMissedController,
  InboundWebhookController,
  OperatorsController,
  TelephonyConfigController,
} from './inbound.controller';
import { INBOUND_CIPHER, InboundService } from './inbound.service';
import { InboundCallbackService } from './inbound-callback.service';
import { OpsController } from './ops.controller';
import { OpsService } from './ops.service';
import { TelephonyModule } from './telephony.module';

/**
 * T-051 kalan + T-052 (E-05): gelen SOS aramalarının müsait operatöre yönlendirilmesi, operatörün kendi durumu,
 * telefoni yapılandırması (masa hattı, 112). T-102: gelen arama olay açar, cevapsız arama geri aranır, operatör kişiyi
 * arayıp elle olay açar. Telefoni modülünden ayrı tutulur (giden arama dokunulmaz).
 */
@Module({
  imports: [TelephonyModule, MetricsModule, EventModule, ChainModule],
  providers: [
    InboundService,
    InboundCallbackService,
    OpsService,
    { provide: INBOUND_CIPHER, useFactory: () => FieldCipher.fromEnv() },
  ],
  controllers: [
    InboundWebhookController,
    TelephonyConfigController,
    InboundMissedController,
    OperatorsController,
    OpsController,
  ],
  exports: [InboundService],
})
export class InboundModule implements OnModuleInit {
  constructor(@Inject(MetricsService) private readonly metrics: MetricsService) {}

  onModuleInit() {
    registerAlarmMetrics(this.metrics.registry);
  }
}
