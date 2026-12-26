/**
 * Katalog metninin ve değerlerin ekrandaki sunumu (birim testli). Metin değişmez: cümle, liste ve etiket yalnız
 * bölünür; parçalar yan yana okunduğunda katalogdaki metindir.
 */
import type { FieldErrors, SubscriptionView } from './flow';

/** İlk cümle (başlık) ve kalanı (açıklama). */
export function splitLead(text: string): { lead: string; rest: string } {
  const i = text.indexOf('. ');
  return i < 0 ? { lead: text, rest: '' } : { lead: text.slice(0, i + 1), rest: text.slice(i + 2) };
}

/** Virgülle sayılan özellikler → maddeler. */
export const splitList = (text: string): string[] => text.split(', ');

/** "Sonraki ödeme: 12 Ocak" → etiket ve değer (ilk iki noktadan). */
export function splitLabel(text: string): { label: string; value: string } {
  const i = text.indexOf(': ');
  return i < 0 ? { label: '', value: text } : { label: text.slice(0, i + 1), value: text.slice(i + 2) };
}

/** Alan adının sonundaki parantezli örnek ya da açıklama daha sakin yazılır. */
export function splitNote(label: string): { main: string; note: string } {
  const m = /^(.+?) (\([^()]+\))$/.exec(label);
  return m ? { main: m[1]!, note: m[2]! } : { main: label, note: '' };
}

/** E.164 → okunur kümeler: +90 555 111 22 33; numara satır sonunda bölünmez. Tanınmayan biçim olduğu gibi kalır. */
export function formatPhone(phone: string): string {
  return phone
    .replace(/^\+90(\d{3})(\d{3})(\d{2})(\d{2})$/, '+90 $1 $2 $3 $4')
    .replace(/^\+1(\d{3})(\d{3})(\d{4})$/, '+1 $1 $2 $3')
    .replaceAll(' ', '\u00a0');
}

export type Tone = 'ok' | 'warn';

/** Abonelik durumunun rengi: koruma sürüyorsa yeşil; süreli, ödemesi bekleyen ya da kapalı koruma dikkat ister. */
export const statusTone = (v: Pick<SubscriptionView, 'effectiveStatus'>): 'info' | 'warn' =>
  v.effectiveStatus === null || v.effectiveStatus === 'TRIAL' || v.effectiveStatus === 'ACTIVE' ? 'info' : 'warn';

/** Üye satırı: ad (yoksa rol) başlıkta, kalanı altında. */
export function memberLines(
  m: { displayName?: string | null; relation: string | null },
  role: string,
): { title: string; detail: string } {
  const [title = role, ...rest] = [m.displayName, role, m.relation].filter((x): x is string => !!x);
  return { title, detail: rest.join(' · ') };
}

export type Stage = 'plan' | 'account' | 'elder' | 'phone' | 'payment';
const STEP_2: readonly Stage[] = ['account', 'elder', 'phone', 'payment'];

/** Adım göstergesi: ikinci adımın dört ekranı, sonraki adıma giden çizgiyi parça parça doldurur (0…1). */
export function stageProgress(stage: Stage): { step: 1 | 2; part: number } {
  const i = STEP_2.indexOf(stage);
  return i < 0 ? { step: 1, part: 0 } : { step: 2, part: (i + 1) / (STEP_2.length + 1) };
}

/** Ekran sırasındaki ilk hatalı alan (odak oraya gider). */
export const firstInvalid = (errors: Partial<Record<string, string>>, order: readonly string[]): string | undefined =>
  order.find((k) => errors[k]);

/** Fatura adresi (TR): iki alan da zorunlu. */
export function validateBilling(b: { city: string; address: string }): { city?: string; address?: string } {
  const e: Pick<FieldErrors, 'city'> & { address?: string } = {};
  if (!b.city.trim()) e.city = 'F-WEB-REQUIRED';
  if (!b.address.trim()) e.address = 'F-WEB-REQUIRED';
  return e;
}
