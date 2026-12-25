'use client';

import { type FormEvent, useState } from 'react';

import { Check } from '@/components/Check';
import { Field } from '@/components/Field';
import { Notice } from '@/components/Notice';
import { api, ApiError } from '@/lib/api';
import { errorCode, type FieldErrors, normalizePhone, validateAccount } from '@/lib/flow';
import { t } from '@/lib/i18n';
import { memberErrorCode, normalizeMemberCode } from '@/lib/members';
import { login } from '@/lib/oidc';
import { firstInvalid } from '@/lib/present';

const FIELDS = [
  ['firstName', 'F-WEB-FIRST-NAME', 'text', 'given-name'],
  ['lastName', 'F-WEB-LAST-NAME', 'text', 'family-name'],
  ['email', 'F-WEB-EMAIL', 'email', 'email'],
  ['phone', 'F-WEB-PHONE', 'tel', 'tel'],
] as const;

/** Hesabı olmayan davetli: hesap açılır ve kişiye "aile üyesi" olarak eklenir. Kişi, abonelik ve ödeme yok. */
export function MemberSignupForm() {
  const [code, setCode] = useState('');
  const [form, setForm] = useState({ firstName: '', lastName: '', email: '', phone: '' });
  const [kvkk, setKvkk] = useState(false);
  const [errors, setErrors] = useState<FieldErrors & { code?: string }>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    const normalized = normalizeMemberCode(code);
    const errs: FieldErrors & { code?: string } = validateAccount(form, 'TR');
    if (!normalized) errs.code = 'F-MEMBER-CODE-INVALID';
    if (!kvkk) errs.kvkkRead = 'F-WEB-REQUIRED';
    setErrors(errs);
    setError(null);
    const first = firstInvalid(errs, ['code', 'firstName', 'lastName', 'email', 'phone', 'kvkkRead']);
    if (!normalized || first) {
      document.getElementById(`signup-${first === 'kvkkRead' ? 'kvkk' : first}`)?.focus();
      return;
    }
    setBusy(true);
    try {
      const { kvkkNoticeVersion } = await api.plans('TR');
      await api.memberSignup({
        code: normalized,
        email: form.email.trim(),
        firstName: form.firstName.trim(),
        lastName: form.lastName.trim(),
        phone: normalizePhone(form.phone, 'TR'),
        kvkkVersion: kvkkNoticeVersion,
      });
      setDone(true);
    } catch (err) {
      // Davet kodu hataları kendi metniyle, kalanı kayıt akışıyla aynı (e-posta kayıtlı, kayıt kapalı …).
      const own = err instanceof ApiError && err.code?.startsWith('F-MEMBER-');
      setError(
        own
          ? memberErrorCode(err, 'accept')
          : err instanceof ApiError
            ? errorCode(err.status, 'signup', err.code)
            : 'F-WEB-ERROR',
      );
    } finally {
      setBusy(false);
    }
  }

  if (done)
    return (
      <>
        <Notice tone="ok" role="status">
          {t('F-WEB-MEMBERS-SIGNED-UP')}
        </Notice>
        <div className="actions">
          <button type="button" onClick={() => void login('/hesap')}>
            {t('F-WEB-LOGIN')}
          </button>
        </div>
      </>
    );

  return (
    <form onSubmit={(e) => void submit(e)} noValidate>
      {error && (
        <Notice tone="warn" role="alert">
          {t(error)}
        </Notice>
      )}
      <Field
        id="signup-code"
        className="code-input invite"
        label={t('F-WEB-MEMBERS-ACCEPT-CODE')}
        hint={t('F-WEB-MEMBERS-ACCEPT-HINT')}
        error={errors.code}
        type="text"
        autoCapitalize="characters"
        spellCheck={false}
        maxLength={20}
        value={code}
        onChange={(e) => setCode(e.target.value)}
      />
      {FIELDS.map(([k, label, type, autoComplete]) => (
        <Field
          key={k}
          id={`signup-${k}`}
          label={t(label)}
          type={type}
          autoComplete={autoComplete}
          value={form[k]}
          error={errors[k]}
          onChange={(e) => setForm((f) => ({ ...f, [k]: e.target.value }))}
        />
      ))}
      <Check
        id="signup-kvkk"
        href="/kvkk#aydinlatma"
        linkCode="F-WEB-KVKK-NOTICE"
        textCode="F-WEB-KVKK-READ"
        checked={kvkk}
        error={errors.kvkkRead}
        onChange={setKvkk}
      />
      <div className="actions">
        <button type="submit" disabled={busy}>
          {t('F-WEB-MEMBERS-SIGNUP')}
        </button>
      </div>
    </form>
  );
}
