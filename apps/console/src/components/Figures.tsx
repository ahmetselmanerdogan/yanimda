import type { ReactNode } from 'react';

import { action, t } from '../lib/i18n';

/** Amir panosu ve yönetimin ortak parçaları: sayı kutusu, saatlik / günlük sütunlar, yatay çubuklar, yükleme durumu. */

export type Tone = 'danger' | 'warn';

export function Tile({
  label,
  value,
  notes = [],
  tone,
  testId,
}: {
  label: string;
  value: string | number;
  /** Alt satırlar; boş olanlar çizilmez. Sorunu söyleyen satır `tone` rengini alır (ilk satır). */
  notes?: (string | null | undefined | false)[];
  tone?: Tone | null | undefined;
  testId?: string;
}) {
  return (
    <div className={`tile${tone ? ` t-${tone}` : ''}`} data-testid={testId}>
      <span className="tile-label">{label}</span>
      <strong>{value}</strong>
      {notes.filter(Boolean).map((n) => (
        <span key={String(n)} className="tile-note">
          {n}
        </span>
      ))}
    </div>
  );
}

export interface Column {
  key: string;
  /** Eksendeki kısa ad; boşsa yazılmaz. */
  tick: string;
  /** Üstüne gelince ve ekran okuyucuda okunan tam cümle. */
  text: string;
  value: number;
  /** Değerin öne çıkan kısmı (ör. acil durumlar); `value` içindedir. */
  part?: number;
}

/** Dikey sütunlar: en yüksek değer ızgara çizgisinde yazar, sütunun tam cümlesi üstüne gelince görünür. */
export function Columns({ items, label, maxLabel }: { items: Column[]; label: string; maxLabel(n: number): string }) {
  const max = Math.max(0, ...items.map((i) => i.value));
  const h = (n: number) => `${max ? (n / max) * 100 : 0}%`;
  return (
    <div className="columns">
      <span className="columns-max">{maxLabel(max)}</span>
      <ol className="columns-plot" aria-label={label}>
        {items.map((i) => (
          <li key={i.key}>
            <span className="columns-slot" aria-hidden="true">
              {i.value > 0 && (
                <span className="columns-stack" style={{ height: h(i.value) }}>
                  {i.value - (i.part ?? 0) > 0 && (
                    <span className="c-main" style={{ flexGrow: i.value - (i.part ?? 0) }} />
                  )}
                  {(i.part ?? 0) > 0 && <span className="c-part" style={{ flexGrow: i.part }} />}
                </span>
              )}
            </span>
            <span className="columns-tick" aria-hidden="true">
              {i.tick}
            </span>
            <span className="columns-tip">{i.text}</span>
          </li>
        ))}
      </ol>
    </div>
  );
}

export interface Bar {
  key: string;
  label: string;
  n: number;
  /** Sayının yanındaki pay (ör. %82). */
  share?: string;
  danger?: boolean;
  testId?: string;
}
export function Bars({ rows, empty }: { rows: Bar[]; empty: string }) {
  if (!rows.length) return <p className="muted">{empty}</p>;
  const max = Math.max(1, ...rows.map((r) => r.n));
  return (
    <ul className="bars">
      {rows.map((r) => (
        <li key={r.key} className={r.danger && r.n > 0 ? 'danger' : undefined} data-testid={r.testId}>
          <span>{r.label}</span>
          <span className="track" aria-hidden="true">
            {r.n > 0 && <span className="fill" style={{ width: `${(r.n / max) * 100}%` }} />}
          </span>
          <strong>{r.n.toLocaleString('tr-TR')}</strong>
          {r.share !== undefined && <span className="share">{r.share}</span>}
        </li>
      ))}
    </ul>
  );
}

/** Veri gelene kadar "yükleniyor"; gelmezse ne olduğu ve yeniden deneme (boş ekran ya da yanlış yazı kalmaz). */
export function Loading({ failed, onRetry }: { failed: boolean; onRetry(): void }): ReactNode {
  return (
    <div className="load-state" role="status">
      <p>{t(failed ? 'O-UI-LOAD-FAILED' : 'O-UI-LOADING')}</p>
      {failed && (
        <button type="button" onClick={onRetry}>
          {action('O-UI-LOAD-FAILED')}
        </button>
      )}
    </div>
  );
}
