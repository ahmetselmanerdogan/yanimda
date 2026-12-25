'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';

import { api, type Support } from '@/lib/api';
import { t } from '@/lib/i18n';

/** Destek ve satıcı bilgisi (GET /v1/public/support). Okunamazsa ya da tanımsızsa satır gösterilmez. */
function useSupport(): Support | null {
  const [info, setInfo] = useState<Support | null>(null);
  useEffect(() => {
    let live = true;
    api.support().then(
      (s) => live && setInfo(s),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, []);
  return info;
}

/** Her sayfanın alt bilgisi: destek, arayan numara, satıcı, yasal metinler. */
export function Footer() {
  const s = useSupport();
  return (
    <footer className="bottom">
      {(s?.phone || s?.email) && (
        <p>
          <strong>{t('F-WEB-SUPPORT')}</strong>
          {s.phone && (
            <>
              {' '}
              <a href={`tel:${s.phone.replace(/[^\d+]/g, '')}`}>{s.phone}</a>
            </>
          )}
          {s.email && (
            <>
              {' '}
              <a href={`mailto:${s.email}`}>{s.email}</a>
            </>
          )}
        </p>
      )}
      {s?.serviceNumber && <p>{t('F-WEB-SERVICE-NUMBER', { phone: s.serviceNumber })}</p>}
      {s?.seller && (
        <p>
          <strong>{t('F-WEB-SELLER')}</strong> {s.seller.name} · {s.seller.address} ·{' '}
          {t('F-WEB-SELLER-MERSIS', { mersis: s.seller.mersis })}
        </p>
      )}
      <nav aria-label={t('F-WEB-TITLE')}>
        <Link href="/kvkk">{t('F-WEB-KVKK-NOTICE')}</Link>
        <Link href="/on-bilgilendirme">{t('F-WEB-PRECONTRACT')}</Link>
        <Link href="/sozlesme">{t('F-WEB-CONTRACT')}</Link>
      </nav>
    </footer>
  );
}

/** KVKK sayfası: başvuru adresi. */
export function KvkkContact() {
  const s = useSupport();
  return s?.kvkkContact ? <p>{t('F-WEB-KVKK-CONTACT', { contact: s.kvkkContact })}</p> : null;
}
