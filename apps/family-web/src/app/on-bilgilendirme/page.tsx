import type { Metadata } from 'next';

import { LegalText } from '@/components/LegalText';
import { t } from '@/lib/i18n';

export const metadata: Metadata = { title: t('F-WEB-PRECONTRACT') };

export default function OnBilgilendirme() {
  return <LegalText path="/on-bilgilendirme" titleCode="F-WEB-PRECONTRACT" bodyCode="F-WEB-PRECONTRACT-BODY" />;
}
