import type { CSSProperties } from 'react';

import { t } from '@/lib/i18n';

import { Icon } from './Icon';

/**
 * 3 adım göstergesi (C-01: paket → hesap + ödeme → uygulamayı indir). `part`: etkin adımın ne kadarı bitti (0…1);
 * sonraki adıma giden çizgi o kadar dolar.
 */
export function Steps({ current, part = 0 }: { current: 1 | 2 | 3; part?: number }) {
  return (
    <div className="progress">
      <p className="step-of">{t('F-WEB-STEP-OF', { n: current })}</p>
      <ol className="steps">
        {([1, 2, 3] as const).map((n) => (
          <li
            key={n}
            className={n < current ? 'done' : undefined}
            aria-current={n === current ? 'step' : undefined}
            style={{ '--part': n < current ? 1 : n === current ? part : 0 } as CSSProperties}
          >
            <span className="dot" aria-hidden="true">
              {n < current ? <Icon name="check" size={18} /> : n}
            </span>
            <span className="step-name">{t(`F-WEB-STEP-${n}`)}</span>
          </li>
        ))}
      </ol>
    </div>
  );
}
