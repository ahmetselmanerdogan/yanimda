'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';

import { Notice } from '@/components/Notice';
import { t } from '@/lib/i18n';
import { completeLogin, takeReturnPath } from '@/lib/oidc';

export function Callback() {
  const router = useRouter();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    // Ağ hatası / bozuk yanıt da (reddedilen söz) "giriş tamamlanamadı" gösterir; boş sayfada kalınmaz.
    void completeLogin(new URLSearchParams(window.location.search)).then(
      (ok) => (ok ? router.replace(takeReturnPath()) : setFailed(true)),
      () => setFailed(true),
    );
  }, [router]);
  return failed ? (
    <div className="narrow center">
      <Notice tone="warn" role="alert">
        <p>{t('F-WEB-ERROR')}</p>
        <Link href="/hesap" className="button secondary small">
          {t('F-WEB-MEMBERS-TO-ACCOUNT')}
        </Link>
      </Notice>
    </div>
  ) : null;
}
