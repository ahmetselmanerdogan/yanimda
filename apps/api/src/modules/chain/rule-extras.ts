import type { StepTarget } from '@yanimda/contracts';

import type { Rule, RulePack } from '../event/rules.loader';

/**
 * T-105 kural paketinin zincir ve 112 için eklenen alanları (tr.yaml v11). Okuma burada toplanır: eski sürüm paket
 * (alan yok) ve iki `operatorScript` biçimi aynı işlevlerle karşılanır.
 */
export type OperatorScript = string | { elder: string; contact: string };

interface PackExtras {
  ladder?: { p1OfflineSkipMin?: number };
  center?: { city?: string | null };
  serviceProvinces?: string[];
  dispatchCenters?: Record<string, string>;
}
const extras = (pack: RulePack) => pack as unknown as PackExtras;
const scriptOf = (r: Pick<Rule, 'operatorScript'> | undefined) =>
  r?.operatorScript as unknown as OperatorScript | undefined;

/** Kuralın andığı tüm metin kodları (katalog denetimi). */
export function operatorScriptCodes(r: Pick<Rule, 'operatorScript'>): string[] {
  const s = scriptOf(r);
  return !s ? [] : typeof s === 'string' ? [s] : [s.elder, s.contact];
}

const ELDER = new Set<StepTarget>(['WATCH', 'ELDER_PHONE', 'VOICE_DEVICE']);
const CONTACT = new Set<StepTarget>(['CONTACT', 'NEIGHBOR']);

/**
 * Adımda okunacak metin: kişiye `elder` (düz kod da kişiye yazılmıştır), yakın ve komşuya `contact`; kural vermezse
 * adımın kendi metni. 112 ve anahtar sahibi her zaman kendi metnini korur.
 */
export function stepScript(rule: Rule | undefined, target: StepTarget, own: string): string {
  const s = scriptOf(rule);
  if (!s) return own;
  if (ELDER.has(target)) return typeof s === 'string' ? s : s.elder;
  if (CONTACT.has(target) && typeof s !== 'string') return s.contact;
  return own;
}

export const DEFAULT_P1_OFFLINE_SKIP_MIN = 45;
export const p1OfflineSkipMinOf = (pack: RulePack): number =>
  extras(pack).ladder?.p1OfflineSkipMin ?? DEFAULT_P1_OFFLINE_SKIP_MIN;

/** İl adı karşılaştırması: büyük/küçük harf, i/ı ve boşluk farkı önemsiz ("Istanbul" = "İSTANBUL"). */
const cityKey = (s: string) => s.trim().toLocaleLowerCase('tr-TR').replace(/ı/g, 'i').replace(/\s+/g, ' ');

/** Kişinin iline göre 112 bilgisi: merkez dışı mı, o ilin merkezinin doğrudan numarası. */
export function provinceOf(
  pack: RulePack,
  city: string | null,
): { outOfProvince: boolean; directNumber: string | null } {
  const { center, serviceProvinces = [], dispatchCenters = {} } = extras(pack);
  if (!city?.trim()) return { outOfProvince: false, directNumber: null };
  const key = cityKey(city);
  const same = (x: string) => cityKey(x) === key;
  return {
    outOfProvince: !!center?.city && !same(center.city) && !serviceProvinces.some(same),
    directNumber: Object.entries(dispatchCenters).find(([k]) => same(k))?.[1] ?? null,
  };
}
