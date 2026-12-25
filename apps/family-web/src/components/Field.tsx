import type { InputHTMLAttributes } from 'react';

import { t } from '@/lib/i18n';
import { splitNote } from '@/lib/present';

import { Icon } from './Icon';

/** Alan hatası: simge + metin; alana `aria-describedby` ile bağlanır. */
export function FieldError({ id, code }: { id: string; code: string }) {
  return (
    <p id={id} className="error" role="alert">
      <Icon name="alert" size={20} />
      <span>{t(code)}</span>
    </p>
  );
}

/** Etiketli giriş alanı: ad, ipucu, alan, hata (katalog kodu) bu sırayla. */
export function Field({
  id,
  label,
  error,
  hint,
  ...input
}: { id: string; label: string; error?: string; hint?: string } & InputHTMLAttributes<HTMLInputElement>) {
  const describedBy = [hint ? `${id}-hint` : '', error ? `${id}-err` : ''].filter(Boolean).join(' ') || undefined;
  const { main, note } = splitNote(label);
  return (
    <div className="field">
      <label htmlFor={id}>
        {main}
        {note && (
          <>
            {' '}
            <span className="note">{note}</span>
          </>
        )}
      </label>
      {hint && (
        <p id={`${id}-hint`} className="hint">
          {hint}
        </p>
      )}
      <input id={id} name={id} aria-invalid={!!error} aria-describedby={describedBy} {...input} />
      {error && <FieldError id={`${id}-err`} code={error} />}
    </div>
  );
}
