'use client';

import { useState } from 'react';

import { accountError } from '@/lib/account';
import { api } from '@/lib/api';
import { CLOSE_REASONS, type CloseReason } from '@/lib/flow';
import { t } from '@/lib/i18n';

import { useConfirm } from './Confirm';
import { Icon } from './Icon';
import { Notice } from './Notice';

/** Hesabı kapat: neden seçilir (vefatta aileye hiçbir hatırlatma gitmez), onaydan sonra kapatılır. */
export function CloseAccount({
  token,
  personId,
  name,
  onClosed,
  onUnauthorized,
}: {
  token: string;
  personId: string;
  name: string;
  onClosed: () => void;
  onUnauthorized: () => void;
}) {
  const [reason, setReason] = useState<CloseReason | ''>('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const { ask, dialog } = useConfirm();

  async function close() {
    if (!reason) return;
    const q = { subject: name, text: t('F-WEB-CLOSE-CONFIRM'), confirm: t('F-WEB-CLOSE'), danger: true };
    if (!(await ask(q))) return;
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
      <summary>
        {t('F-WEB-CLOSE')}
        <Icon name="chevron" />
      </summary>
      <p>{t('F-WEB-CLOSE-HINT')}</p>
      {error && (
        <Notice tone="warn" role="alert">
          {t(error)}
        </Notice>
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
      <div className="actions">
        <button type="button" className="danger" disabled={busy || !reason} onClick={() => void close()}>
          {t('F-WEB-CLOSE')}
        </button>
      </div>
      {dialog}
    </details>
  );
}
