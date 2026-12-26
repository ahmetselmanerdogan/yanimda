import type { Metadata } from 'next';

import { t } from '@/lib/i18n';

import { Accept } from './Accept';

export const metadata: Metadata = { title: t('F-WEB-MEMBERS-ACCEPT-TITLE') };

export default function Davet() {
  return <Accept />;
}
