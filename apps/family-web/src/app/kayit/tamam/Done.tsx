'use client';

import { useSearchParams } from 'next/navigation';
import { useEffect, useState } from 'react';

import { Icon } from '@/components/Icon';
import { Notice } from '@/components/Notice';
import { Steps } from '@/components/Steps';
import { api } from '@/lib/api';
import { formatDate, type SubscriptionView } from '@/lib/flow';
import { action, t } from '@/lib/i18n';
import { loadSession } from '@/lib/session';

const APP_STORE = process.env.NEXT_PUBLIC_APP_STORE_URL;
const PLAY_STORE = process.env.NEXT_PUBLIC_PLAY_STORE_URL;

/** Adım 3: durum (ödeme onayı webhook'la gelir; kısa süre yoklanır) ve uygulamayı indir. */
export function Done() {
  const params = useSearchParams();
  const [view, setView] = useState<SubscriptionView | null>(null);
  const [waiting, setWaiting] = useState(false);
  /** Yoklama bitti ama ödeme onayı gelmedi ya da durum okunamadı. */
  const [stopped, setStopped] = useState<'pending' | 'failed' | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const s = loadSession();
    const sub = params.get('sub');
    if (!s || s.subscriptionId !== sub) return;
    let live = true;
    let tries = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    setStopped(null);
    const poll = async () => {
      try {
        const v = await api.signupStatus(s.subscriptionId, s.token);
        if (!live) return; // sayfadan çıkıldı: yanıt atılır, yeni yoklama kurulmaz
        setView(v);
        // Sağlayıcıya gidildi ama onay henüz gelmedi: 20 sn'ye kadar bekle.
        const pending = v.status === 'TRIAL' && v.provider !== null && !v.paymentMethodOnFile;
        setWaiting(pending && tries < 10);
        if (pending && tries >= 10) setStopped('pending');
        if (pending && tries++ < 10) timer = setTimeout(poll, 2000);
      } catch {
        if (!live) return;
        setWaiting(false);
        setStopped('failed');
      }
    };
    void poll();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [params, attempt]);

  return (
    <>
      <h1>{t('F-WEB-DONE')}</h1>
      <Steps current={3} />
      <div className="narrow">
        {waiting && (
          <Notice tone="warn" role="status" icon="calendar">
            {t('F-WEB-PAY-WAITING')}
          </Notice>
        )}
        {stopped && (
          <Notice tone="warn" role="alert">
            <p>{t(stopped === 'pending' ? 'F-WEB-PAY-WAITING' : 'F-WEB-ERROR')}</p>
            <button type="button" className="secondary small" onClick={() => setAttempt((n) => n + 1)}>
              {action('F-UI-ERROR')}
            </button>
          </Notice>
        )}
        {/* Yeşil ve kalkan koruma demektir; henüz takılı saat yok, yalnız abonelik açıldı. */}
        {view?.status === 'ACTIVE' && (
          <Notice tone="info" role="status" icon="check">
            {t('F-WEB-DONE-ACTIVE')}
          </Notice>
        )}
        {view?.status === 'TRIAL' && !waiting && (
          <Notice tone="info" role="status" icon="check">
            {t('F-WEB-DONE-TRIAL', { date: formatDate(view.trialEndsAt) })}
          </Notice>
        )}
        <section className="card next">
          <h2>{t('F-WEB-STEP-3')}</h2>
          <ol>
            <li>
              <Icon name="mail" />
              <p>{t('F-WEB-EMAIL-SENT')}</p>
            </li>
            <li>
              <Icon name="download" />
              <p>{t('F-WEB-DOWNLOAD')}</p>
            </li>
          </ol>
          {(APP_STORE || PLAY_STORE) && (
            <div className="actions">
              {APP_STORE && (
                <a className="button" href={APP_STORE} rel="noopener">
                  {t('F-WEB-STORE-IOS')}
                </a>
              )}
              {PLAY_STORE && (
                <a className="button" href={PLAY_STORE} rel="noopener">
                  {t('F-WEB-STORE-ANDROID')}
                </a>
              )}
            </div>
          )}
        </section>
      </div>
    </>
  );
}
