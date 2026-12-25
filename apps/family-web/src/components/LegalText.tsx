import { legalPending, t } from '@/lib/i18n';

/** Tek yasal metin sayfası. Taslak uyarısı yalnız metin yer tutucuyken görünür. */
export function LegalText({ titleCode, bodyCode }: { titleCode: string; bodyCode: string }) {
  return (
    <>
      {legalPending(bodyCode) && <p className="alert">{t('F-WEB-LEGAL-PENDING')}</p>}
      <h1>{t(titleCode)}</h1>
      <p className="legal">{t(bodyCode)}</p>
    </>
  );
}
