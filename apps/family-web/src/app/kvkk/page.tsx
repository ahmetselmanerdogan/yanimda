import type { Metadata } from 'next';

import { LegalPage } from '@/components/LegalText';
import { KvkkContact } from '@/components/Support';
import { t } from '@/lib/i18n';

/** KVKK aydınlatma ve açık rıza metinleri. Taslak uyarısı yalnız metin yer tutucuyken görünür. */
export const metadata: Metadata = { title: t('F-WEB-KVKK-NOTICE') };

export default function Kvkk() {
  return (
    <LegalPage path="/kvkk" bodyCodes={['F-WEB-KVKK-BODY', 'F-WEB-CONSENT-BODY']}>
      <h1 id="aydinlatma">{t('F-WEB-KVKK-NOTICE')}</h1>
      <p className="legal">{t('F-WEB-KVKK-BODY')}</p>
      <KvkkContact />
      <h2 id="acik-riza">{t('F-WEB-CONSENT-TEXT')}</h2>
      <p className="legal">{t('F-WEB-CONSENT-BODY')}</p>
    </LegalPage>
  );
}
