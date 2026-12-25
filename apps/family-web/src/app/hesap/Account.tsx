'use client';

import Link from 'next/link';
import { useCallback, useEffect, useRef, useState } from 'react';

import { CloseAccount } from '@/components/CloseAccount';
import { Contract, contractConsents, type ContractState, NO_CONTRACT } from '@/components/Contract';
import { Members } from '@/components/Members';
import { PhoneVerify } from '@/components/PhoneVerify';
import { accountError, type Billing, billingPayload, EMPTY_BILLING, subscriptionOrNull } from '@/lib/account';
import { api, ApiError } from '@/lib/api';
import { openCheckout } from '@/lib/checkout';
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
import { t } from '@/lib/i18n';
import type { MemberRole } from '@/lib/members';
import { freshToken, login, logout, personParam } from '@/lib/oidc';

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
  const [notice, setNotice] = useState<{ code: string; vars?: Record<string, string> } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  // Fatura bilgisi kişi kartı başına (iki kişinin ödemesi aynı alanları paylaşmaz).
  const [billing, setBilling] = useState<Record<string, Billing>>({});
  const editBilling = (personId: string, k: keyof Billing, v: string) =>
    setBilling((b) => ({ ...b, [personId]: { ...(b[personId] ?? EMPTY_BILLING), [k]: v } }));
  const [contract, setContract] = useState<Record<string, ContractState>>({});
  // Eksik onayla ödeme denenen ve telefonu doğrulanmamış (409) kişi kartı.
  const [contractInvalid, setContractInvalid] = useState<string | null>(null);
  const [phoneFor, setPhoneFor] = useState<string | null>(null);
  const box = useRef<HTMLDivElement>(null);

  const load = useCallback(async (at: string) => {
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
      else setError('F-WEB-ERROR');
    }
  }, []);

  useEffect(() => {
    void freshToken().then((at) => {
      setToken(at);
      setReady(true);
      if (at) void load(at);
    });
  }, [load]);

  const setSub = (personId: string, sub: SubscriptionView) =>
    setItems((xs) => xs?.map((x) => (x.personId === personId ? { ...x, sub } : x)) ?? null);

  async function cancel(it: Item) {
    if (!token || !it.sub) return;
    const q = cancelQuestion(it.sub);
    if (!window.confirm(t(q.code, q.vars))) return;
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
  async function resume(it: Item, action: 'undoCancel' | 'restart') {
    if (!token) return;
    setBusy(it.personId);
    setError(null);
    setNotice(null);
    try {
      setSub(it.personId, await api[action](token, it.personId));
      if (action === 'undoCancel') setNotice({ code: 'F-CANCEL-UNDONE' });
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
    if (b.invalid) {
      setError('F-WEB-ERROR-INVALID');
      return;
    }
    const accepted = contract[it.personId] ?? NO_CONTRACT;
    const complete = accepted.precontract && accepted.contract;
    setContractInvalid(complete ? null : it.personId);
    setError(null);
    if (!complete) return;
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
      <>
        <h1>{t('F-WEB-ACCOUNT-PAGE')}</h1>
        <button type="button" onClick={() => void login()}>
          {t('F-WEB-LOGIN')}
        </button>
      </>
    );

  return (
    <>
      <h1>{t('F-WEB-ACCOUNT-PAGE')}</h1>
      {error && (
        <p className="alert" role="alert">
          {t(error)}
        </p>
      )}
      {notice && (
        <p className="alert ok" role="status">
          {t(notice.code, notice.vars)}
        </p>
      )}
      {items?.length === 0 && <p>{t('F-WEB-NO-SUBSCRIPTION')}</p>}
      {items?.map((it) => {
        const line = it.sub ? statusLine(it.sub) : null;
        const closed = it.sub?.closed ? closedLine(it.sub.closed) : null;
        return (
          <section className="card" key={it.personId} aria-label={it.name}>
            <h2>{it.name}</h2>
            {closed && (
              <p className={closed.code === 'F-UI-CONDOLENCE' ? undefined : 'alert'}>{t(closed.code, closed.vars)}</p>
            )}
            {!closed && (line ? <p>{t(line.code, line.vars)}</p> : <p>{t('F-WEB-NO-SUBSCRIPTION')}</p>)}
            {it.sub &&
              !closed &&
              planLines(it.sub).map((x) => (
                <p className="muted" key={x.code}>
                  {t(x.code, x.vars)}
                </p>
              ))}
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
            {it.owner && it.sub && needsPayment(it.sub) && (
              <>
                <h3>{t('F-WEB-COMPLETE-PAYMENT')}</h3>
                {it.sub.countryCode === 'TR' && (
                  <>
                    <label htmlFor={`city-${it.personId}`}>{t('F-WEB-BILLING-CITY')}</label>
                    <input
                      id={`city-${it.personId}`}
                      type="text"
                      value={billing[it.personId]?.city ?? ''}
                      onChange={(e) => editBilling(it.personId, 'city', e.target.value)}
                    />
                    <label htmlFor={`addr-${it.personId}`}>{t('F-WEB-BILLING-ADDRESS')}</label>
                    <input
                      id={`addr-${it.personId}`}
                      type="text"
                      value={billing[it.personId]?.address ?? ''}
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
                <p className="muted">{t('F-WEB-PAY-SECURE')}</p>
                <div className="row">
                  <button type="button" disabled={busy === it.personId} onClick={() => void pay(it)}>
                    {t('F-WEB-PAY-CONFIRM')}
                  </button>
                </div>
              </>
            )}
            {it.owner && it.sub && cancellable(it.sub) && (
              <div className="row">
                <button
                  type="button"
                  className="danger"
                  disabled={busy === it.personId}
                  onClick={() => void cancel(it)}
                >
                  {t('F-WEB-CANCEL')}
                </button>
              </div>
            )}
            {it.owner && it.sub?.cancelAt && it.sub.cancelUndoable && !closed && (
              <div className="row">
                <button type="button" disabled={busy === it.personId} onClick={() => void resume(it, 'undoCancel')}>
                  {t('F-WEB-CANCEL-UNDO')}
                </button>
              </div>
            )}
            {it.owner && it.sub && closeUndoable(it.sub) && (
              <div className="row">
                <button type="button" disabled={busy === it.personId} onClick={() => void resume(it, 'restart')}>
                  {t('F-WEB-CLOSE-UNDO')}
                </button>
              </div>
            )}
            {it.owner && it.sub && restartable(it.sub) && (
              <>
                <p>{t(restartHint(it.sub))}</p>
                <div className="row">
                  <button type="button" disabled={busy === it.personId} onClick={() => void resume(it, 'restart')}>
                    {t('F-WEB-RESTART')}
                  </button>
                </div>
              </>
            )}
            {(!closed || it.sub?.closed?.pending) && (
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
            {it.owner && it.sub && !closed && (
              <CloseAccount
                token={token}
                personId={it.personId}
                onClosed={() => {
                  setNotice(null);
                  void load(token);
                }}
                onUnauthorized={() => setToken(null)}
              />
            )}
          </section>
        );
      })}
      <div id="iyzipay-checkout-form" className="responsive" ref={box} />
      <section className="card" aria-labelledby="data-export-title">
        <h2 id="data-export-title">{t('F-WEB-DATA-EXPORT')}</h2>
        <p>{t('F-WEB-DATA-EXPORT-HINT')}</p>
        <div className="row">
          <button type="button" className="secondary" disabled={busy === 'export'} onClick={() => void exportData()}>
            {t('F-WEB-DATA-EXPORT')}
          </button>
        </div>
      </section>
      <div className="row">
        <Link href="/hesap/davet" className="button secondary">
          {t('F-WEB-MEMBERS-HAVE-CODE')}
        </Link>
        <button type="button" className="secondary" onClick={logout}>
          {t('F-WEB-LOGOUT')}
        </button>
      </div>
    </>
  );
}
