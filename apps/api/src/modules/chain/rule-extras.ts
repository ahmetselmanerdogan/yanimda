import type { StepTarget } from '@yanimda/contracts';

import type { Rule, RulePack } from '../event/rules.loader';

/**
 * T-105 kural paketinin zincir ve 112 için eklenen alanları (tr.yaml v11). Okuma burada toplanır: eski sürüm paket
 * (alan yok) ve iki `operatorScript` biçimi aynı işlevlerle karşılanır.
 */
export type OperatorScript = string | { elder: string; contact: string };

/** T-113 (docs/07 S3.7): açık P1/P2 olayda konumu tazeleme (LadderService.locate). */
export interface LocateParams {
  /** Konum bu kadar sn'den eskiyse istenir. */
  staleSec: number;
  /** İki istek arası en az (sn). */
  everySec: number;
  /** Kuyruğa girişten sonra en çok bu kadar dk istenir; 0 = kapalı. */
  maxMin: number;
}

interface PackExtras {
  ladder?: { p1OfflineSkipMin?: number; unclaimedP2Sec?: number; locate?: Partial<LocateParams> };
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

/** Üstlenilmeyen P2'de ikinci kademe amir uyarısı (O-P2-UNCLAIMED) ve yineleme aralığı (sn). */
export const DEFAULT_UNCLAIMED_P2_SEC = 300;
export const unclaimedP2SecOf = (pack: RulePack): number =>
  extras(pack).ladder?.unclaimedP2Sec ?? DEFAULT_UNCLAIMED_P2_SEC;

export const DEFAULT_LOCATE: LocateParams = { staleSec: 60, everySec: 60, maxMin: 15 };
export const locateOf = (pack: RulePack): LocateParams => ({ ...DEFAULT_LOCATE, ...extras(pack).ladder?.locate });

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
