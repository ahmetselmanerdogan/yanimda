'use client';

import { useRouter, useSearchParams } from 'next/navigation';
import { type FormEvent, useEffect, useRef, useState } from 'react';

import { Check } from '@/components/Check';
import { Contract, contractConsents, NO_CONTRACT } from '@/components/Contract';
import { Field } from '@/components/Field';
import { Icon } from '@/components/Icon';
import { Notice } from '@/components/Notice';
import { Includes, Limits, Price, Summary, SummaryStrip, Trial } from '@/components/Plan';
import { Steps } from '@/components/Steps';
import { api, ApiError, type Plan, type PlansResponse } from '@/lib/api';
import { openCheckout } from '@/lib/checkout';
import {
  type AccountForm,
  type Country,
  errorCode,
  type FieldErrors,
  normalizePhone,
  validateAccount,
  validateElder,
} from '@/lib/flow';
import { action, legalPending, t } from '@/lib/i18n';
import { login } from '@/lib/oidc';
import { firstInvalid, formatPhone, type Stage, stageProgress, validateBilling } from '@/lib/present';
import { loadSession, saveSession, type SignupSession } from '@/lib/session';

const emptyForm: AccountForm = {
  firstName: '',
  lastName: '',
  email: '',
  phone: '',
  elderName: '',
  elderFullName: '',
  city: '',
  district: '',
  line: '',
  kvkkRead: false,
  explicitConsent: false,
};

const ADDRESS_FIELDS = [
  ['city', 'F-WEB-ADDRESS-CITY'],
  ['district', 'F-WEB-ADDRESS-DISTRICT'],
  ['line', 'F-WEB-ADDRESS-LINE'],
] as const;

/** Ekran sırası: eksik gönderimde odak ilk hatalı alana gider. */
const ACCOUNT_ORDER = ['firstName', 'lastName', 'email', 'phone'] as const;
const ELDER_ORDER = ['elderName', 'elderFullName', 'city', 'district', 'line', 'kvkkRead', 'explicitConsent'] as const;
const focusField = (id: string | undefined) => {
  if (id) document.getElementById(id)?.focus();
};

const codeOf = (e: unknown, step: Parameters<typeof errorCode>[1]) =>
  e instanceof ApiError ? errorCode(e.status, step, e.code) : 'F-WEB-ERROR';

/**
 * C-01 web abonelik sihirbazı: (1) paket → (2) hesap → korunan kişi ve adresi →
 * telefon doğrulama → ödeme → (3) /kayit/tamam.
 * Parola burada sorulmaz: Keycloak e-postadaki bağlantıyla e-posta doğrulatıp parola belirletir.
 */
export function Wizard() {
  const router = useRouter();
  const params = useSearchParams();
  const [country, setCountry] = useState<Country>('TR');
  // Tek ülke açıkken seçim gösterilmez; liste ülke değişirken kaybolmasın diye ayrı tutulur.
  const [countries, setCountries] = useState<Country[]>([]);
  const [plans, setPlans] = useState<PlansResponse | null>(null);
  const [plansFailed, setPlansFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [chosen, setPlan] = useState<Plan | null>(null);
  const [stage, setStage] = useState<Stage>('plan');
  const [form, setForm] = useState<AccountForm>(emptyForm);
  const [errors, setErrors] = useState<FieldErrors>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [session, setSession] = useState<SignupSession | null>(null);
  const [code, setCode] = useState('');
  const [resent, setResent] = useState(false);
  const [devCode, setDevCode] = useState<string | undefined>();
  const [billing, setBilling] = useState({ city: '', address: '' });
  const [contract, setContract] = useState(NO_CONTRACT);
  const [contractInvalid, setContractInvalid] = useState(false);
  const [billingErrors, setBillingErrors] = useState<ReturnType<typeof validateBilling>>({});
  const checkoutRef = useRef<HTMLDivElement>(null);
  // WCAG 2.4.3: adım değişince odak yeni adımın başlığına (ekran okuyucu yeni adımı okur, Tab baştan başlar).
  const headingRef = useRef<HTMLHeadingElement>(null);
  const shownStage = useRef(stage);
  useEffect(() => {
    if (shownStage.current === stage) return; // ilk açılış: odak sayfanın doğal sırasında kalır
    shownStage.current = stage;
    headingRef.current?.focus();
  }, [stage]);

  // Ödeme sayfasından dönüş (iptal / hata): oturum varsa doğrudan ödeme adımı.
  useEffect(() => {
    const s = loadSession();
    if (s && params.get('sub') === s.subscriptionId) {
      setSession(s);
      setCountry(s.country);
      setStage(s.phoneVerified ? 'payment' : 'phone');
      if (params.get('hata')) setError('F-WEB-PAY-FAILED');
    }
  }, [params]);

  useEffect(() => {
    let live = true;
    setPlans(null);
    setPlansFailed(false);
    api
      .plans(country)
      .then((p) => {
        if (!live) return;
        setPlans(p);
        setCountries(p.countries);
      })
      .catch(() => live && setPlansFailed(true));
    return () => {
      live = false;
    };
  }, [country, attempt]);

  // Ödeme sayfasından dönüşte seçim oturumdaki paket kodundan bulunur.
  const plan = chosen ?? plans?.plans.find((p) => p.code === session?.plan) ?? null;

  const set = <K extends keyof AccountForm>(k: K, v: AccountForm[K]) => {
    setForm((f) => ({ ...f, [k]: v }));
    setErrors((e) => ({ ...e, [k]: undefined })); // düzeltilen alanın hatası kalmaz
  };

  function submitAccount(e: FormEvent) {
    e.preventDefault();
    const errs = validateAccount(form, country);
    setErrors(errs);
    setError(null);
    if (Object.keys(errs).length) focusField(firstInvalid(errs, ACCOUNT_ORDER));
    else setStage('elder');
  }

  async function submitElder(e: FormEvent) {
    e.preventDefault();
    const errs = validateElder(form);
    setErrors(errs);
    if (Object.keys(errs).length) return focusField(firstInvalid(errs, ELDER_ORDER));
    if (!plan || !plans) return;
    setBusy(true);
    setError(null);
    try {
      const r = await api.signup({
        plan: plan.code,
        country,
        account: {
          firstName: form.firstName.trim(),
          lastName: form.lastName.trim(),
          email: form.email.trim(),
          phone: normalizePhone(form.phone, country),
        },
        protectedPerson: {
          displayName: form.elderName.trim(),
          fullName: form.elderFullName.trim(),
          address: { line: form.line.trim(), district: form.district.trim(), city: form.city.trim() },
        },
        consents: { kvkkNoticeVersion: plans.kvkkNoticeVersion, explicitConsent: form.explicitConsent },
      });
      const s: SignupSession = {
        subscriptionId: r.subscriptionId,
        protectedPersonId: r.protectedPersonId,
        token: r.signupToken,
        trialEndsAt: r.trialEndsAt,
        country,
        phoneVerified: false,
        phoneLater: r.phoneVerification === 'UNAVAILABLE',
        plan: plan.code,
      };
      saveSession(s);
      setSession(s);
      // Koda bakmak için SMS'e geçince tarayıcı sekmeyi yeniden yükleyebilir: adres oturumu geri getirir.
      window.history.replaceState(null, '', `/kayit?sub=${s.subscriptionId}`);
      setDevCode(r.devCode);
      // Fatura adresi çoğunlukla aynı: ön doldurulur, değiştirilebilir.
      setBilling({ city: form.city.trim(), address: `${form.line.trim()} ${form.district.trim()}`.slice(0, 200) });
      setStage('phone');
    } catch (err) {
      const c = codeOf(err, 'signup');
      setError(c);
      if (c === 'F-WEB-ERROR-EMAIL-TAKEN') setStage('account'); // e-posta önceki adımda düzeltilir
    } finally {
      setBusy(false);
    }
  }

  async function verify(e: FormEvent) {
    e.preventDefault();
    if (!session) return;
    setBusy(true);
    setError(null);
    try {
      await api.verifyPhone(session.subscriptionId, session.token, code.trim());
      const s = { ...session, phoneVerified: true };
      saveSession(s);
      setSession(s);
      setStage('payment');
    } catch (err) {
      setError(codeOf(err, 'verify'));
    } finally {
      setBusy(false);
    }
  }

  async function resend() {
    if (!session) return;
    setError(null);
    setResent(false);
    setBusy(true);
    try {
      setDevCode((await api.resendCode(session.subscriptionId, session.token)).devCode);
      const s = { ...session, phoneLater: false };
      saveSession(s);
      setSession(s);
      setResent(true);
    } catch (err) {
      setError(codeOf(err, 'other'));
    } finally {
      setBusy(false);
    }
  }

  async function pay(e: FormEvent) {
    e.preventDefault();
    if (!session || !plans) return;
    const consents = contractConsents(contract, plans.legal);
    const billingErrs = session.country === 'TR' ? validateBilling(billing) : {};
    setContractInvalid(!consents);
    setBillingErrors(billingErrs);
    const first =
      firstInvalid(billingErrs, ['city', 'address']) ?? (!contract.precontract ? 'precontract' : 'contract');
    if (!consents || Object.keys(billingErrs).length) return focusField(first);
    setBusy(true);
    setError(null);
    try {
      const s = await api.checkout(
        session.subscriptionId,
        session.token,
        consents,
        session.country === 'TR' ? { city: billing.city.trim(), address: billing.address.trim() } : undefined,
      );
      openCheckout(s, checkoutRef.current);
      if (s.kind === 'embed') setBusy(false);
    } catch (err) {
      const c = codeOf(err, 'checkout');
      setError(c);
      if (c === 'F-ERR-PHONE-NOT-VERIFIED') setStage('phone');
      setBusy(false);
    }
  }

  const toDone = () => session && router.push(`/kayit/tamam?sub=${session.subscriptionId}`);

  const { step, part } = stageProgress(stage);
  const phone = formatPhone(normalizePhone(form.phone, country));

  return (
    <>
      <h1 className={stage === 'plan' ? undefined : 'quiet'}>{t('F-WEB-TITLE')}</h1>
      <Steps current={step} part={part} />
      {stage === 'plan' && (
        <div className="split">
          <section aria-labelledby="plan-h" aria-busy={!plans && !plansFailed}>
            <h2 id="plan-h" tabIndex={-1} ref={headingRef}>
              {t('F-WEB-STEP-1')}
            </h2>
            {plansFailed && (
              <Notice tone="warn" role="alert">
                <p>{t('F-WEB-ERROR')}</p>
                <button type="button" className="secondary small" onClick={() => setAttempt((n) => n + 1)}>
                  {action('F-UI-ERROR')}
                </button>
              </Notice>
            )}
            {countries.length > 1 && (
              <div className="field">
                <label htmlFor="country">{t('F-WEB-COUNTRY')}</label>
                <select id="country" value={country} onChange={(e) => setCountry(e.target.value as Country)}>
                  {countries.map((c) => (
                    <option value={c} key={c}>
                      {t(`F-WEB-COUNTRY-${c}`)}
                    </option>
                  ))}
                </select>
              </div>
            )}
            {!plans && !plansFailed && (
              <div className="plans" aria-hidden="true">
                <div className="card placeholder" />
                <div className="card placeholder" />
              </div>
            )}
            {plans && (
              <>
                <div className="plans">
                  {plans.plans.map((p) => (
                    <div className="card plan" key={p.code}>
                      <h3 id={`plan-${p.code}`}>{t(p.nameCode)}</h3>
                      <Price plan={p} large />
                      <button
                        type="button"
                        aria-describedby={`plan-${p.code}`}
                        onClick={() => {
                          setPlan(p);
                          setStage('account');
                        }}
                      >
                        {t('F-WEB-CHOOSE')}
                      </button>
                    </div>
                  ))}
                </div>
                <Trial days={plans.trialDays} />
                {plans.plans.some((p) => p.placeholder) && <p className="muted">{t('F-WEB-PRICE-PLACEHOLDER')}</p>}
              </>
            )}
          </section>
          <aside className="card">
            <Includes />
            <Limits id="plan-limits-h" />
          </aside>
        </div>
      )}

      {stage !== 'plan' && (
        <div className={plan ? 'split' : 'narrow'}>
          <div>
            {plan && <SummaryStrip plan={plan} />}
            {error && (
              <Notice tone="warn" role="alert">
                <p>{t(error)}</p>
                {error === 'F-WEB-ERROR-EMAIL-TAKEN' && (
                  <button type="button" className="secondary small" onClick={() => void login()}>
                    {t('F-WEB-LOGIN')}
                  </button>
                )}
              </Notice>
            )}

            {stage === 'account' && plan && (
              <form className="card" onSubmit={submitAccount} noValidate aria-labelledby="acc-h">
                <h2 id="acc-h" tabIndex={-1} ref={headingRef}>
                  {t('F-WEB-ACCOUNT')}
                </h2>
                <div className="pair">
                  <Field
                    id="firstName"
                    label={t('F-WEB-FIRST-NAME')}
                    autoComplete="given-name"
                    value={form.firstName}
                    error={errors.firstName}
                    onChange={(e) => set('firstName', e.target.value)}
                    type="text"
                  />
                  <Field
                    id="lastName"
                    label={t('F-WEB-LAST-NAME')}
                    autoComplete="family-name"
                    value={form.lastName}
                    error={errors.lastName}
                    onChange={(e) => set('lastName', e.target.value)}
                    type="text"
                  />
                </div>
                <Field
                  id="email"
                  label={t('F-WEB-EMAIL')}
                  type="email"
                  autoComplete="email"
                  autoCapitalize="none"
                  value={form.email}
                  error={errors.email}
                  onChange={(e) => set('email', e.target.value)}
                />
                <Field
                  id="phone"
                  label={t('F-WEB-PHONE')}
                  type="tel"
                  autoComplete="tel"
                  hint={t('F-WEB-PHONE-HINT')}
                  value={form.phone}
                  error={errors.phone}
                  onChange={(e) => set('phone', e.target.value)}
                />
                <div className="actions">
                  <button type="submit">{t('F-WEB-CONTINUE')}</button>
                  <button type="button" className="secondary" onClick={() => setStage('plan')}>
                    {t('F-WEB-BACK')}
                  </button>
                </div>
              </form>
            )}

            {stage === 'elder' && plan && (
              <form className="card" onSubmit={submitElder} noValidate aria-labelledby="elder-h">
                <h2 id="elder-h" tabIndex={-1} ref={headingRef}>
                  {t('F-WEB-ELDER')}
                </h2>
                {/* Tarayıcı burada formu dolduranın değil korunan kişinin bilgisini önermeli: öneri kapalı. */}
                <Field
                  id="elderName"
                  label={t('F-WEB-ELDER-NAME')}
                  type="text"
                  autoComplete="off"
                  value={form.elderName}
                  error={errors.elderName}
                  onChange={(e) => set('elderName', e.target.value)}
                />
                <Field
                  id="elderFullName"
                  label={t('F-WEB-ELDER-FULL-NAME')}
                  type="text"
                  autoComplete="off"
                  value={form.elderFullName}
                  error={errors.elderFullName}
                  onChange={(e) => set('elderFullName', e.target.value)}
                />
                <div className="group">
                  <h3>{t('F-WEB-ADDRESS')}</h3>
                  <p className="hint">{t('F-WEB-ADDRESS-HINT')}</p>
                  <div className="pair address">
                    {ADDRESS_FIELDS.map(([k, label]) => (
                      <Field
                        key={k}
                        id={k}
                        label={t(label)}
                        type="text"
                        autoComplete="off"
                        value={form[k]}
                        error={errors[k]}
                        onChange={(e) => set(k, e.target.value)}
                      />
                    ))}
                  </div>
                </div>
                <Limits id="limits-h" />
                {legalPending('F-WEB-KVKK-BODY', 'F-WEB-CONSENT-BODY') && (
                  <Notice tone="warn">{t('F-WEB-LEGAL-PENDING')}</Notice>
                )}
                <Check
                  id="kvkkRead"
                  href="/kvkk#aydinlatma"
                  linkCode="F-WEB-KVKK-NOTICE"
                  textCode="F-WEB-KVKK-READ"
                  checked={form.kvkkRead}
                  error={errors.kvkkRead}
                  onChange={(v) => set('kvkkRead', v)}
                />
                <Check
                  id="explicitConsent"
                  href="/kvkk#acik-riza"
                  linkCode="F-WEB-CONSENT-TEXT"
                  textCode="F-WEB-CONSENT"
                  checked={form.explicitConsent}
                  error={errors.explicitConsent}
                  onChange={(v) => set('explicitConsent', v)}
                />
                <div className="actions">
                  <button type="submit" disabled={busy}>
                    {t('F-WEB-CREATE-ACCOUNT')}
                  </button>
                  <button type="button" className="secondary" onClick={() => setStage('account')}>
                    {t('F-WEB-BACK')}
                  </button>
                </div>
              </form>
            )}

            {stage === 'phone' && session && (
              <form className="card" onSubmit={verify} aria-labelledby="ph-h">
                <h2 id="ph-h" tabIndex={-1} ref={headingRef}>
                  {t('F-WEB-PHONE')}
                </h2>
                {session.phoneLater ? (
                  <Notice tone="warn">{t('F-WEB-PHONE-LATER')}</Notice>
                ) : (
                  <>
                    <p role="status">{phone ? t('F-WEB-PHONE-CODE-SENT', { phone }) : t('F-WEB-PHONE-SENT')}</p>
                    {resent && (
                      <Notice tone="ok" role="status">
                        {t('F-WEB-PHONE-SENT')}
                      </Notice>
                    )}
                    {devCode && <p className="muted">{t('F-WEB-DEV-CODE', { code: devCode })}</p>}
                    <Field
                      id="code"
                      label={t('F-WEB-PHONE-CODE')}
                      className="code-input"
                      inputMode="numeric"
                      autoComplete="one-time-code"
                      pattern="\d{6}"
                      maxLength={6}
                      type="text"
                      value={code}
                      onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))}
                    />
                  </>
                )}
                <div className="actions">
                  {session.phoneLater ? (
                    <button type="button" onClick={toDone}>
                      {t('F-WEB-CONTINUE')}
                    </button>
                  ) : (
                    <button type="submit" disabled={busy || code.length !== 6}>
                      {t('F-WEB-PHONE-VERIFY')}
                    </button>
                  )}
                  <button type="button" className="secondary" disabled={busy} onClick={() => void resend()}>
                    {t('F-WEB-PHONE-RESEND')}
                  </button>
                </div>
                <Notice tone="info" icon="mail">
                  {t('F-WEB-EMAIL-SENT')}
                </Notice>
              </form>
            )}

            {stage === 'payment' && session && (
              <form className="card" onSubmit={pay} aria-labelledby="pay-h">
                <h2 id="pay-h" tabIndex={-1} ref={headingRef}>
                  {t('F-WEB-STEP-2')}
                </h2>
                <Notice tone="ok">{t('F-WEB-PHONE-OK')}</Notice>
                {session.country === 'TR' && (
                  <div className="group">
                    <h3>{t('F-WEB-BILLING')}</h3>
                    <Field
                      id="city"
                      label={t('F-WEB-BILLING-CITY')}
                      type="text"
                      autoComplete="address-level1"
                      value={billing.city}
                      error={billingErrors.city}
                      onChange={(e) => {
                        setBilling((b) => ({ ...b, city: e.target.value }));
                        setBillingErrors((x) => ({ ...x, city: undefined }));
                      }}
                    />
                    <Field
                      id="address"
                      label={t('F-WEB-BILLING-ADDRESS')}
                      type="text"
                      autoComplete="street-address"
                      value={billing.address}
                      error={billingErrors.address}
                      onChange={(e) => {
                        setBilling((b) => ({ ...b, address: e.target.value }));
                        setBillingErrors((x) => ({ ...x, address: undefined }));
                      }}
                    />
                  </div>
                )}
                <div className="group">
                  <Contract id="" value={contract} invalid={contractInvalid} onChange={setContract} />
                </div>
                <div className="actions stacked">
                  <button type="submit" disabled={busy || !plans}>
                    {t('F-WEB-PAY-CONFIRM')}
                  </button>
                  <button type="button" className="secondary" onClick={toDone}>
                    {t('F-WEB-PAY-LATER')}
                  </button>
                </div>
                <p className="secure">
                  <Icon name="lock" size={20} />
                  <span>{t('F-WEB-PAY-SECURE')}</span>
                </p>
                {/* iyzico Checkout Form buraya yerleşir */}
                <div id="iyzipay-checkout-form" className="responsive" ref={checkoutRef} />
              </form>
            )}
          </div>
          {plan && plans && (
            <aside className="wide-only">
              <Summary plan={plan} trialDays={plans.trialDays} />
            </aside>
          )}
        </div>
      )}
    </>
  );
}
