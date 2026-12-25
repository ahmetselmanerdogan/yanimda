'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';

import { api, type Support } from '@/lib/api';
import { t } from '@/lib/i18n';
import { formatPhone } from '@/lib/present';

import { Icon } from './Icon';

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
      <div className="bar">
        {(s?.phone || s?.email || s?.serviceNumber) && (
          <div className="support">
            {(s.phone || s.email) && <strong>{t('F-WEB-SUPPORT')}</strong>}
            {s.phone && (
              <a href={`tel:${s.phone.replace(/[^\d+]/g, '')}`}>
                <Icon name="phone" size={20} />
                {formatPhone(s.phone)}
              </a>
            )}
            {s.email && (
              <a href={`mailto:${s.email}`}>
                <Icon name="mail" size={20} />
                {s.email}
              </a>
            )}
            {s.serviceNumber && <p>{t('F-WEB-SERVICE-NUMBER', { phone: formatPhone(s.serviceNumber) })}</p>}
          </div>
        )}
        <nav aria-label={t('F-WEB-TITLE')}>
          <Link href="/kvkk">{t('F-WEB-KVKK-NOTICE')}</Link>
          <Link href="/on-bilgilendirme">{t('F-WEB-PRECONTRACT')}</Link>
          <Link href="/sozlesme">{t('F-WEB-CONTRACT')}</Link>
        </nav>
        {s?.seller && (
          <p className="seller">
            <strong>{t('F-WEB-SELLER')}</strong> {s.seller.name} · {s.seller.address} ·{' '}
            {t('F-WEB-SELLER-MERSIS', { mersis: s.seller.mersis })}
          </p>
        )}
      </div>
    </footer>
  );
}

/** KVKK sayfası: başvuru adresi. */
export function KvkkContact() {
  const s = useSupport();
  return s?.kvkkContact ? <p>{t('F-WEB-KVKK-CONTACT', { contact: s.kvkkContact })}</p> : null;
}
