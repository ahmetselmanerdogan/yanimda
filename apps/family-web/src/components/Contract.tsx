import type { ContractConsents, PlansResponse } from '@/lib/api';
import { legalPending, t } from '@/lib/i18n';

import { Check } from './Check';
import { Notice } from './Notice';

export interface ContractState {
  precontract: boolean;
  contract: boolean;
}
export const NO_CONTRACT: ContractState = { precontract: false, contract: false };

/** Onaylar tamsa ödeme isteğine giden özetler; eksikse null (düğme yine basılır, hata alanda gösterilir). */
export const contractConsents = (s: ContractState, legal: PlansResponse['legal']): ContractConsents | null =>
  s.precontract && s.contract ? { precontractHash: legal.precontract.hash, contractHash: legal.contract.hash } : null;

/** Ödemeden önce iki ayrı onay (mesafeli sözleşme): ön bilgilendirme formu ve sözleşme. */
export function Contract({
  id,
  value,
  invalid,
  onChange,
}: {
  id: string;
  value: ContractState;
  /** Eksik onayla ödeme denendi: işaretsiz kutular hatalı gösterilir. */
  invalid: boolean;
  onChange: (v: ContractState) => void;
}) {
  return (
    <>
      {legalPending('F-WEB-PRECONTRACT-BODY', 'F-WEB-CONTRACT-BODY') && (
        <Notice tone="warn">{t('F-WEB-LEGAL-PENDING')}</Notice>
      )}
      <Check
        id={`precontract${id}`}
        href="/on-bilgilendirme"
        linkCode="F-WEB-PRECONTRACT"
        textCode="F-WEB-PRECONTRACT-ACCEPT"
        checked={value.precontract}
        error={invalid && !value.precontract ? 'F-WEB-REQUIRED' : undefined}
        onChange={(precontract) => onChange({ ...value, precontract })}
      />
      <Check
        id={`contract${id}`}
        href="/sozlesme"
        linkCode="F-WEB-CONTRACT"
        textCode="F-WEB-CONTRACT-ACCEPT"
        checked={value.contract}
        error={invalid && !value.contract ? 'F-WEB-REQUIRED' : undefined}
        onChange={(contract) => onChange({ ...value, contract })}
      />
    </>
  );
}
