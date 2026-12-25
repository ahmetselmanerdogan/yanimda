import { type ReactNode, useEffect, useId, useRef, useState } from 'react';

import { BREAK_REASONS, type BreakReason } from '../lib/api';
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
