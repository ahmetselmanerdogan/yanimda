import type { Metadata } from 'next';

import { LegalText } from '@/components/LegalText';
import { t } from '@/lib/i18n';

export const metadata: Metadata = { title: t('F-WEB-CONTRACT') };

export default function Sozlesme() {
  return <LegalText path="/sozlesme" titleCode="F-WEB-CONTRACT" bodyCode="F-WEB-CONTRACT-BODY" />;
}
