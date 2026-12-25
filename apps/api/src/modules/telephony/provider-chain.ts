import { Logger } from '@nestjs/common';

import { safeError } from '../../common/safe-error';
import type { ConferenceOp, CpaasProvider, DialRequest, ScreenRequest, TtsOptions } from './cpaas';

/**
 * T-102 (sistem-10) yedek telefon sağlayıcısı (`CPAAS_PROVIDER_FALLBACK`). Birincil hata verirse SMS ve sesli bildirim
 * ikincilden gider: aileye haber, sağlayıcı kesintisinde de ulaşsın. Operatör köprüsü, ön eleme, konferans ve kayıt
 * yalnız birincildedir (yazılım telefonu ve webhook'lar ona bağlı); onlar için kesintide masa hattı kullanılır
 * (docs/telefoni-tr.md §6).
 *
 * Birincil isteği kabul edip cevabı yolda kaybettiyse ileti iki kez gidebilir; hiç gitmemesinden iyidir.
 */
export class ProviderChain implements CpaasProvider {
  private readonly log = new Logger('CpaasChain');

  constructor(
    readonly primary: CpaasProvider,
    readonly fallback: CpaasProvider,
  ) {}

  /** Kayıtlar ve webhook eşleşmesi birincilin adıyla. */
  get name() {
    return this.primary.name;
  }

  sendSms(to: string, body: string, statusCallback?: string) {
    return this.either('SMS', (p) => p.sendSms(to, body, statusCallback));
  }
  ttsCall(to: string, text: string, opts?: TtsOptions) {
    return this.either('sesli bildirim', (p) => p.ttsCall(to, text, opts));
  }

  /** İkisi de başarısızsa birincilin hatası (çağıranın yeniden deneme kuralı ona göre yazılı). */
  private async either<T>(what: string, send: (p: CpaasProvider) => Promise<T>): Promise<T> {
    try {
      return await send(this.primary);
    } catch (first) {
      this.log.warn(`${what}: ${this.primary.name} başarısız, ${this.fallback.name} deneniyor: ${safeError(first)}`);
      try {
        return await send(this.fallback);
      } catch (second) {
        this.log.error(`${what}: ${this.fallback.name} de başarısız: ${safeError(second)}`);
        throw first;
      }
    }
  }

  /** Teslim raporu iki sağlayıcıdan da gelebilir. */
  verify(url: string, params: Record<string, string>, signature: string | undefined) {
    return this.primary.verify(url, params, signature) || this.fallback.verify(url, params, signature);
  }

  call(r: DialRequest) {
    return this.primary.call(r);
  }
  hangup(providerCallId: string) {
    return this.primary.hangup(providerCallId);
  }
  fetchRecording(recordingId: string) {
    return this.primary.fetchRecording(recordingId);
  }
  deleteRecording(recordingId: string) {
    return this.primary.deleteRecording(recordingId);
  }
  screenCall(r: ScreenRequest) {
    return this.primary.screenCall(r);
  }
  conference(op: ConferenceOp) {
    return this.primary.conference(op);
  }
}
