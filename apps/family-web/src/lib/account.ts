import { ApiError } from './api';
import { errorCode } from './flow';

/**
 * "Aboneliğim" (Account.tsx) işlemlerinin saf yardımcıları (birim testli): hata → katalog kodu / yeniden giriş ve
 * kişi kartı başına fatura bilgisi.
 */

/**
 * İşlem hatası → katalog kodu. 401: oturum düştü (sessiz yenileme de olmadı, api.ts) → yeniden giriş, genel hata değil
 * (load / exportData ile aynı). Ağ ve ayrıştırma hataları genel hata.
 */
export function accountError(
  e: unknown,
  step: 'cancel' | 'checkout' | 'verify' | 'other',
): { code: string; relogin: false } | { code: null; relogin: true } {
  if (e instanceof ApiError && e.status === 401) return { code: null, relogin: true };
  return { code: e instanceof ApiError ? errorCode(e.status, step, e.code) : 'F-WEB-ERROR', relogin: false };
}

/**
 * Kişi başına abonelik okuması: yalnız "yok" (404) ve "görme yetkisi yok" (403) null'dur. Sunucu ya da ağ hatası
 * yutulmaz: ödeme yapan aileye "abonelik yok" denmesin; çağıran (load) hatayı ve yeniden denemeyi gösterir.
 */
export async function subscriptionOrNull<T>(p: Promise<T>): Promise<T | null> {
  try {
    return await p;
  } catch (e) {
    if (e instanceof ApiError && (e.status === 404 || e.status === 403)) return null;
    throw e;
  }
}

export interface Billing {
  city: string;
  address: string;
}
export const EMPTY_BILLING: Billing = { city: '', address: '' };

/**
 * Ödemeye giden fatura bilgisi: Türkiye'de il ve adres zorunlu, kırpılmış gönderilir (eksikse `invalid`);
 * diğer ülkelerde gönderilmez.
 */
export function billingPayload(
  b: Billing | undefined,
  country: string,
): { invalid: true } | { invalid: false; billing: Billing | undefined } {
  if (country !== 'TR') return { invalid: false, billing: undefined };
  const city = b?.city.trim() ?? '';
  const address = b?.address.trim() ?? '';
  return city && address ? { invalid: false, billing: { city, address } } : { invalid: true };
}
