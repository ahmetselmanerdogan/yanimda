import type { Metadata } from 'next';

import { t } from '@/lib/i18n';

import { Account } from './Account';

export const metadata: Metadata = { title: t('F-WEB-ACCOUNT-PAGE') };

export default function Hesap() {
  return <Account />;
}
