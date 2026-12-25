import Link from 'next/link';
import type { ReactNode } from 'react';

import { legalPending, t } from '@/lib/i18n';

import { Notice } from './Notice';

const DOCS = [
  ['/kvkk', 'F-WEB-KVKK-NOTICE'],
  ['/on-bilgilendirme', 'F-WEB-PRECONTRACT'],
  ['/sozlesme', 'F-WEB-CONTRACT'],
] as const;

/** Yasal sayfaların ortak düzeni: üç belge arasında geçiş ve okuma sütunu. Taslak uyarısı yalnız metin yer tutucuyken. */
export function LegalPage({
  path,
  bodyCodes,
  children,
}: {
  path: (typeof DOCS)[number][0];
  bodyCodes: string[];
  children: ReactNode;
}) {
  return (
    <div className="split legal-page">
      <article className="card">
        {legalPending(...bodyCodes) && <Notice tone="warn">{t('F-WEB-LEGAL-PENDING')}</Notice>}
        {children}
      </article>
      <aside>
        <ul className="docs">
          {DOCS.map(([href, code]) => (
            <li key={href}>
              <Link href={href} aria-current={href === path ? 'page' : undefined}>
                {t(code)}
              </Link>
            </li>
          ))}
        </ul>
      </aside>
    </div>
  );
}

/** Tek yasal metin sayfası. */
export function LegalText({
  path,
  titleCode,
  bodyCode,
}: {
  path: (typeof DOCS)[number][0];
  titleCode: string;
  bodyCode: string;
}) {
  return (
    <LegalPage path={path} bodyCodes={[bodyCode]}>
      <h1>{t(titleCode)}</h1>
      <p className="legal">{t(bodyCode)}</p>
    </LegalPage>
  );
}
