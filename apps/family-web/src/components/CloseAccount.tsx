'use client';

import { useState } from 'react';

import { accountError } from '@/lib/account';
import { api } from '@/lib/api';
import { CLOSE_REASONS, type CloseReason } from '@/lib/flow';
import { t } from '@/lib/i18n';

/** Hesabı kapat: neden seçilir (vefatta aileye hiçbir hatırlatma gitmez), onaydan sonra kapatılır. */
export function CloseAccount({
  token,
  personId,
  onClosed,
  onUnauthorized,
}: {
  token: string;
  personId: string;
  onClosed: () => void;
  onUnauthorized: () => void;
}) {
  const [reason, setReason] = useState<CloseReason | ''>('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function close() {
    if (!reason || !window.confirm(t('F-WEB-CLOSE-CONFIRM'))) return;
    setBusy(true);
    setError(null);
    try {
      await api.terminate(token, personId, reason);
      onClosed();
    } catch (e) {
      const r = accountError(e, 'other');
      if (r.relogin) onUnauthorized();
      else setError(r.code);
    } finally {
      setBusy(false);
    }
  }

  return (
    <details>
      <summary>{t('F-WEB-CLOSE')}</summary>
      <p>{t('F-WEB-CLOSE-HINT')}</p>
      {error && (
        <p className="alert" role="alert">
          {t(error)}
        </p>
      )}
      <fieldset>
        <legend>{t('F-WEB-CLOSE-REASON')}</legend>
        {CLOSE_REASONS.map((x) => (
          <label className="check" key={x}>
            <input type="radio" name={`close-${personId}`} checked={reason === x} onChange={() => setReason(x)} />
            <span>{t(`F-WEB-CLOSE-${x}`)}</span>
          </label>
        ))}
      </fieldset>
      <div className="row">
        <button type="button" className="danger" disabled={busy || !reason} onClick={() => void close()}>
          {t('F-WEB-CLOSE')}
        </button>
      </div>
    </details>
  );
}
