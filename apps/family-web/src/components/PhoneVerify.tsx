'use client';

import { useState } from 'react';

import { accountError } from '@/lib/account';
import { api, ApiError } from '@/lib/api';
import { t } from '@/lib/i18n';

import { Field } from './Field';
import { Notice } from './Notice';

/** Hesap sayfasında "Telefonu doğrula": kayıtta doğrulanmayan numara ödemeden önce burada doğrulanır. */
export function PhoneVerify({
  token,
  personId,
  onVerified,
  onUnauthorized,
}: {
  token: string;
  personId: string;
  onVerified: () => void;
  onUnauthorized: () => void;
}) {
  const [sent, setSent] = useState(false);
  const [devCode, setDevCode] = useState<string | undefined>();
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function run(work: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (e) {
      // Başka sekmede doğrulanmış: adım tamam.
      if (e instanceof ApiError && e.code === 'F-ERR-PHONE-ALREADY-VERIFIED') return onVerified();
      const r = accountError(e, 'verify');
      if (r.relogin) onUnauthorized();
      else setError(r.code);
    } finally {
      setBusy(false);
    }
  }
  const send = () =>
    run(async () => {
      setDevCode((await api.sendPhoneCode(token, personId)).devCode);
      setSent(true);
    });
  const verify = () =>
    run(async () => {
      await api.verifyPersonPhone(token, personId, code);
      onVerified();
    });

  return (
    <section className="group" aria-labelledby={`phone-${personId}`}>
      <h3 id={`phone-${personId}`}>{t('F-WEB-PHONE-VERIFY-TITLE')}</h3>
      <p>{t('F-WEB-PHONE-VERIFY-HINT')}</p>
      {error && (
        <Notice tone="warn" role="alert">
          {t(error)}
        </Notice>
      )}
      {sent && (
        <>
          <p role="status">{t('F-WEB-PHONE-SENT')}</p>
          {devCode && <p className="muted">{t('F-WEB-DEV-CODE', { code: devCode })}</p>}
          <Field
            id={`phone-code-${personId}`}
            label={t('F-WEB-PHONE-CODE')}
            type="text"
            className="code-input"
            inputMode="numeric"
            autoComplete="one-time-code"
            maxLength={6}
            value={code}
            onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))}
          />
        </>
      )}
      <div className="actions">
        {sent && (
          <button type="button" disabled={busy || code.length !== 6} onClick={() => void verify()}>
            {t('F-WEB-PHONE-VERIFY')}
          </button>
        )}
        <button type="button" className={sent ? 'secondary' : undefined} disabled={busy} onClick={() => void send()}>
          {t(sent ? 'F-WEB-PHONE-RESEND' : 'F-WEB-PHONE-SEND')}
        </button>
      </div>
    </section>
  );
}
