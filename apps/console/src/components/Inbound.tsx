import { useState } from 'react';

import { type Api, errorText, type MissedCall, type PersonHit } from '../lib/api';
import { t } from '../lib/i18n';
import { clock } from '../lib/sla';
import { Dialog } from './Dialogs';

const hhmm = (iso: string) => new Date(iso).toLocaleTimeString('tr-TR', { hour: '2-digit', minute: '2-digit' });
/** Sunucu kuralı: gerekçe en az 5 karakter. */
const REASON_MIN = 5;

/**
 * T-108 (operasyon-10) arayanı eşleşmeyen gelen arama: kişi aranır (ad ya da numaranın sonu, gövdede gider) ve olay
 * elle açılır. Sonuçlar yalnız pencere açıkken bellekte durur.
 */
export function PersonSearchDialog({
  api,
  inboundId,
  onOpened,
  onCancel,
}: {
  api: Pick<Api, 'searchPersons' | 'manualEvent'>;
  inboundId: string;
  onOpened(eventId: string): void;
  onCancel(): void;
}) {
  const [q, setQ] = useState('');
  const [hits, setHits] = useState<PersonHit[] | null>(null);
  const [person, setPerson] = useState<PersonHit | null>(null);
  const [type, setType] = useState<'SOS' | 'FALL'>('SOS');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const act = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const search = () =>
    act(async () => {
      setHits(null);
      setHits((await api.searchPersons(q.trim(), inboundId)).items);
    });
  const open = () => act(async () => onOpened((await api.manualEvent(person!.personId, type, reason.trim())).eventId));
  const label = (h: PersonHit) => [h.name, h.district, h.phoneMasked].filter(Boolean).join(' · ');
  return (
    <Dialog title={t('O-UI-SEARCH')} onSubmit={() => void (person ? open() : q.trim() && search())}>
      {!person ? (
        <>
          <label htmlFor="person-q">{t('O-UI-SEARCH-QUERY')}</label>
          <input id="person-q" value={q} maxLength={100} autoComplete="off" onChange={(e) => setQ(e.target.value)} />
          {hits?.length === 0 && (
            <p className="muted" role="status">
              {t('O-UI-SEARCH-NONE')}
            </p>
          )}
          {!!hits?.length && (
            <ul className="hits">
              {hits.map((h) => (
                <li key={h.personId}>
                  <button type="button" onClick={() => setPerson(h)}>
                    {label(h)}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </>
      ) : (
        <>
          <p>
            <strong>{label(person)}</strong>
          </p>
          <fieldset>
            <legend>{t('O-UI-MANUAL-TYPE')}</legend>
            {(['SOS', 'FALL'] as const).map((x) => (
              <label key={x} className="radio">
                <input type="radio" name="manual-type" checked={type === x} onChange={() => setType(x)} />
                {t(`O-TYPE-${x}`)}
              </label>
            ))}
          </fieldset>
          <label htmlFor="manual-reason">{t('O-UI-MANUAL-REASON')}</label>
          <textarea
            id="manual-reason"
            autoFocus
            rows={2}
            maxLength={500}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
          />
        </>
      )}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <div className="row end">
        <button type="button" onClick={person ? () => setPerson(null) : onCancel}>
          {t('O-UI-CANCEL')}
        </button>
        <button
          type="submit"
          className={person ? 'danger' : 'primary'}
          disabled={busy || (person ? reason.trim().length < REASON_MIN : !q.trim())}
        >
          {t(person ? 'O-UI-MANUAL-OPEN' : 'O-UI-SEARCH')}
        </button>
      </div>
    </Dialog>
  );
}

/** Bağlanamadan kapanan gelen aramalar (numarasız) ve "Geri ara". */
export function MissedCallsDialog({
  api,
  items,
  onStarted,
  onSearch,
  onClose,
}: {
  api: Pick<Api, 'callbackMissed'>;
  items: MissedCall[];
  /** Geri arama başladı: arayan eşleşmiyorsa kişi araması bu kayıtla yapılır. */
  onStarted(id: string): void;
  onSearch(id: string): void;
  onClose(): void;
}) {
  const [busy, setBusy] = useState(false);
  const [started, setStarted] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const callBack = async (id: string) => {
    setBusy(true);
    setError(null);
    try {
      await api.callbackMissed(id);
      setStarted(id);
      onStarted(id);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog title={t('O-UI-MISSED-TITLE')}>
      {started && (
        <p role="status">
          {t('O-UI-MISSED-STARTED')}{' '}
          <button type="button" onClick={() => onSearch(started)}>
            {t('O-UI-SEARCH')}
          </button>
        </p>
      )}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {items.length === 0 ? (
        <p className="muted">{t('O-UI-MISSED-NONE')}</p>
      ) : (
        <ul className="hits">
          {items.map((m) => (
            <li key={m.id} className="row">
              <span>{t('O-UI-MISSED-ROW', { time: hhmm(m.at), wait: clock(m.waitedSec) })}</span>
              <button type="button" disabled={busy} onClick={() => void callBack(m.id)}>
                {t('O-UI-MISSED-CALL')}
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="row end">
        <button type="button" onClick={onClose}>
          {t('O-UI-CANCEL')}
        </button>
      </div>
    </Dialog>
  );
}
