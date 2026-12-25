import { useEffect, useRef, useState } from 'react';

import {
  type Api,
  errorText,
  type EventLocation,
  type EventWithChain,
  type QueueItem,
  REVEAL_REASONS,
  type RevealReason,
} from '../lib/api';
import {
  eventNotes,
  flagTexts,
  holdText,
  locationText,
  mapUrl,
  missingTexts,
  subscriptionBadge,
  timelineRows,
} from '../lib/card';
import { action, t } from '../lib/i18n';
import { emergencyWaits } from '../lib/queue';

/** T-108 olay kartının ek satırları: kişi bantları, konum, abonelik, zaman çizelgesi, numara gösterme. */

/** Kuyruğa dönmüş acil teyidi, kırmızı kişi bantları, "seyahatte / hastanede" ve sunucu notları. */
export function PersonBands({ item, detail }: { item: QueueItem; detail: EventWithChain | null }) {
  const flags = flagTexts(detail?.personFlags);
  const hold = holdText(detail?.hold ?? null);
  const notes = eventNotes(detail);
  const waits = emergencyWaits(item);
  if (!waits && !flags.length && !hold && !notes.length) return null;
  return (
    <div className="person-bands" role="status">
      {waits && (
        <strong className="flag" data-testid="emergency-waits">
          {t('O-UI-EMERGENCY-WAITS')}
        </strong>
      )}
      {flags.map((f) => (
        <strong key={f} className="flag" data-testid="person-flag">
          {f}
        </strong>
      ))}
      {hold && (
        <strong className="flag hold" data-testid="hold">
          {hold}
        </strong>
      )}
      {notes.map((n, i) => (
        <strong key={i} className="flag note" data-testid="event-note">
          {n}
        </strong>
      ))}
    </div>
  );
}

/** Kayıttaki eksikler tek kartta: ne eksik, ne yapılacak (bantlar ve adımlar bununla çelişmez). */
export function MissingCard({ flags }: { flags: EventWithChain['personFlags'] }) {
  const items = missingTexts(flags);
  if (!items.length) return null;
  return (
    <section className="missing" aria-label={t('O-UI-MISSING')} data-testid="missing">
      <h3>{t('O-UI-MISSING')}</h3>
      {items.map((x) => (
        <p key={x}>{x}</p>
      ))}
    </section>
  );
}

const openMap = (l: EventLocation) => window.open(mapUrl(l), '_blank', 'noopener,noreferrer');

/** Konum satırı; koordinat ekrana ve sayfaya yazılmaz, yalnız düğmeye basılınca harita adresine konur. */
export function LocationRow({
  location,
  onOpen = openMap,
}: {
  location: EventLocation;
  onOpen?(l: EventLocation): void;
}) {
  return (
    <p className={`location-row l-${location.state}`} data-testid="location">
      <span>{locationText(location)}</span>{' '}
      <button type="button" onClick={() => onOpen(location)}>
        {t('O-UI-LOC-MAP')}
      </button>
    </p>
  );
}

export function SubscriptionBadge({ subscription }: { subscription: EventWithChain['subscription'] }) {
  const b = subscriptionBadge(subscription);
  return b ? (
    <span className={`badge-sub ${b.active ? 'on' : 'off'}`} data-testid="subscription">
      {b.text}
    </span>
  ) : null;
}

const hhmm = (iso: string) => new Date(iso).toLocaleTimeString('tr-TR', { hour: '2-digit', minute: '2-digit' });

/** Olayın geçişleri ve aileden gelen "yolda" notları (eskiden yeniye). */
export function Timeline({ items, me }: { items: EventWithChain['timeline']; me: string }) {
  const rows = timelineRows(items, me);
  if (!rows.length) return null;
  return (
    <section className="timeline" aria-labelledby="timeline-title" data-testid="timeline">
      <h2 id="timeline-title" tabIndex={-1}>
        {t('O-UI-TIMELINE')}
      </h2>
      <ol className="small">
        {rows.map((r, i) => (
          <li key={i}>
            <time dateTime={r.at}>{hhmm(r.at)}</time>{' '}
            {[r.state, r.actor, r.note].filter((x): x is string => !!x).join(' · ')}
          </li>
        ))}
      </ol>
    </section>
  );
}

/** Sunucu daha uzun süre verse de numara ekranda en çok bu kadar kalır. */
export const REVEAL_MAX_SEC = 60;

/**
 * Adımın numarası (icerik-11): gerekçe seçilir, sunucu denetime yazar, 60 sn sonra ekrandan silinir. Numara yalnız bu
 * bileşenin belleğinde durur; seçilemez ve kopyalanamaz. Telefon sistemi çalışmıyorsa düğme öne çıkar.
 */
export function RevealNumber({
  api,
  eventId,
  step,
  urgent,
}: {
  api: Pick<Api, 'revealNumber'>;
  eventId: string;
  step: number;
  urgent: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState<RevealReason>(urgent ? 'CPAAS_DOWN' : 'CALL_FAILED');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [shown, setShown] = useState<{ number: string; left: number } | null>(null);
  const select = useRef<HTMLSelectElement>(null);
  useEffect(() => {
    if (open) select.current?.focus(); // açılır listede klavye kısayolları durur (rakam sonuç girmesin)
  }, [open]);
  const visible = shown !== null;
  useEffect(() => {
    if (!visible) return;
    const id = setInterval(() => setShown((s) => (s && s.left > 1 ? { ...s, left: s.left - 1 } : null)), 1000);
    return () => clearInterval(id);
  }, [visible]);

  const reveal = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await api.revealNumber(eventId, step, reason, note.trim() || undefined);
      setShown({ number: r.number, left: Math.min(REVEAL_MAX_SEC, r.expiresInSec) });
      setOpen(false);
      setNote('');
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="reveal" data-testid="reveal">
      {shown ? (
        <p className="no-copy" onCopy={(e) => e.preventDefault()} onContextMenu={(e) => e.preventDefault()}>
          <strong className="reveal-number" data-testid="reveal-number">
            {shown.number}
          </strong>{' '}
          <span className="muted small">{t('O-UI-REVEAL-LEFT', { n: shown.left })}</span>{' '}
          <button type="button" onClick={() => setShown(null)}>
            {t('O-UI-REVEAL-HIDE')}
          </button>
        </p>
      ) : open ? (
        <form
          className="row"
          onSubmit={(e) => {
            e.preventDefault();
            void reveal();
          }}
        >
          <label>
            {t('O-UI-REVEAL-REASON')}{' '}
            <select ref={select} value={reason} onChange={(e) => setReason(e.target.value as RevealReason)}>
              {REVEAL_REASONS.map((r) => (
                <option key={r} value={r}>
                  {t(`O-UI-REVEAL-${r}`)}
                </option>
              ))}
            </select>
          </label>
          {reason === 'OTHER' && (
            <label>
              {t('O-UI-REVEAL-NOTE')}
              <input value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} />
            </label>
          )}
          <button type="submit" className="primary" disabled={busy}>
            {action('O-UI-REVEAL')}
          </button>
          <button type="button" onClick={() => setOpen(false)}>
            {t('O-UI-CANCEL')}
          </button>
        </form>
      ) : (
        <button type="button" className={urgent ? 'primary' : ''} onClick={() => setOpen(true)}>
          {t('O-UI-REVEAL')}
        </button>
      )}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

/** Saat dışı diye atlanan adımı geri aç: gerekçe zorunlu. */
export function ReopenStep({ busy, onSubmit }: { busy: boolean; onSubmit(reason: string): void }) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  if (!open)
    return (
      <button type="button" onClick={() => setOpen(true)}>
        {t('O-UI-STEP-REOPEN')}
      </button>
    );
  return (
    <form
      className="row reopen"
      onSubmit={(e) => {
        e.preventDefault();
        if (reason.trim()) onSubmit(reason.trim());
      }}
    >
      <label>
        {t('O-UI-STEP-REOPEN-REASON')}
        <input autoFocus value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} />
      </label>
      <button type="submit" disabled={!reason.trim() || busy}>
        {t('O-UI-STEP-REOPEN')}
      </button>
      <button type="button" onClick={() => setOpen(false)}>
        {t('O-UI-CANCEL')}
      </button>
    </form>
  );
}
