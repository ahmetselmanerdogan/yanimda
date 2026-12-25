import type { Signal } from '@yanimda/contracts';

/**
 * H10: şemadan geçen ama veritabanının saklayamadığı sinyal (NUL karakteri, sütuna sığmayan sayı, olmayan takvim anı).
 * Yeniden denemek sonucu değiştirmez: 22xxx (veri), 23514 (CHECK), 54xxx (program sınırı; ör. aşırı iç içe jsonb) ve
 * tarih / JSON yazımında RangeError. Bağlantı, kilit ve tanınmayan hatalar buraya girmez (503, cihaz yeniden dener).
 */
export function isDataError(e: unknown): boolean {
  const err = e as { code?: unknown; cause?: { code?: unknown } } | null;
  if (e instanceof RangeError || err?.cause instanceof RangeError) return true;
  const code = err?.cause?.code ?? err?.code;
  return typeof code === 'string' && /^(?:22|54)[0-9A-Z]{3}$|^23514$/.test(code);
}

/** Kaybı bir acil durumun kaybı olan türler: veri hatasıyla kalıcı reddedilmez, bozuk parçası atılarak yazılır. */
const OPENING: ReadonlySet<string> = new Set(['SOS', 'FALL', 'INACTIVITY', 'CALLBACK_REQUEST']);
export const opensEvent = (s: Signal) => OPENING.has(s.kind);
/** Olay kapatabilen türler: aynı partide alarmı yazılamayan kişinin cevabı da alarmla birlikte yeniden denenir. */
export const answersEvent = (s: Signal) => s.kind === 'CANCEL' || s.kind === 'OK';

/** Bu derinliğin altı atılır: olağan sinyal en çok 3 düzeydir; jsonb'nin ve yığının sınırına yaklaşılmaz. */
const MAX_DEPTH = 8;
const NUL = String.fromCharCode(0);
const LONE_SURROGATE = /\p{Surrogate}/gu;

/** Metin sütununda aranamayan kimlik: böyle bir cihaz kayıtlı olamaz, sorgusu bütün partiyi düşürürdü. */
export const unreadableId = (s: Signal) => [s.deviceId, s.protectedPersonId].some((v) => v.includes(NUL));

/** jsonb ve text sütunlarının kabul etmediği karakterler (NUL, eşsiz Unicode yarısı) ve aşırı derinlik atılır. */
function cleanValue(v: unknown, depth = 0): unknown {
  if (typeof v === 'string') return v.replaceAll(NUL, '').replace(LONE_SURROGATE, '\ufffd');
  if (typeof v !== 'object' || v === null) return v;
  if (depth >= MAX_DEPTH) return null;
  if (Array.isArray(v)) return v.map((x) => cleanValue(x, depth + 1));
  return Object.fromEntries(
    Object.entries(v).map(([k, x]) => [cleanValue(k) as string, cleanValue(x, depth + 1)] as const),
  );
}

/**
 * Saklanamayan sinyalin sırayla denenecek biçimleri. Önce yalnız okunamayan karakterler atılır; yetmezse (yalnız olay
 * açan türlerde) olay anı alım anı olur; o da yetmezse sinyalin özü kalır — kim, hangi cihaz, ne. Cevap (CANCEL / OK)
 * anı değiştirilerek ya da eventId'si atılarak yazılmaz: başka bir olayı kapatabilirdi.
 */
export function salvage(s: Signal, now: Date): Signal[] {
  const clean = cleanValue(s) as Signal;
  if (!opensEvent(s)) return answersEvent(s) ? [clean] : [];
  const here = { ...clean, occurredAt: now.toISOString() };
  const { schemaVersion, idempotencyKey, deviceId, protectedPersonId, kind, occurredAt, receivedAt, source } = here;
  const bare: Signal = {
    schemaVersion,
    idempotencyKey,
    deviceId,
    protectedPersonId,
    kind,
    occurredAt,
    receivedAt,
    ...(source ? { source } : {}),
  };
  return [clean, here, bare];
}
