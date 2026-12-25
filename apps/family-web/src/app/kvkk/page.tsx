import { KvkkContact } from '@/components/Support';
import { legalPending, t } from '@/lib/i18n';

/** KVKK aydınlatma ve açık rıza metinleri. Taslak uyarısı yalnız metin yer tutucuyken görünür. */
export default function Kvkk() {
  return (
    <>
      {legalPending('F-WEB-KVKK-BODY', 'F-WEB-CONSENT-BODY') && <p className="alert">{t('F-WEB-LEGAL-PENDING')}</p>}
      <h1 id="aydinlatma">{t('F-WEB-KVKK-NOTICE')}</h1>
      <p className="legal">{t('F-WEB-KVKK-BODY')}</p>
      <KvkkContact />
      <h2 id="acik-riza">{t('F-WEB-CONSENT-TEXT')}</h2>
      <p className="legal">{t('F-WEB-CONSENT-BODY')}</p>
    </>
  );
}
