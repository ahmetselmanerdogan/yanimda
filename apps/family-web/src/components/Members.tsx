'use client';

import { useCallback, useEffect, useState } from 'react';

import { api, ApiError } from '@/lib/api';
import { formatDate } from '@/lib/flow';
import { t } from '@/lib/i18n';
import {
  formatDateTime,
  memberAction,
  memberErrorCode,
  memberLabel,
  type MemberRole,
  type MemberView,
  roleCode,
  transferable,
} from '@/lib/members';
import { login } from '@/lib/oidc';
import { memberLines, splitLabel } from '@/lib/present';

import { useConfirm } from './Confirm';
import { Field } from './Field';
import { Notice } from './Notice';

/**
 * T-040 "Aile üyeleri" (C-02, C-04): liste; hesap sahibi davet kodu üretir ve üye çıkarır; üye kendi üyeliğinden
 * ayrılır. Başka üyenin e-posta/telefonu API'den gelmez; satırlar ad (verdiyse), rol ve yakınlık ile tanınır.
 * Hesap sahipliği devredilebilir; sunucu yakın zamanda giriş ister (F-ERR-REAUTH → "Yeniden giriş yap").
 */
export function Members({
  token,
  personId,
  myRole,
  onLeft,
  onTransferred,
  onUnauthorized,
}: {
  token: string;
  personId: string;
  myRole: MemberRole | null;
  /** Kendi üyeliğinden ayrıldı: kişi artık listede olmamalı. */
  onLeft: () => void;
  /** Sahiplik devredildi: bu hesap artık "aile üyesi". */
  onTransferred: () => void;
  onUnauthorized: () => void;
}) {
  const [items, setItems] = useState<MemberView[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [relation, setRelation] = useState('');
  const [invite, setInvite] = useState<{ code: string; expiresAt: string } | null>(null);
  const { ask, dialog } = useConfirm();

  const fail = useCallback(
    (e: unknown, step: Parameters<typeof memberErrorCode>[1]) => {
      if (e instanceof ApiError && e.status === 401) onUnauthorized();
      else setError(memberErrorCode(e, step));
    },
    [onUnauthorized],
  );

  const load = useCallback(async () => {
    try {
      setItems((await api.members(token, personId)).items);
    } catch (e) {
      fail(e, 'list');
    }
  }, [token, personId, fail]);

  useEffect(() => {
    void load();
  }, [load]);

  /** Pano izni yoksa düğme değişmez; kod ekranda durur. */
  const copy = (code: string) =>
    navigator.clipboard.writeText(code).then(
      () => setCopied(true),
      () => undefined,
    );

  async function createInvite() {
    setCopied(false);
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const r = await api.createMemberInvite(token, personId, relation.trim() || null);
      setInvite({ code: r.code, expiresAt: r.expiresAt });
      setRelation('');
    } catch (e) {
      fail(e, 'invite');
    } finally {
      setBusy(false);
    }
  }

  async function remove(m: MemberView) {
    const leaving = m.isMe;
    const ok = await ask({
      subject: leaving ? undefined : who(m),
      text: t(leaving ? 'F-WEB-MEMBERS-LEAVE-CONFIRM' : 'F-WEB-MEMBERS-REMOVE-CONFIRM'),
      confirm: t(leaving ? 'F-WEB-MEMBERS-LEAVE' : 'F-WEB-MEMBERS-REMOVE'),
      danger: true,
    });
    if (!ok) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await api.removeMember(token, personId, m.id);
      if (leaving) {
        onLeft();
        return;
      }
      setNotice('F-WEB-MEMBERS-REMOVED');
      await load();
    } catch (e) {
      fail(e, 'remove');
    } finally {
      setBusy(false);
    }
  }

  async function transfer(m: MemberView) {
    const ok = await ask({
      subject: who(m),
      text: t('F-WEB-MEMBERS-TRANSFER-CONFIRM'),
      confirm: t('F-WEB-MEMBERS-TRANSFER'),
    });
    if (!ok) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await api.transferOwner(token, personId, m.id);
      onTransferred();
    } catch (e) {
      fail(e, 'transfer');
    } finally {
      setBusy(false);
    }
  }

  const who = (m: MemberView) => memberLabel(m, t(roleCode(m)));

  const code = splitLabel(invite ? t('F-WEB-MEMBERS-CODE', { code: invite.code }) : '');
  return (
    <section className="group" aria-labelledby={`members-${personId}`}>
      <h3 id={`members-${personId}`}>{t('F-WEB-MEMBERS')}</h3>
      <p className="hint">{t('F-WEB-MEMBERS-HINT')}</p>
      {error && (
        <Notice tone="warn" role="alert">
          <p>{t(error)}</p>
          {error === 'F-ERR-REAUTH' && (
            <button
              type="button"
              className="secondary small"
              onClick={() => void login('/hesap', { reauth: true, personId })}
            >
              {t('F-WEB-REAUTH')}
            </button>
          )}
        </Notice>
      )}
      {notice && (
        <Notice tone="ok" role="status">
          {t(notice)}
        </Notice>
      )}
      {items && (
        <ul className="members">
          {items.map((m) => {
            const action = memberAction(m, items, myRole);
            const { title, detail } = memberLines(m, t(roleCode(m)));
            return (
              <li key={m.id}>
                <span className="avatar" aria-hidden="true">
                  {title.charAt(0).toLocaleUpperCase('tr-TR')}
                </span>
                <div className="who">
                  <p>
                    <strong>{title}</strong>
                    {m.isMe && <span className="badge">{t('F-WEB-MEMBERS-ME')}</span>}
                  </p>
                  {detail && <p>{detail}</p>}
                  <p className="muted">{t('F-WEB-MEMBERS-SINCE', { date: formatDate(m.createdAt) })}</p>
                </div>
                {(transferable(m, myRole) || action) && (
                  <div className="member-actions">
                    {transferable(m, myRole) && (
                      <button
                        type="button"
                        className="secondary small"
                        disabled={busy}
                        // Ad görünen metinle başlar (WCAG 2.5.3), kimin olduğu eklenir.
                        aria-label={`${t('F-WEB-MEMBERS-TRANSFER')} — ${who(m)}`}
                        onClick={() => void transfer(m)}
                      >
                        {t('F-WEB-MEMBERS-TRANSFER')}
                      </button>
                    )}
                    {action && (
                      <button
                        type="button"
                        className="secondary small"
                        disabled={busy}
                        aria-label={
                          action === 'leave'
                            ? undefined
                            : `${t('F-WEB-MEMBERS-REMOVE')} — ${t('F-WEB-MEMBERS-REMOVE-LABEL', { who: who(m) })}`
                        }
                        onClick={() => void remove(m)}
                      >
                        {t(action === 'leave' ? 'F-WEB-MEMBERS-LEAVE' : 'F-WEB-MEMBERS-REMOVE')}
                      </button>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {myRole === 'OWNER' && (
        <>
          <div className="invite-row">
            <Field
              id={`member-relation-${personId}`}
              label={t('F-WEB-MEMBERS-RELATION')}
              type="text"
              maxLength={50}
              value={relation}
              onChange={(e) => setRelation(e.target.value)}
            />
            <button type="button" className="secondary" disabled={busy} onClick={() => void createInvite()}>
              {t('F-WEB-MEMBERS-INVITE')}
            </button>
          </div>
          {invite && (
            <div className="invite-code" role="status">
              <p>
                {code.label} <strong className="code">{code.value}</strong>
              </p>
              <p>{t('F-WEB-MEMBERS-CODE-HINT', { date: formatDateTime(invite.expiresAt) })}</p>
              <button type="button" className="small" onClick={() => void copy(invite.code)}>
                {t(copied ? 'F-UI-COPIED' : 'F-UI-COPY')}
              </button>
            </div>
          )}
        </>
      )}
      {dialog}
    </section>
  );
}
