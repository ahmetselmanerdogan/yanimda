import { HttpStatus } from '@nestjs/common';
import { t } from '@yanimda/messages';

import { fail } from '../../common/catalog-error';
import { contractVersionOf, kvkkNoticeVersionOf } from './legal-texts';
import { COUNTRIES, type Country, isCountry, PLANS } from './plans';

/**
 * T-107 canlı kapısı: üretimde yasal metin ya da fiyat taslaksa yeni müşteri alınmaz. Yalnız yeni kayıt, uygulamadan
 * kişi ekleme ve ödeme başlatma kapanır (503 F-ERR-SIGNUP-OFF); kayıtlı kişilerin koruması, sinyaller ve operatör
 * uçları etkilenmez. Ödeme yolu kapalı olduğu için deneme ve bekleme süreleri de kapı açılana kadar işlemez
 * (billing.service.ts `holdDeadlines`).
 */
export const LEGAL_BODY_CODES = [
  'F-WEB-KVKK-BODY',
  'F-WEB-CONSENT-BODY',
  'F-WEB-PRECONTRACT-BODY',
  'F-WEB-CONTRACT-BODY',
  'P-CONSENT-BODY', // telefondaki bilgilendirme ekranı
] as const;
const PLACEHOLDER = '[YER TUTUCU]';
const draft = (version: string) => version.startsWith('taslak-');

export interface GateInput {
  env?: NodeJS.ProcessEnv;
  kvkkNoticeVersion?: string;
  text?: (code: string) => string;
  plans?: readonly { placeholder: boolean }[];
}

/** Kapıyı kapatan nedenler (günlük ve test için); boşsa açık. Üretim dışında her zaman açık. */
export function launchBlockers(
  i: GateInput = {},
): ('KVKK_VERSION' | 'CONTRACT_VERSION' | 'LEGAL_TEXT' | 'PLAN_PRICE')[] {
  const env = i.env ?? process.env;
  if ((env.NODE_ENV ?? process.env.NODE_ENV) !== 'production') return [];
  const text = i.text ?? ((c: string) => t(c));
  return [
    ...(draft(i.kvkkNoticeVersion ?? kvkkNoticeVersionOf(env)) ? (['KVKK_VERSION'] as const) : []),
    ...(draft(contractVersionOf(env)) ? (['CONTRACT_VERSION'] as const) : []),
    ...(LEGAL_BODY_CODES.some((c) => text(c).includes(PLACEHOLDER)) ? (['LEGAL_TEXT'] as const) : []),
    ...((i.plans ?? PLANS).some((p) => p.placeholder) ? (['PLAN_PRICE'] as const) : []),
  ];
}

export function assertLaunchOpen(i: GateInput = {}): void {
  if (launchBlockers(i).length) throw fail(HttpStatus.SERVICE_UNAVAILABLE, 'F-ERR-SIGNUP-OFF');
}

/** Kayda açık ülkeler: `SIGNUP_COUNTRIES` (virgüllü; varsayılan TR). Tanınmayan kod yok sayılır. */
export function signupCountries(env: NodeJS.ProcessEnv = process.env): Country[] {
  const listed = (env.SIGNUP_COUNTRIES ?? '')
    .split(',')
    .map((s) => s.trim().toUpperCase())
    .filter(isCountry);
  return listed.length ? COUNTRIES.filter((c) => listed.includes(c)) : ['TR'];
}
