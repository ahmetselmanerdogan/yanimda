import type { Signal } from '@yanimda/contracts';

import {
  ALL_SIGNAL_KINDS,
  assertSupported,
  type DeviceAdapter,
  type DeviceCapabilities,
  type DeviceCommand,
  type PromptRequest,
  type RingRequest,
} from '../device.types';
import type { PushPort } from '../push.port';
import { pushCommand, pushPrompt, pushRing } from './push-device';

/** Wear OS saat (Galaxy Watch). Sinyaller zaten kanonik (Signal veri sınıfı şemayla birebir, T-030): normalize no-op. */
export class WearOsAdapter implements DeviceAdapter {
  readonly kind = 'WEAROS_WATCH' as const;
  constructor(private readonly push: PushPort) {}

  /**
   * Türün gönderebildikleri. Düşme yeteneği sabit değil, gönderilebilen sinyallerden türetilir ve yalnız ön koşuldur:
   * belirli bir saatin düşmeyi gerçekten algılayıp algılamadığı kendi bildirimine (HEARTBEAT `payload.health.fall`) ve
   * Galaxy Watch'ta aile onayına bağlıdır (kapsama, `detectsFall`).
   */
  capabilities(): DeviceCapabilities {
    const signals = [...ALL_SIGNAL_KINDS];
    return {
      role: 'WATCH',
      category: 'WATCH',
      tier: 'A',
      signals,
      fallDetection: signals.includes('FALL'),
      offBodyDetection: true,
      heartRate: true,
      devicePrompt: true,
      tts: true,
      ring: true,
      voice: true,
      location: true,
    };
  }

  normalize(raw: Signal): Signal {
    assertSupported(this, raw);
    return raw;
  }

  promptUser(deviceId: string, req: PromptRequest) {
    return pushPrompt(this.push, deviceId, req);
  }

  ring(deviceId: string, req: RingRequest) {
    return pushRing(this.push, deviceId, req);
  }

  command(deviceId: string, cmd: DeviceCommand) {
    return pushCommand(this.push, deviceId, cmd);
  }
}
