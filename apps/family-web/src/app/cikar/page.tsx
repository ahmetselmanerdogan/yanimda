import type { Metadata } from 'next';

import { OptOut } from './OptOut';

export const metadata: Metadata = { robots: { index: false }, referrer: 'no-referrer' };

export default function Cikar() {
  return <OptOut />;
}
