'use client';

import Link from 'next/link';
import { type FormEvent, useEffect, useState } from 'react';

import { Check } from '@/components/Check';
import { Field } from '@/components/Field';
import { Notice } from '@/components/Notice';
import { api, ApiError } from '@/lib/api';
import { t } from '@/lib/i18n';
import { memberErrorCode, normalizeMemberCode } from '@/lib/members';
import { freshToken, login } from '@/lib/oidc';

import { MemberSignupForm } from './MemberSignupForm';

/** T-040 aile davetini kabul (C-02): hesap sahibinin ilettiği kodu giren aile hesabı "Aile üyesi" olur. */
export function Accept() {
  const [token, setToken] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  const [noAccount, setNoAccount] = useState(false);
  const [code, setCode] = useState('');
  const [name, setName] = useState('');
  const [kvkk, setKvkk] = useState(false);
  const [kvkkMissing, setKvkkMissing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void freshToken().then((at) => {
      setToken(at);
      setReady(true);
    });
  }, []);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!token) return;
    const normalized = normalizeMemberCode(code);
    if (!normalized) {
      setError('F-MEMBER-CODE-INVALID');
      return;
    }
    setKvkkMissing(!kvkk);
    setError(null);
    if (!kvkk) return;
    setBusy(true);
    try {
      const { kvkkNoticeVersion } = await api.plans('TR');
      await api.acceptMemberInvite(token, {
        code: normalized,
        kvkkVersion: kvkkNoticeVersion,
        ...(name.trim() ? { displayName: name.trim() } : {}),
      });
      setDone(true);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) setToken(null);
      else setError(memberErrorCode(err, 'accept'));
    } finally {
      setBusy(false);
    }
  }

  if (!ready)
    return (
      <div className="card narrow center">
        <h1>{t('F-WEB-MEMBERS-ACCEPT-TITLE')}</h1>
      </div>
    );

  if (!token)
    return (
      <div className="card narrow center">
        <h1>{t('F-WEB-MEMBERS-ACCEPT-TITLE')}</h1>
        {noAccount ? (
          <MemberSignupForm />
        ) : (
          <div className="actions stacked">
            <button type="button" onClick={() => void login('/hesap/davet')}>
              {t('F-WEB-LOGIN')}
            </button>
            <button type="button" className="secondary" onClick={() => setNoAccount(true)}>
              {t('F-WEB-MEMBERS-NO-ACCOUNT')}
            </button>
          </div>
        )}
      </div>
    );

  if (done)
    return (
      <div className="card narrow center">
        <h1>{t('F-WEB-MEMBERS-ACCEPT-TITLE')}</h1>
        <Notice tone="ok" role="status">
          {t('F-WEB-MEMBERS-ACCEPTED')}
        </Notice>
        <div className="actions">
          <Link href="/hesap" className="button">
            {t('F-WEB-MEMBERS-TO-ACCOUNT')}
          </Link>
        </div>
      </div>
    );

  return (
    <div className="card narrow center">
      <h1>{t('F-WEB-MEMBERS-ACCEPT-TITLE')}</h1>
      <form onSubmit={(e) => void submit(e)} noValidate>
        {/* Koddan kaynaklanmayan hata (bağlantı, çok deneme) koda yazılmaz: aile kodu yeniden istemesin. */}
        {error && !/^F-MEMBER-CODE/.test(error) && (
          <Notice tone="warn" role="alert">
            {t(error)}
          </Notice>
        )}
        <Field
          id="member-code"
          className="code-input invite"
          label={t('F-WEB-MEMBERS-ACCEPT-CODE')}
          hint={t('F-WEB-MEMBERS-ACCEPT-HINT')}
          error={error && /^F-MEMBER-CODE/.test(error) ? error : undefined}
          type="text"
          autoComplete="one-time-code"
          autoCapitalize="characters"
          spellCheck={false}
          maxLength={20}
          value={code}
          onChange={(e) => setCode(e.target.value)}
        />
        <Field
          id="member-name"
          label={t('F-WEB-MEMBERS-NAME')}
          type="text"
          autoComplete="name"
          maxLength={100}
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
        <Check
          id="member-kvkk"
          href="/kvkk#aydinlatma"
          linkCode="F-WEB-KVKK-NOTICE"
          textCode="F-WEB-KVKK-READ"
          checked={kvkk}
          error={kvkkMissing && !kvkk ? 'F-WEB-REQUIRED' : undefined}
          onChange={setKvkk}
        />
        <div className="actions">
          <button type="submit" disabled={busy}>
            {t('F-WEB-MEMBERS-ACCEPT')}
          </button>
          <Link href="/hesap" className="button secondary">
            {t('F-WEB-MEMBERS-TO-ACCOUNT')}
          </Link>
        </div>
      </form>
    </div>
  );
}
