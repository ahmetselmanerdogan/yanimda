import { createHash } from 'node:crypto';

import { t } from '@yanimda/messages';

/**
 * T-107 yasal metinler: katalogdaki metnin sürümü ve sha256 özeti. Rıza ve sözleşme kayıtları (profile.consent) bu
 * ikiliyi taşır; metin değişirse özet değişir, sürüm unutulsa da hangi metnin onaylandığı bellidir.
 */
export interface LegalText {
  code: string;
  version: string;
  hash: string;
}
export interface LegalTexts {
  kvkkNotice: LegalText;
  explicitConsent: LegalText;
  precontract: LegalText;
  contract: LegalText;
  medical: LegalText;
}

export const DRAFT_VERSION = 'taslak-2026-11';
export const kvkkNoticeVersionOf = (env: NodeJS.ProcessEnv = process.env) => env.KVKK_NOTICE_VERSION || DRAFT_VERSION;
/** Ön bilgilendirme formu ve sözleşmenin sürümü. */
export const contractVersionOf = (env: NodeJS.ProcessEnv = process.env) => env.CONTRACT_TEXT_VERSION || DRAFT_VERSION;

export const textHash = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

export function legalTexts(
  env: NodeJS.ProcessEnv = process.env,
  kvkkVersion = kvkkNoticeVersionOf(env),
  text: (code: string) => string = t,
): LegalTexts {
  const contractVersion = contractVersionOf(env);
  const of = (code: string, version: string): LegalText => ({ code, version, hash: textHash(text(code)) });
  return {
    kvkkNotice: of('F-WEB-KVKK-BODY', kvkkVersion),
    explicitConsent: of('F-WEB-CONSENT-BODY', kvkkVersion),
    precontract: of('F-WEB-PRECONTRACT-BODY', contractVersion),
    contract: of('F-WEB-CONTRACT-BODY', contractVersion),
    medical: of('F-WEB-CONSENT-BODY', kvkkVersion),
  };
}
