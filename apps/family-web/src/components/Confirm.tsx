'use client';

import { useCallback, useEffect, useId, useRef, useState } from 'react';

import { t } from '@/lib/i18n';

interface Question {
  /** Kimin ya da neyin hakkında (kişi adı); aynı satırdan çok varsa yanlış satıra onay verilmesin. */
  subject?: string;
  text: string;
  /** Onay düğmesi, basılan düğmeyle aynı adı taşır ("Çıkar", "Hesabı kapat"). */
  confirm: string;
  danger?: boolean;
}
type Pending = Question & { answer(ok: boolean): void };

/**
 * Onay penceresi (tarayıcının `confirm` kutusu yerine). Yerel `<dialog>`: odak pencerede kalır, Esc vazgeçer, kapanınca
 * odak açan düğmeye döner. İlk odak "Vazgeç"te: yanlışlıkla Enter geri dönüşü olmayan işi başlatmaz.
 */
export function useConfirm() {
  const [pending, setPending] = useState<Pending | null>(null);
  const ask = useCallback(
    (q: Question) => new Promise<boolean>((resolve) => setPending({ ...q, answer: resolve })),
    [],
  );
  const dialog = pending && (
    <ConfirmDialog
      {...pending}
      answer={(ok) => {
        setPending(null);
        pending.answer(ok);
      }}
    />
  );
  return { ask, dialog };
}

function ConfirmDialog({ subject, text, confirm, danger, answer }: Pending) {
  const ref = useRef<HTMLDialogElement>(null);
  const id = useId();
  useEffect(() => {
    if (!ref.current!.open) ref.current!.showModal();
  }, []);
  // Pencere sayfadan kalkmadan kapatılır: tarayıcı odağı açan düğmeye ancak o zaman geri verir.
  const close = (ok: boolean) => {
    ref.current?.close();
    answer(ok);
  };
  return (
    <dialog
      ref={ref}
      className="confirm"
      role="alertdialog"
      aria-labelledby={subject ? `${id}-s ${id}-t` : `${id}-t`}
      onCancel={(e) => {
        e.preventDefault();
        close(false);
      }}
    >
      {subject && (
        <p id={`${id}-s`} className="subject">
          {subject}
        </p>
      )}
      <p id={`${id}-t`}>{text}</p>
      <div className="actions">
        <button type="button" className="secondary" onClick={() => close(false)}>
          {t('F-UI-CANCEL')}
        </button>
        <button type="button" className={danger ? 'danger' : undefined} onClick={() => close(true)}>
          {confirm}
        </button>
      </div>
    </dialog>
  );
}
