import { ArgumentsHost, Catch, ExceptionFilter, HttpException, HttpStatus, Logger } from '@nestjs/common';
import { catalogs, t } from '@yanimda/messages';

import { sanitizeRejected } from '../modules/signal/signal-reject';
import { safeError } from './safe-error';
import { recordSecurityEvent } from './security-events';

const log = new Logger('ProblemFilter');

/**
 * Altyapı geçici olarak yok (Postgres/Redis bağlantısı, failover, yönetici kapatması): 500 değil 503 + Retry-After;
 * istemci (cihaz, konsol) yeniden dener. Kodlar: Node ağ hataları, Postgres 08xxx (bağlantı), 57P0x (kapatma).
 * ioredis kesinti hatalarının kodu yoktur (H37): iletisinden ve adından tanınır.
 */
const TRANSIENT_MESSAGE =
  /Connection terminated|is not queryable|connection timeout|Query read timeout|timeout exceeded when trying to connect|Stream isn't writeable|^Connection is closed|^Command timed out/i;
const TRANSIENT = /^(ECONNREFUSED|ECONNRESET|ETIMEDOUT|EPIPE|ENOTFOUND|EAI_AGAIN|08\d{3}|57P0[1-3])$/;

/** packages/messages kod biçimi (örn. F-MEMBER-CODE-USED); başka bir şey `code` olarak dışarı verilmez. */
const CATALOG_CODE = /^[A-Z]-[A-Z0-9-]{2,60}$/;

export function isTransient(e: unknown): boolean {
  type Err = { code?: string; name?: string; message?: string };
  const err = e as Err & { cause?: Err };
  const code = err?.cause?.code ?? err?.code;
  if (code && TRANSIENT.test(code)) return true;
  if ((err?.cause?.name ?? err?.name) === 'MaxRetriesPerRequestError') return true;
  return TRANSIENT_MESSAGE.test(err?.cause?.message ?? err?.message ?? '');
}

/**
 * H55: `tsx` altında (pnpm dev, e2e) çatı kendi hatasını `@nestjs/common`'ın başka bir kopyasından üretir; `instanceof`
 * tutmaz ve bozuk JSON 500 olurdu. Sınıf yerine arayüze bakılır.
 */
export function isHttpException(e: unknown): e is HttpException {
  const x = e as { getStatus?: unknown; getResponse?: unknown } | null;
  return e instanceof HttpException || (typeof x?.getStatus === 'function' && typeof x.getResponse === 'function');
}

/**
 * Katalog kodu taşımayan hata (`fail()` ile atılmamış) çatının ya da bir kitaplığın İngilizce iletisidir ("Not Found",
 * "Cannot GET /v1/…", "Validation failed (numeric string is expected)"): dışarı verilmez, duruma göre katalog metni
 * yazılır. Yanıtta `code` yoktur: istemcinin davranışı değişmez, yalnız okunan metin Türkçe olur.
 */
const STATUS_TEXT: Partial<Record<number, string>> = {
  [HttpStatus.UNAUTHORIZED]: 'A-ERR-LOGIN-REQUIRED',
  [HttpStatus.FORBIDDEN]: 'A-ERR-FORBIDDEN',
  [HttpStatus.NOT_FOUND]: 'A-ERR-NOT-FOUND',
  [HttpStatus.PAYLOAD_TOO_LARGE]: 'A-ERR-BODY-TOO-LARGE',
  [HttpStatus.UNSUPPORTED_MEDIA_TYPE]: 'A-ERR-CONTENT-TYPE',
  [HttpStatus.TOO_MANY_REQUESTS]: 'A-ERR-RATE-LIMIT',
  [HttpStatus.SERVICE_UNAVAILABLE]: 'A-ERR-UNAVAILABLE',
};
const statusText = (status: number) =>
  t(STATUS_TEXT[status] ?? (status >= 500 ? 'A-ERR-INTERNAL' : 'A-ERR-REQUEST-INVALID'));

const isJsonParseError = (e: HttpException) =>
  e.getStatus() === HttpStatus.BAD_REQUEST &&
  e.cause instanceof SyntaxError &&
  (e.cause as { type?: unknown }).type === 'entity.parse.failed';

/** RFC 7807 problem+json hata biçimi (03-teknik-mimari.md "API sözleşmeleri"). PII içermez. */
@Catch()
export class ProblemFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost) {
    const http = host.switchToHttp();
    const res = http.getResponse();
    let status: number;
    let detail: string;
    let code: string | undefined;
    let rejected: unknown[] | undefined;
    if (isHttpException(exception)) {
      status = exception.getStatus();
      const body = exception.getResponse();
      // Katalog kodu (packages/messages, örn. F-MEMBER-CODE-USED): istemci metni kendi kataloğundan gösterir.
      const c = typeof body === 'object' && body ? (body as { code?: unknown }).code : undefined;
      if (typeof c === 'string' && CATALOG_CODE.test(c)) code = c;
      // `detail` hep okunur Türkçe metin: fail()'in değişkenleri doldurulmuş iletisi, yoksa kodun ya da durumun metni.
      const known = code !== undefined && catalogs.tr[code] !== undefined;
      const message = known ? (body as { message?: unknown }).message : undefined;
      detail = typeof message === 'string' && message ? message : known ? t(code!) : statusText(status);
      // Bozuk JSON (body-parser SyntaxError, Nest BadRequest'e sarar): ayrıştırıcı iletisi gövdeden parça taşır
      // (PII) — katalog kodu ve sabit metin verilir.
      if (isJsonParseError(exception)) {
        code = 'A-ERR-BODY-NOT-JSON';
        detail = t(code, 'tr');
      }
      // D-01: partideki her sinyal reddedildiyse (400/403) hangi sinyalin neden reddedildiği (sabit kod, PII yok).
      if (typeof body === 'object' && body) rejected = sanitizeRejected((body as { rejected?: unknown }).rejected);
    } else if (isTransient(exception)) {
      log.warn(`[geçici] ${safeError(exception)}`);
      status = HttpStatus.SERVICE_UNAVAILABLE;
      code = 'A-ERR-UNAVAILABLE';
      detail = t(code, 'tr');
    } else {
      log.error(`[unhandled] ${safeError(exception)}`);
      status = HttpStatus.INTERNAL_SERVER_ERROR;
      code = 'A-ERR-INTERNAL';
      detail = t(code, 'tr');
    }
    if (status === HttpStatus.SERVICE_UNAVAILABLE) res.setHeader('Retry-After', '2');
    // T-081: 400/401/403/422/429 güvenlik olayı (rota şablonu + istek kimliği; PII yok).
    recordSecurityEvent(status, typeof http.getRequest === 'function' ? http.getRequest() : undefined);
    res
      .status(status)
      .type('application/problem+json')
      .send({
        type: 'about:blank',
        title: HttpStatus[status],
        status,
        detail,
        ...(code ? { code } : {}),
        ...(rejected ? { rejected } : {}),
      });
  }
}
