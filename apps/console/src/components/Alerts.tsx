import { useEffect, useState } from 'react';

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

type Tone = 'danger' | 'warn';
/** Uyarının rengi: kırmızı şimdi müdahale ister, sarı bugün bakılır. Sunucunun her kodu burada olmalı (alert-codes.test). */
export const ALERT_TONE: Record<string, Tone> = {
  'O-112-DEADLINE': 'danger',
  'O-ALARM-DLQ': 'danger',
  'O-ALARM-NO-EVENT': 'danger',
  'O-CLOSE-NO-112': 'danger',
  'O-CLOSE-UNREACHABLE-NO-112': 'danger',
  'O-CPAAS-DOWN': 'danger',
  'O-DISPATCH-ESCALATE': 'danger',
  'O-DISPATCH-NO-ARRIVAL': 'danger',
  'O-DISPATCH-REMIND': 'danger',
  'O-EMERGENCY-NO-112': 'danger',
  'O-FIRST-CALL-LATE': 'danger',
  'O-INBOUND-AMBIGUOUS-LOST': 'danger',
  'O-INBOUND-WAITING': 'danger',
  'O-LOCK-LOST': 'danger',
  'O-NO-OPERATOR': 'danger',
  'O-P1-UNCLAIMED': 'danger',
  'O-QUEUE-UNCLAIMED': 'danger',
  'O-ASSIGN-MISSED': 'warn',
  'O-CLOSE-UNVERIFIED': 'warn',
  'O-DISPATCH-OPEN': 'warn',
  'O-ENROLL-LIMIT': 'warn',
  'O-OEM-LATENCY': 'warn',
  'O-OPERATOR-OVERLOAD': 'warn',
  'O-VITAL-UNCLAIMED': 'warn',
  'O-WELLNESS-MISSED': 'warn',
};
export const alertTone = (code: string): Tone => ALERT_TONE[code] ?? 'danger';

/** Açık uyarılar: düzelen (resolvedAt) kalkar, süregelen sorun en üstte kalır. */
export const openAlerts = (xs: SupervisorAlertView[]): SupervisorAlertView[] =>
  xs.filter((x) => !x.resolvedAt).sort((a, b) => Number(!!b.persistent) - Number(!!a.persistent));

/** Uyarının açılabilir olayı (`partner:<kod>`, `signal:<anahtar>`, `inbound:<id>` olay değildir). */
const eventOf = (a: SupervisorAlertView) => (a.eventId && !a.eventId.includes(':') ? a.eventId : null);

/** Olayı açılamamış alarmın kişisi: amir olayı elle açar, numaralar ve arama düğmesi o olayın kartındadır. */
export function alarmPerson(a: SupervisorAlertView): { personId: string; type: 'SOS' | 'FALL' } | null {
  if (eventOf(a) || !a.protectedPersonId) return null;
  return { personId: a.protectedPersonId, type: a.eventType === 'FALL' ? 'FALL' : 'SOS' };
}

/** T-108 (operasyon-3, sistem-5) amir uyarıları: panonun en üstünde; olayı aç, üstlen, operatöre ata. */
export function AlertList({
  alerts,
  operators,
  busy,
  onAck,
  onOpen,
  onClaim,
  onAssign,
  personName,
  onManual,
  onMissed,
}: {
  alerts: SupervisorAlertView[];
  operators: OperatorCard[];
  busy: boolean;
  onAck(id: string): void;
  onOpen(eventId: string): void;
  onClaim(eventId: string): void;
  onAssign(eventId: string, operatorId: string): void;
  /** Kişinin adı; amire kapalıysa (403) hata verir. */
  personName(personId: string): Promise<string | null>;
  /** Olayı olmayan alarm: olayı elle aç. */
  onManual(a: SupervisorAlertView, personId: string, type: 'SOS' | 'FALL'): void;
  /** Cevapsız aramalar listesine git. */
  onMissed(): void;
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
            const person = alarmPerson(a);
            return (
              <li key={a.id} className={`alert-item ${a.persistent ? 'danger' : alertTone(a.code)}`} data-code={a.code}>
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
                {person && (
                  <>
                    <PersonName id={person.personId} load={personName} />
                    <button
                      type="button"
                      className="danger"
                      disabled={busy}
                      onClick={() => onManual(a, person.personId, person.type)}
                    >
                      {t('O-UI-ALERT-MANUAL')}
                    </button>
                  </>
                )}
                {a.code === 'O-INBOUND-AMBIGUOUS-LOST' && (
                  <button type="button" onClick={onMissed}>
                    {t('O-UI-MISSED-TITLE')}
                  </button>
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

/** Ad ayrı uçtan gelir ve yalnız ekranda durur. Gelmezse kişi yine açılabilir: ne yapılacağı yazılır. */
function PersonName({ id, load }: { id: string; load(id: string): Promise<string | null> }) {
  const [name, setName] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void load(id).then(
      (n) => live && setName(n),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [id]); // `load` her çizimde yenilenir; ad yalnız kişi değişince sorulur
  return name ? (
    <strong>{t('O-UI-ALERT-PERSON', { name })}</strong>
  ) : (
    <span className="muted small">{t('O-UI-ALERT-PERSON-HIDDEN')}</span>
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
