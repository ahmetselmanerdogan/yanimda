'use client';

import { useEffect, useState } from 'react';

import { Notice } from '@/components/Notice';
import { api, ApiError } from '@/lib/api';
import { errorCode } from '@/lib/flow';
import { t } from '@/lib/i18n';

/**
 * T-107 SMS'teki "Bilgi ve çıkış" bağlantısı: aranacak kişi kendini listeden çıkarır (giriş yok). Kod adresin `#k=`
 * parçasında: sunucuya, erişim günlüğüne ve yönlendirene gitmez. Açılış hiçbir şeyi değiştirmez — bağlantıyı önizleyen
 * uygulamalar kişiyi listeden çıkarmasın — işlem yalnız düğmeyle yapılır.
 */
export function OptOut() {
  const [code, setCode] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const k = new URLSearchParams(window.location.hash.slice(1)).get('k');
    setCode(k);
    if (!k) setError('F-ERR-OPTOUT-INVALID');
  }, []);

  async function submit() {
    if (!code) return;
    setBusy(true);
    setError(null);
    try {
      await api.optOut(code);
      setDone(true);
    } catch (e) {
      setError(e instanceof ApiError ? errorCode(e.status, 'other', e.code) : 'F-WEB-ERROR');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="card narrow center">
      <h1>{t('F-WEB-OPTOUT-TITLE')}</h1>
      {error && (
        <Notice tone="warn" role="alert">
          {t(error)}
        </Notice>
      )}
      {done && (
        <Notice tone="ok" role="status">
          {t('F-WEB-OPTOUT-DONE')}
        </Notice>
      )}
      {/* Kodsuz bağlantıda yapılacak iş yok: basılamayan düğme gösterilmez. */}
      {!done && code && (
        <>
          <p>{t('F-WEB-OPTOUT-HINT')}</p>
          <div className="actions">
            <button type="button" disabled={busy} onClick={() => void submit()}>
              {t('F-WEB-OPTOUT')}
            </button>
          </div>
        </>
      )}
    </div>
  );
}
