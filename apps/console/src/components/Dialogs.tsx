import { type ReactNode, useCallback, useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import { BREAK_REASONS, type BreakReason, ESCALATE_REASONS, type EscalateReason } from '../lib/api';
import type { HandoverTarget } from '../lib/handover';
import { action, t } from '../lib/i18n';
import type { ReleasesTo } from '../lib/queue';
import { Modal } from './Modal';

/**
 * Konsolun küçük pencereleri (T-108): ortak kabuk; Esc konsolun genel klavye işleyicisinde. `onEscape`: pencere panoda da
 * açılabiliyorsa (çıkış, onay) Esc'i kendisi karşılar.
 */
export function Dialog(p: {
  title: string;
  danger?: boolean;
  onSubmit?(): void;
  onEscape?(): void;
  children: ReactNode;
}) {
  const id = useId();
  const ref = useRef<HTMLFormElement>(null);
  useEffect(() => {
    ref.current?.querySelector<HTMLElement>('input, textarea, select, button')?.focus();
  }, []);
  const escape = useRef(p.onEscape);
  escape.current = p.onEscape;
  useEffect(() => {
    const l = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || !escape.current) return;
      e.stopPropagation();
      escape.current();
    };
    window.addEventListener('keydown', l, true);
    return () => window.removeEventListener('keydown', l, true);
  }, []);
  return (
    <Modal>
      <form
        ref={ref}
        className={`dialog${p.danger ? ' danger-border' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={id}
        onSubmit={(e) => {
          e.preventDefault();
          e.stopPropagation(); // pencere bir formun içinden açılmış olabilir
          p.onSubmit?.();
        }}
      >
        <h2 id={id}>{p.title}</h2>
        {p.children}
      </form>
    </Modal>
  );
}

interface Question {
  title: string;
  text: ReactNode;
  /** Onay düğmesi: yapılacak iş ("Evet, iptal et"), yalnız "Evet" değil. */
  confirm: string;
}

/** Geri dönüşü olmayan işlemin onayı. İlk odak "Vazgeç"te: Enter yanlışlıkla işi başlatmaz. */
export function useConfirm() {
  const [q, setQ] = useState<(Question & { answer(ok: boolean): void }) | null>(null);
  const ask = useCallback((x: Question) => new Promise<boolean>((answer) => setQ({ ...x, answer })), []);
  const close = (ok: boolean) => {
    setQ(null);
    q?.answer(ok);
  };
  const dialog =
    q &&
    createPortal(
      <Dialog title={q.title} danger onEscape={() => close(false)} onSubmit={() => close(true)}>
        <p>{q.text}</p>
        <div className="row end">
          <button type="button" onClick={() => close(false)}>
            {t('O-UI-CANCEL')}
          </button>
          <button type="submit" className="danger">
            {q.confirm}
          </button>
        </div>
      </Dialog>,
      document.body,
    );
  return { ask, dialog };
}

/**
 * Vardiya başı hoparlör testi: ses gerçekten çalmadan "duydum" denemez. Tıklama askıdaki sesi de açar.
 * `play`: sesi açıp alarmı çalar; çaldıysa true.
 */
export function SoundCheckDialog(p: { play(): Promise<boolean>; onConfirm(): void; onLater(): void }) {
  const [played, setPlayed] = useState<boolean | null>(null);
  return (
    <Dialog title={t('O-UI-SOUND-CHECK')}>
      <p>{t('O-UI-SOUND-HINT')}</p>
      <div className="row">
        <button type="button" className="primary" onClick={() => void p.play().then(setPlayed)}>
          {t('O-UI-SOUND-PLAY')}
        </button>
      </div>
      {played === false && (
        <p className="error" role="alert">
          {t('O-UI-SOUND-FAILED')}
        </p>
      )}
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
export function EscalateDialog(p: {
  busy: boolean;
  /** Son işlemin hatası: gönderildiyse pencerede gösterilir (ekrandaki ileti pencerenin arkasında kalır). */
  error?: string | null;
  onSubmit(reason: EscalateReason): void;
  onCancel(): void;
}) {
  const [reason, setReason] = useState<EscalateReason | null>(null);
  const [sent, setSent] = useState(false);
  useEffect(() => {
    const pick = (e: KeyboardEvent) => {
      const r = ESCALATE_REASONS[Number(e.key) - 1];
      if (r && !e.ctrlKey && !e.metaKey && !e.altKey) setReason(r);
    };
    window.addEventListener('keydown', pick);
    return () => window.removeEventListener('keydown', pick);
  }, []);
  return (
    <Dialog
      title={t('O-UI-112')}
      danger
      onSubmit={() => {
        if (!reason || p.busy) return;
        setSent(true);
        p.onSubmit(reason);
      }}
    >
      <fieldset>
        <legend>{t('O-UI-112-REASON')}</legend>
        {ESCALATE_REASONS.map((r, i) => (
          <label key={r} className="radio">
            <input type="radio" name="escalate" checked={reason === r} onChange={() => setReason(r)} />
            {t(`O-UI-112-REASON-${r}`)} <kbd>{i + 1}</kbd>
          </label>
        ))}
      </fieldset>
      {sent && !p.busy && p.error && (
        <p className="error" role="alert">
          {p.error}
        </p>
      )}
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

const ORPHAN = '__orphan';
/**
 * Olayı devret: kuyruğa (varsayılan) ya da seçilen operatöre; not zorunlu. Acil teyitli olay kuyruğun başına döner.
 * Kuyruğa dönmeyen olayda (`ownerless`) müsait operatör varsa hedef zorunludur; yoksa "sahipsiz bırak" açıkça seçilir
 * ve ne olacağı yazılır.
 */
export function HandoverDialog(p: {
  busy: boolean;
  targets: HandoverTarget[];
  /** Bırakılırsa nereye gider (lib/queue releasesTo). */
  returns?: ReleasesTo;
  error?: string | null;
  onSubmit(toOperatorId: string | null, note: string): void;
  onCancel(): void;
}) {
  const [picked, setTo] = useState('');
  const [note, setNote] = useState('');
  const ownerless = p.returns === 'ownerless';
  const canOrphan = ownerless && !p.targets.length;
  // Liste sonradan gelirse artık sunulmayan seçim geçersizdir.
  const to = p.targets.some((x) => x.id === picked) || (canOrphan && picked === ORPHAN) ? picked : '';
  const ready = !!note.trim() && !p.busy && (!ownerless || !!to);
  return (
    <Dialog
      title={t('O-UI-HANDOVER')}
      onSubmit={() => ready && p.onSubmit(to && to !== ORPHAN ? to : null, note.trim())}
    >
      <label htmlFor="handover-to">{t('O-UI-HANDOVER-TO')}</label>
      <select id="handover-to" value={to} onChange={(e) => setTo(e.target.value)}>
        <option value="">{t(ownerless ? 'O-UI-HANDOVER-PICK' : 'O-UI-HANDOVER-QUEUE')}</option>
        {canOrphan && <option value={ORPHAN}>{t('O-UI-HANDOVER-ORPHAN')}</option>}
        {p.targets.map((x) => (
          <option key={x.id} value={x.id}>
            {x.openEvents === undefined ? x.name : t('O-UI-HANDOVER-TARGET', { name: x.name, n: x.openEvents })}
          </option>
        ))}
      </select>
      {(ownerless || (p.returns === 'front' && !to)) && (
        <p className="warn" role="note">
          {t(ownerless ? 'O-UI-HANDOVER-ORPHAN-WARN' : 'O-UI-HANDOVER-EMERGENCY')}
        </p>
      )}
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
        <button type="submit" className="primary" disabled={!ready}>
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

/**
 * Çıkışta elde açık olay: önce devir. Tek notla hepsi kuyruğa bırakılır ya da vazgeçilip tek tek devredilir. Acil
 * teyitli olay kuyruğun başına döner; kuyruğa dönmeyen olayın sahipsiz kalacağı ayrıca onaylanmadan çıkılamaz.
 */
export function LogoutDialog(p: {
  busy: boolean;
  events: { id: string; label: string; returns?: ReleasesTo }[];
  error?: string | null;
  onRelease(note: string): void;
  onCancel(): void;
}) {
  const [note, setNote] = useState('');
  const [accepted, setAccepted] = useState(false);
  const orphans = p.events.some((e) => e.returns === 'ownerless');
  const front = p.events.some((e) => e.returns === 'front');
  const ready = !!note.trim() && !p.busy && (!orphans || accepted);
  return (
    <Dialog title={t('O-UI-LOGOUT')} onEscape={p.onCancel} onSubmit={() => ready && p.onRelease(note.trim())}>
      <p>{t('O-UI-LOGOUT-HELD')}</p>
      <ul>
        {p.events.map((e) => (
          <li key={e.id}>
            {e.label}
            {(e.returns === 'ownerless' || e.returns === 'front') && (
              <strong className="row-orphan">
                {' '}
                · {t(e.returns === 'front' ? 'O-UI-LOGOUT-EMERGENCY' : 'O-UI-LOGOUT-ORPHAN')}
              </strong>
            )}
          </li>
        ))}
      </ul>
      {front && (
        <p className="warn" role="note">
          {t('O-UI-HANDOVER-EMERGENCY')}
        </p>
      )}
      {orphans && (
        <>
          <p className="warn" role="note">
            {t('O-UI-HANDOVER-ORPHAN-WARN')}
          </p>
          <label className="radio">
            <input type="checkbox" checked={accepted} onChange={(e) => setAccepted(e.target.checked)} />
            {t('O-UI-LOGOUT-ORPHAN-ACK')}
          </label>
        </>
      )}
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
        <button type="submit" className="danger" disabled={!ready}>
          {t(orphans ? 'O-UI-LOGOUT-RELEASE-ORPHAN' : 'O-UI-LOGOUT-RELEASE')}
        </button>
      </div>
    </Dialog>
  );
}
