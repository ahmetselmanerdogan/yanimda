'use client';

import { useSearchParams } from 'next/navigation';
import { useState } from 'react';

import { Notice } from '@/components/Notice';
import { api } from '@/lib/api';
import { t } from '@/lib/i18n';

/** Geliştirme: sahte sağlayıcının ödeme sayfası (PAYMENT_PROVIDER=fake). Gerçek tahsilat yok. */
export function FakeCheckout() {
  const ref = useSearchParams().get('ref') ?? '';
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const go = async (outcome: 'success' | 'fail') => {
    setBusy(true);
    try {
      window.location.assign((await api.fakePay(ref, outcome)).redirect);
    } catch {
      setError(true);
      setBusy(false);
    }
  };
  return (
    <div className="card narrow center">
      <h1>{t('F-WEB-FAKE-TITLE')}</h1>
      {error && (
        <Notice tone="warn" role="alert">
          {t('F-WEB-ERROR')}
        </Notice>
      )}
      <div className="actions">
        <button type="button" disabled={busy || !ref} onClick={() => go('success')}>
          {t('F-WEB-FAKE-PAY')}
        </button>
        <button type="button" className="secondary" disabled={busy || !ref} onClick={() => go('fail')}>
          {t('F-WEB-FAKE-FAIL')}
        </button>
      </div>
    </div>
  );
}
