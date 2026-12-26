import type { Metadata } from 'next';

import { t } from '@/lib/i18n';

import { OptOut } from './OptOut';

export const metadata: Metadata = { title: t('F-WEB-OPTOUT-TITLE'), robots: { index: false }, referrer: 'no-referrer' };

export default function Cikar() {
  return <OptOut />;
}
