import Link from 'next/link';

import { t } from '@/lib/i18n';

import { FieldError } from './Field';

/** Onay kutusu: yasal metnin bağlantısı + beyan; hata Field ile aynı biçimde alana bağlı. */
export function Check({
  id,
  href,
  linkCode,
  textCode,
  checked,
  error,
  onChange,
}: {
  id: string;
  href: string;
  linkCode: string;
  textCode: string;
  checked: boolean;
  error?: string;
  onChange: (checked: boolean) => void;
}) {
  return (
    <div className="check-row">
      <label className="check">
        <input
          id={id}
          type="checkbox"
          checked={checked}
          aria-invalid={!!error}
          aria-describedby={error ? `${id}-err` : undefined}
          onChange={(e) => onChange(e.target.checked)}
        />
        <span>
          <Link href={href} target="_blank">
            {t(linkCode)}
          </Link>
          {' — '}
          {t(textCode)}
        </span>
      </label>
      {error && <FieldError id={`${id}-err`} code={error} />}
    </div>
  );
}
