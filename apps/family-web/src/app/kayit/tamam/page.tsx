import type { Metadata } from 'next';
import { Suspense } from 'react';

import { t } from '@/lib/i18n';

import { Done } from './Done';

export const metadata: Metadata = { title: t('F-WEB-DONE') };

export default function Tamam() {
  return (
    <Suspense>
      <Done />
    </Suspense>
  );
}
