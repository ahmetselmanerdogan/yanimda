'use client';

import Link from 'next/link';
import { useCallback, useEffect, useRef, useState } from 'react';

import { CloseAccount } from '@/components/CloseAccount';
import { useConfirm } from '@/components/Confirm';
import { Contract, contractConsents, type ContractState, NO_CONTRACT } from '@/components/Contract';
import { Field } from '@/components/Field';
import { Icon } from '@/components/Icon';
import { Members } from '@/components/Members';
import { Notice } from '@/components/Notice';
import { PhoneVerify } from '@/components/PhoneVerify';
import { accountError, type Billing, billingPayload, EMPTY_BILLING, subscriptionOrNull } from '@/lib/account';
import { api, ApiError } from '@/lib/api';
import { openCheckout, reveal } from '@/lib/checkout';
import { dataExportError, exportBlob, saveBlob } from '@/lib/data-export';
import {
  cancellable,
  cancelNotice,
  cancelQuestion,
  closedLine,
  closeUndoable,
  needsPayment,
  planLines,
  restartable,
  restartHint,
  statusLine,
  type SubscriptionView,
} from '@/lib/flow';
import { action, t } from '@/lib/i18n';
import type { MemberRole } from '@/lib/members';
import { freshToken, login, logout, personParam } from '@/lib/oidc';
import { firstInvalid, splitLabel, statusTone, validateBilling } from '@/lib/present';

interface Item {
  personId: string;
  name: string;
  owner: boolean;
  myRole: MemberRole | null;
  sub: SubscriptionView | null;
}

/**
 * "Aboneliğim": durum, paket ve tarihler, tek tık iptal (ödenmiş dönemde koruma dönem sonuna kadar sürer) ve geri alma,
 * telefonu doğrula, ödemeyi tamamla, yeniden başlat, hesabı kapat; kişi başına "Aile üyeleri" (T-040).
 * Giriş: consumers realm PKCE. `?kisi=<uuid>` (uygulama ve bildirim bağlantısı) o kişinin kartını öne alır.
 */
export function Account() {
  const [token, setToken] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  const [items, setItems] = useState<Item[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [notice, setNotice] = useState<{ code: string; vars?: Record<string, string> } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  // Fatura bilgisi kişi kartı başına (iki kişinin ödemesi aynı alanları paylaşmaz).
  const [billing, setBilling] = useState<Record<string, Billing>>({});
  const editBilling = (personId: string, k: keyof Billing, v: string) =>
    setBilling((b) => ({ ...b, [personId]: { ...(b[personId] ?? EMPTY_BILLING), [k]: v } }));
  const [contract, setContract] = useState<Record<string, ContractState>>({});
  // Eksik onayla ödeme denenen ve telefonu doğrulanmamış (409) kişi kartı.
  const [contractInvalid, setContractInvalid] = useState<string | null>(null);
  const [billingInvalid, setBillingInvalid] = useState<string | null>(null);
  const [phoneFor, setPhoneFor] = useState<string | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const { ask, dialog } = useConfirm();
  // Düğmeler sayfanın altında, sonuç üstte: sonuç görünür ve odaklanır (basılan düğme çoğu zaman kalkar).
  const message = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // Telefon doğrulaması istenince adım kartın içinde açılır, sayfa oradan ayrılmaz.
    if (notice || (error && error !== 'F-ERR-PHONE-NOT-VERIFIED')) reveal(message.current);
  }, [error, notice]);

  const load = useCallback(async (at: string) => {
    setLoadFailed(false);
    try {
      const persons = await api.persons(at);
      const first = personParam(window.location.search);
      persons.items.sort((a, b) => Number(b.id === first) - Number(a.id === first));
      setItems(
        await Promise.all(
          persons.items.map(async (p) => ({
            personId: p.id,
            name: p.displayName,
            owner: p.myRole === 'OWNER',
            myRole: p.myRole === 'OWNER' || p.myRole === 'MEMBER' ? p.myRole : null,
            sub: await subscriptionOrNull(api.subscription(at, p.id)),
          })),
        ),
      );
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) setToken(null);
      else {
        setError('F-WEB-ERROR');
        setLoadFailed(true);
      }
    }
  }, []);

  useEffect(() => {
    void freshToken().then((at) => {
      setToken(at);
      setReady(true);
      if (at) void load(at);
    });
  }, [load]);

  const reload = (at: string) => {
    setError(null);
    return load(at);
  };

  const setSub = (personId: string, sub: SubscriptionView) =>
    setItems((xs) => xs?.map((x) => (x.personId === personId ? { ...x, sub } : x)) ?? null);

  async function cancel(it: Item) {
    if (!token || !it.sub) return;
    const q = cancelQuestion(it.sub);
    const ok = await ask({ subject: it.name, text: t(q.code, q.vars), confirm: t('F-WEB-CANCEL'), danger: true });
    if (!ok) return;
    setBusy(it.personId);
    setError(null);
    try {
      const sub = await api.cancel(token, it.personId);
      setSub(it.personId, sub);
      setNotice(cancelNotice(sub));
    } catch (e) {
      const r = accountError(e, 'cancel');
      if (r.relogin) setToken(null);
      else setError(r.code);
    } finally {
      setBusy(null);
    }
  }

  /** İptali geri al, iptal edilmiş aboneliği yeniden başlat ya da bekleyen kapatmadan vazgeç. */
  async function resume(it: Item, change: 'undoCancel' | 'restart') {
    if (!token) return;
    setBusy(it.personId);
    setError(null);
    setNotice(null);
    try {
      setSub(it.personId, await api[change](token, it.personId));
      if (change === 'undoCancel') setNotice({ code: 'F-CANCEL-UNDONE' });
      else if (it.sub && closeUndoable(it.sub)) setNotice({ code: 'F-WEB-CLOSE-UNDONE' });
      else if (it.sub?.closed) setNotice({ code: restartHint(it.sub) });
    } catch (e) {
      const r = accountError(e, 'other');
      if (r.relogin) setToken(null);
      else setError(r.code);
    } finally {
      setBusy(null);
    }
  }

  /** T-081 (ASVS 8.3.2, KVKK m.11): hesabın ve kişilerinin verisi tek JSON dosyası. */
  async function exportData() {
    if (!token) return;
    setBusy('export');
    setError(null);
    setNotice(null);
    try {
      saveBlob(exportBlob(await api.dataExport(token)));
      setNotice({ code: 'F-WEB-DATA-EXPORT-DONE' });
    } catch (e) {
      const r = dataExportError(e);
      if (r.relogin) setToken(null);
      else setError(r.code);
    } finally {
      setBusy(null);
    }
  }

  async function pay(it: Item) {
    if (!token || !it.sub) return;
    const b = billingPayload(billing[it.personId], it.sub.countryCode);
    const accepted = contract[it.personId] ?? NO_CONTRACT;
    const complete = accepted.precontract && accepted.contract;
    setBillingInvalid(b.invalid ? it.personId : null);
    setContractInvalid(complete ? null : it.personId);
    setError(null);
    if (b.invalid || !complete) {
      const errs = b.invalid ? validateBilling(billing[it.personId] ?? EMPTY_BILLING) : {};
      const field = firstInvalid(errs, ['city', 'address']) ?? (accepted.precontract ? 'contract' : 'precontract');
      document.getElementById(`${field}-${it.personId}`)?.focus();
      return;
    }
    setBusy(it.personId);
    try {
      const { legal } = await api.plans(it.sub.countryCode);
      const consents = contractConsents(accepted, legal)!;
      openCheckout(await api.checkoutForPerson(token, it.personId, consents, b.billing), box.current);
    } catch (e) {
      const r = accountError(e, 'checkout');
      if (r.relogin) setToken(null);
      else {
        setError(r.code);
        if (r.code === 'F-ERR-PHONE-NOT-VERIFIED') setPhoneFor(it.personId);
      }
    } finally {
      setBusy(null);
    }
  }

  if (!ready) return <h1>{t('F-WEB-ACCOUNT-PAGE')}</h1>;

  if (!token)
    return (
      <div className="card narrow center">
        <h1>{t('F-WEB-ACCOUNT-PAGE')}</h1>
        <div className="actions stacked">
          <button type="button" onClick={() => void login()}>
            {t('F-WEB-LOGIN')}
          </button>
          <Link href="/hesap/davet" className="button secondary">
            {t('F-WEB-MEMBERS-HAVE-CODE')}
          </Link>
        </div>
      </div>
    );

  return (
    <>
      <h1>{t('F-WEB-ACCOUNT-PAGE')}</h1>
      <div ref={message} className="message">
        {error && (
          <Notice tone="warn" role="alert">
            <p>{t(error)}</p>
            {loadFailed && (
              <button type="button" className="secondary small" onClick={() => void reload(token)}>
                {action('F-UI-ERROR')}
              </button>
            )}
          </Notice>
        )}
        {notice && (
          <Notice tone="ok" role="status">
            {t(notice.code, notice.vars)}
          </Notice>
        )}
      </div>
      <div className="split">
        <div aria-busy={!items && !error}>
          {!items && !error && <div className="card placeholder tall" aria-hidden="true" />}
          {items?.length === 0 && (
            <div className="card">
              <p>{t('F-WEB-NO-SUBSCRIPTION')}</p>
              <div className="actions">
                <Link href="/kayit" className="button">
                  {t('F-WEB-TITLE')}
                </Link>
              </div>
            </div>
          )}
          {items?.map((it) => (
            <section className="card person" key={it.personId} aria-label={it.name}>
              {personCard(it, token)}
            </section>
          ))}
          <div id="iyzipay-checkout-form" className="responsive" ref={box} />
        </div>
        <aside className="card tools">
          <section aria-labelledby="data-export-title">
            <h2 id="data-export-title">{t('F-WEB-DATA-EXPORT')}</h2>
            <p>{t('F-WEB-DATA-EXPORT-HINT')}</p>
            <button type="button" className="secondary" disabled={busy === 'export'} onClick={() => void exportData()}>
              <Icon name="download" />
              {t('F-WEB-DATA-EXPORT')}
            </button>
          </section>
          <div className="links">
            <Link href="/hesap/davet" className="button secondary">
              {t('F-WEB-MEMBERS-HAVE-CODE')}
            </Link>
            <button type="button" className="secondary" onClick={logout}>
              {t('F-WEB-LOGOUT')}
            </button>
          </div>
        </aside>
      </div>
      {dialog}
    </>
  );

  /** Kişi kartı: durum, paket satırları, (varsa) bekleyen iş, aile üyeleri; en altta iptal ve hesabı kapatma. */
  function personCard(it: Item, token: string) {
    const { sub } = it;
    const closed = sub?.closed ? closedLine(sub.closed) : null;
    const line = sub ? statusLine(sub) : { code: 'F-WEB-NO-SUBSCRIPTION', vars: {} };
    const tone = sub ? statusTone(sub) : 'warn';
    const working = busy === it.personId;
    const billingErrors = billingInvalid === it.personId ? validateBilling(billing[it.personId] ?? EMPTY_BILLING) : {};
    return (
      <>
        <h2>{it.name}</h2>
        {closed?.code === 'F-UI-CONDOLENCE' && <p className="condolence">{t(closed.code)}</p>}
        {closed && closed.code !== 'F-UI-CONDOLENCE' && <Notice tone="warn">{t(closed.code, closed.vars)}</Notice>}
        {!closed && (
          <div className={`status ${tone}`}>
            <Icon name={tone === 'info' ? 'check' : 'alert'} size={28} />
            <p>{t(line.code, line.vars)}</p>
          </div>
        )}
        {sub && !closed && (
          <ul className="facts">
            {planLines(sub).map((x) => {
              const { label, value } = splitLabel(t(x.code, x.vars));
              return (
                <li key={x.code}>
                  <span>{label} </span>
                  <strong>{value}</strong>
                </li>
              );
            })}
          </ul>
        )}
        {it.owner && sub?.cancelAt && sub.cancelUndoable && !closed && (
          <div className="actions">
            <button type="button" disabled={working} onClick={() => void resume(it, 'undoCancel')}>
              {t('F-WEB-CANCEL-UNDO')}
            </button>
          </div>
        )}
        {it.owner && sub && closeUndoable(sub) && (
          <div className="actions">
            <button type="button" disabled={working} onClick={() => void resume(it, 'restart')}>
              {t('F-WEB-CLOSE-UNDO')}
            </button>
          </div>
        )}
        {it.owner && sub && restartable(sub) && (
          <>
            <p>{t(restartHint(sub))}</p>
            <div className="actions">
              <button type="button" disabled={working} onClick={() => void resume(it, 'restart')}>
                {t('F-WEB-RESTART')}
              </button>
            </div>
          </>
        )}
        {it.owner && phoneFor === it.personId && (
          <PhoneVerify
            token={token}
            personId={it.personId}
            onVerified={() => {
              setPhoneFor(null);
              setError(null);
              setNotice({ code: 'F-WEB-PHONE-OK' });
            }}
            onUnauthorized={() => setToken(null)}
          />
        )}
        {it.owner && sub && needsPayment(sub) && (
          <section className="group" aria-labelledby={`pay-${it.personId}`}>
            <h3 id={`pay-${it.personId}`}>{t('F-WEB-COMPLETE-PAYMENT')}</h3>
            {sub.countryCode === 'TR' && (
              <>
                <Field
                  id={`city-${it.personId}`}
                  label={t('F-WEB-BILLING-CITY')}
                  type="text"
                  autoComplete="address-level1"
                  value={billing[it.personId]?.city ?? ''}
                  error={billingErrors.city}
                  onChange={(e) => editBilling(it.personId, 'city', e.target.value)}
                />
                <Field
                  id={`address-${it.personId}`}
                  label={t('F-WEB-BILLING-ADDRESS')}
                  type="text"
                  autoComplete="street-address"
                  value={billing[it.personId]?.address ?? ''}
                  error={billingErrors.address}
                  onChange={(e) => editBilling(it.personId, 'address', e.target.value)}
                />
              </>
            )}
            <Contract
              id={`-${it.personId}`}
              value={contract[it.personId] ?? NO_CONTRACT}
              invalid={contractInvalid === it.personId}
              onChange={(v) => setContract((c) => ({ ...c, [it.personId]: v }))}
            />
            <div className="actions">
              <button type="button" disabled={working} onClick={() => void pay(it)}>
                {t('F-WEB-PAY-CONFIRM')}
              </button>
            </div>
            <p className="secure">
              <Icon name="lock" size={20} />
              <span>{t('F-WEB-PAY-SECURE')}</span>
            </p>
          </section>
        )}
        {(!closed || sub?.closed?.pending) && (
          <Members
            token={token}
            personId={it.personId}
            myRole={it.myRole}
            onLeft={() => {
              setItems((xs) => xs?.filter((x) => x.personId !== it.personId) ?? null);
              setNotice({ code: 'F-WEB-MEMBERS-REMOVED' });
            }}
            onTransferred={() => {
              setNotice({ code: 'F-WEB-MEMBERS-TRANSFERRED' });
              void load(token);
            }}
            onUnauthorized={() => setToken(null)}
          />
        )}
        {it.owner && sub && !closed && (
          <div className="group manage">
            {cancellable(sub) && (
              <button type="button" className="secondary danger" disabled={working} onClick={() => void cancel(it)}>
                {t('F-WEB-CANCEL')}
              </button>
            )}
            <CloseAccount
              token={token}
              personId={it.personId}
              name={it.name}
              onClosed={() => {
                setNotice(null);
                void load(token);
              }}
              onUnauthorized={() => setToken(null)}
            />
          </div>
        )}
      </>
    );
  }
}
