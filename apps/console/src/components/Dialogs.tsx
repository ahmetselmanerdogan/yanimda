import { type ReactNode, useEffect, useId, useRef, useState } from 'react';

import { BREAK_REASONS, type BreakReason, ESCALATE_REASONS, type EscalateReason } from '../lib/api';
import { action, t } from '../lib/i18n';

/** Konsolun küçük pencereleri (T-108): ortak kabuk; Esc konsolun genel klavye işleyicisinde. */
export function Dialog(p: { title: string; danger?: boolean; onSubmit?(): void; children: ReactNode }) {
  const id = useId();
  const ref = useRef<HTMLFormElement>(null);
  useEffect(() => {
    ref.current?.querySelector<HTMLElement>('input, textarea, select, button')?.focus();
  }, []);
  return (
    <div className="dialog-backdrop">
      <form
        ref={ref}
        className={`dialog${p.danger ? ' danger-border' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={id}
        onSubmit={(e) => {
          e.preventDefault();
          p.onSubmit?.();
        }}
      >
        <h2 id={id}>{p.title}</h2>
        {p.children}
      </form>
    </div>
  );
}

/**
 * Vardiya başı hoparlör testi: ses gerçekten çalmadan "duydum" denemez. Tıklama askıdaki sesi de açar.
 * `play`: sesi açıp alarmı çalar; çaldıysa true.
 */
export function SoundCheckDialog(p: { play(): Promise<boolean>; onConfirm(): void; onLater(): void }) {
  const [played, setPlayed] = useState(false);
  return (
    <Dialog title={t('O-UI-SOUND-CHECK')}>
      <p>{t('O-UI-SOUND-HINT')}</p>
      <div className="row">
        <button type="button" className="primary" onClick={() => void p.play().then(setPlayed)}>
          {t('O-UI-SOUND-PLAY')}
        </button>
      </div>
      <div className="row end">
        <button type="button" onClick={p.onLater}>
          {t('O-UI-SOUND-LATER')}
        </button>
        <button type="button" className="ok" disabled={!played} onClick={p.onConfirm}>
          {action('O-UI-SOUND-CHECK')}
        </button>
      </div>
    </Dialog>
  );
}

/** Molaya geçiş: neden seçilir. */
export function BreakDialog(p: { busy: boolean; onSubmit(r: BreakReason): void; onCancel(): void }) {
  const [reason, setReason] = useState<BreakReason | null>(null);
  return (
    <Dialog title={t('O-UI-BREAK-REASON')} onSubmit={() => reason && p.onSubmit(reason)}>
      <fieldset>
        <legend>{t('O-UI-BREAK-REASON')}</legend>
        {BREAK_REASONS.map((r) => (
          <label key={r} className="radio">
            <input type="radio" name="break" checked={reason === r} onChange={() => setReason(r)} />
            {t(`O-UI-BREAK-REASON-${r}`)}
          </label>
        ))}
      </fieldset>
      <div className="row end">
        <button type="button" onClick={p.onCancel}>
          {t('O-UI-CANCEL')}
        </button>
        <button type="submit" className="primary" disabled={!reason || p.busy}>
          {t('O-UI-BREAK-START')}
        </button>
      </div>
    </Dialog>
  );
}

/** Doğrudan 112 (Ctrl+1): gerekçe seçilir; 1/2/3 seçer, Enter gönderir. 112'yi operatör masa hattından arar. */
export function EscalateDialog(p: { busy: boolean; onSubmit(reason: EscalateReason): void; onCancel(): void }) {
  const [reason, setReason] = useState<EscalateReason | null>(null);
  useEffect(() => {
    const pick = (e: KeyboardEvent) => {
      const r = ESCALATE_REASONS[Number(e.key) - 1];
      if (r && !e.ctrlKey && !e.metaKey && !e.altKey) setReason(r);
    };
    window.addEventListener('keydown', pick);
    return () => window.removeEventListener('keydown', pick);
  }, []);
  return (
    <Dialog title={t('O-UI-112')} danger onSubmit={() => reason && !p.busy && p.onSubmit(reason)}>
      <fieldset>
        <legend>{t('O-UI-112-REASON')}</legend>
        {ESCALATE_REASONS.map((r, i) => (
          <label key={r} className="radio">
            <input type="radio" name="escalate" checked={reason === r} onChange={() => setReason(r)} />
            {t(`O-UI-112-REASON-${r}`)} <kbd>{i + 1}</kbd>
          </label>
        ))}
      </fieldset>
      <div className="row end">
        <button type="button" onClick={p.onCancel}>
          {t('O-UI-CANCEL')}
        </button>
        <button type="submit" className="danger" disabled={!reason || p.busy}>
          {action('O-UI-112')}
        </button>
      </div>
    </Dialog>
  );
}

export interface HandoverTarget {
  id: string;
  name: string;
}

/**
 * Olayı devret: kuyruğa (varsayılan) ya da seçilen operatöre; not zorunlu. Operatör listesi yalnız amirde vardır
 * (operatör rolüne açık liste ucu yok).
 */
export function HandoverDialog(p: {
  busy: boolean;
  targets: HandoverTarget[];
  error?: string | null;
  onSubmit(toOperatorId: string | null, note: string): void;
  onCancel(): void;
}) {
  const [to, setTo] = useState('');
  const [note, setNote] = useState('');
  return (
    <Dialog title={t('O-UI-HANDOVER')} onSubmit={() => note.trim() && !p.busy && p.onSubmit(to || null, note.trim())}>
      <label htmlFor="handover-to">{t('O-UI-HANDOVER-TO')}</label>
      <select id="handover-to" value={to} onChange={(e) => setTo(e.target.value)}>
        <option value="">{t('O-UI-HANDOVER-QUEUE')}</option>
        {p.targets.map((x) => (
          <option key={x.id} value={x.id}>
            {x.name}
          </option>
        ))}
      </select>
      <HandoverNote value={note} onChange={setNote} />
      {p.error && (
        <p className="error" role="alert">
          {p.error}
        </p>
      )}
      <div className="row end">
        <button type="button" onClick={p.onCancel}>
          {t('O-UI-CANCEL')}
        </button>
        <button type="submit" className="primary" disabled={!note.trim() || p.busy}>
          {action('O-UI-HANDOVER')}
        </button>
      </div>
    </Dialog>
  );
}

function HandoverNote({ value, onChange }: { value: string; onChange(v: string): void }) {
  return (
    <>
      <label htmlFor="handover-note">{t('O-UI-HANDOVER-NOTE')}</label>
      <textarea id="handover-note" rows={3} maxLength={500} value={value} onChange={(e) => onChange(e.target.value)} />
    </>
  );
}

/** Çıkışta elde açık olay: önce devir. Tek notla hepsi kuyruğa bırakılır ya da vazgeçilip tek tek devredilir. */
export function LogoutDialog(p: {
  busy: boolean;
  events: { id: string; label: string }[];
  error?: string | null;
  onRelease(note: string): void;
  onCancel(): void;
}) {
  const [note, setNote] = useState('');
  return (
    <Dialog title={t('O-UI-LOGOUT')} onSubmit={() => note.trim() && !p.busy && p.onRelease(note.trim())}>
      <p>{t('O-UI-LOGOUT-HELD')}</p>
      <ul>
        {p.events.map((e) => (
          <li key={e.id}>{e.label}</li>
        ))}
      </ul>
      <HandoverNote value={note} onChange={setNote} />
      {p.error && (
        <p className="error" role="alert">
          {p.error}
        </p>
      )}
      <div className="row end">
        <button type="button" onClick={p.onCancel}>
          {t('O-UI-CANCEL')}
        </button>
        <button type="submit" className="danger" disabled={!note.trim() || p.busy}>
          {t('O-UI-LOGOUT-RELEASE')}
        </button>
      </div>
    </Dialog>
  );
}
