import './globals.css';

import type { Metadata, Viewport } from 'next';
import Link from 'next/link';
import type { ReactNode } from 'react';

import { BrandMark, Icon } from '@/components/Icon';
import { Footer } from '@/components/Support';
import { t } from '@/lib/i18n';

import { themeCss } from './theme';

export const metadata: Metadata = {
  title: { default: t('F-WEB-TITLE'), template: `%s · ${t('F-UI-APP-TITLE')}` },
};
export const viewport: Viewport = { width: 'device-width', initialScale: 1 };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="tr">
      <head>
        <style>{themeCss()}</style>
      </head>
      <body>
        <header className="top">
          <div className="bar">
            <Link href="/kayit" className="brand">
              <BrandMark />
              {t('F-UI-APP-TITLE')}
            </Link>
            <Link href="/hesap" className="account-link">
              <Icon name="user" />
              {t('F-WEB-ACCOUNT-PAGE')}
            </Link>
          </div>
        </header>
        <main>{children}</main>
        <Footer />
      </body>
    </html>
  );
}
