import { useState } from 'react';

import type { OperatorCard, SupervisorAlertView, SupervisorDashboard } from '../lib/api';
import { has, t } from '../lib/i18n';

const hhmm = (iso: string) =>
  new Date(iso).toLocaleTimeString('tr-TR', { hour: '2-digit', minute: '2-digit', second: '2-digit' });

/** Uyarı metni; sunucu kodu konsolun kataloğunda yoksa (sürüm farkı) uyarı kaybolmasın, kod gösterilir. */
export function alertText(a: Pick<SupervisorAlertView, 'code' | 'eventType'>): string {
  if (!has(a.code)) return t('O-UI-ALERT-CODE', { code: a.code });
  const type = `O-TYPE-${a.eventType}`;
  return t(a.code, has(type) ? { type: t(type) } : {});
}

/** Açık uyarılar: düzelen (resolvedAt) kalkar, süregelen sorun en üstte kalır. */
export const openAlerts = (xs: SupervisorAlertView[]): SupervisorAlertView[] =>
  xs.filter((x) => !x.resolvedAt).sort((a, b) => Number(!!b.persistent) - Number(!!a.persistent));

/** Uyarının açılabilir olayı (ortak uyarısı `partner:<kod>` olay değildir). */
const eventOf = (a: SupervisorAlertView) => (a.eventId && !a.eventId.includes(':') ? a.eventId : null);

/** T-108 (operasyon-3, sistem-5) amir uyarıları: panonun en üstünde; olayı aç, üstlen, operatöre ata. */
export function AlertList({
  alerts,
  operators,
  busy,
  onAck,
  onOpen,
  onClaim,
  onAssign,
}: {
  alerts: SupervisorAlertView[];
  operators: OperatorCard[];
  busy: boolean;
  onAck(id: string): void;
  onOpen(eventId: string): void;
  onClaim(eventId: string): void;
  onAssign(eventId: string, operatorId: string): void;
}) {
  const items = openAlerts(alerts);
  const free = operators.filter((o) => o.online && o.status === 'AVAILABLE');
  return (
    <section
      className={`sup-panel wide alerts${items.length ? ' has-alerts' : ''}`}
      data-testid="alerts"
      aria-labelledby="alerts-title"
      aria-live="polite"
    >
      <h2 id="alerts-title">
        {t('O-UI-ALERTS')} ({items.length})
      </h2>
      {items.length === 0 ? (
        <p className="muted">{t('O-UI-ALERTS-NONE')}</p>
      ) : (
        <ul className="alert-list">
          {items.map((a) => {
            const eventId = eventOf(a);
            return (
              <li key={a.id} className={`alert-item a-${a.code}${a.persistent ? ' persistent' : ''}`}>
                <time className="muted small">{hhmm(a.at)}</time>
                <span>{alertText(a)}</span>
                {eventId && (
                  <>
                    <button type="button" onClick={() => onOpen(eventId)}>
                      {t('O-UI-ALERT-OPEN')}
                    </button>
                    <button type="button" disabled={busy} onClick={() => onClaim(eventId)}>
                      {t('O-UI-ALERT-CLAIM')}
                    </button>
                    <AssignPicker operators={free} busy={busy} onAssign={(op) => onAssign(eventId, op)} />
                  </>
                )}
                {a.persistent ? (
                  <span className="muted small">{t('O-UI-ALERT-PERSISTENT')}</span>
                ) : (
                  <button type="button" onClick={() => onAck(a.id)}>
                    {t('O-UI-ALERT-ACK')}
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

function AssignPicker({
  operators,
  busy,
  onAssign,
}: {
  operators: OperatorCard[];
  busy: boolean;
  onAssign(operatorId: string): void;
}) {
  const [to, setTo] = useState('');
  const picked = operators.some((o) => o.subject === to) ? to : '';
  if (!operators.length) return <span className="muted small">{t('O-UI-ALERT-ASSIGN-NONE')}</span>;
  return (
    <span className="assign">
      <select aria-label={t('O-UI-ALERT-ASSIGN-PICK')} value={picked} onChange={(e) => setTo(e.target.value)}>
        <option value="">{t('O-UI-ALERT-ASSIGN-PICK')}</option>
        {operators.map((o) => (
          <option key={o.subject} value={o.subject}>
            {o.name ?? o.subject}
          </option>
        ))}
      </select>
      <button type="button" disabled={!picked || busy} onClick={() => onAssign(picked)}>
        {t('O-UI-ALERT-ASSIGN')}
      </button>
    </span>
  );
}

/** Nöbetçi numarası: yalnız yazılır, sunucu geri vermez; ekranda "kayıtlı / yok" görünür. Eski API'de çizilmez. */
export function OncallTile({
  oncall,
  busy,
  onSave,
}: {
  oncall: SupervisorDashboard['oncall'];
  busy: boolean;
  onSave(phone: string | null): Promise<void> | void;
}) {
  const [phone, setPhone] = useState('');
  if (!oncall) return null;
  const set = oncall.phones > 0;
  return (
    <form
      className={`tile oncall${set ? '' : ' warn'}`}
      data-testid="oncall"
      onSubmit={(e) => {
        e.preventDefault();
        if (!phone.trim()) return;
        void onSave(phone.trim());
        setPhone('');
      }}
    >
      <span className="muted small">{t('O-UI-ONCALL')}</span>
      <span className="small">{t(set ? 'O-UI-ONCALL-SET' : 'O-UI-ONCALL-UNSET')}</span>
      <input
        type="tel"
        autoComplete="off"
        maxLength={30}
        aria-label={t('O-UI-ONCALL-INPUT')}
        placeholder={t('O-UI-ONCALL-INPUT')}
        value={phone}
        onChange={(e) => setPhone(e.target.value)}
      />
      <span className="row">
        <button type="submit" disabled={busy || !phone.trim()}>
          {t('O-UI-ONCALL-SAVE')}
        </button>
        {set && (
          <button type="button" disabled={busy} onClick={() => void onSave(null)}>
            {t('O-UI-ONCALL-CLEAR')}
          </button>
        )}
      </span>
    </form>
  );
}
