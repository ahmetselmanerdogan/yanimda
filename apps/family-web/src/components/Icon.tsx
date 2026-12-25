/** Tek çizgi kalınlığında simgeler (24'lük ızgara). Hep süs: anlamı yanındaki metin taşır, ekran okuyucu atlar. */
const PATHS = {
  check: 'M5 12.5l4.5 4.5L19 7.5',
  alert: 'M12 4L2.8 19.5h18.4L12 4zM12 10v4.2M12 17v.1',
  info: 'M12 3.5a8.5 8.5 0 100 17 8.5 8.5 0 000-17zM12 11v5M12 8v.1',
  mail: 'M3.5 6h17v12h-17zM4 6.5l8 6.5 8-6.5',
  phone: 'M6.5 3.5h3l1.5 4-2 1.6a12 12 0 005.9 5.9l1.6-2 4 1.5v3a2 2 0 01-2.2 2A16.5 16.5 0 014.5 5.7a2 2 0 012-2.2z',
  lock: 'M6 11h12v9H6zM8.5 11V8a3.5 3.5 0 017 0v3',
  calendar: 'M4 6h16v14H4zM4 10.5h16M8.5 3.5V8M15.5 3.5V8',
  user: 'M12 4a4 4 0 100 8 4 4 0 000-8zM4.5 20.5c.8-4 3.8-6 7.5-6s6.7 2 7.5 6',
  shield: 'M12 3l7.5 2.8v5.7c0 4.7-3 7.9-7.5 9.5-4.5-1.6-7.5-4.8-7.5-9.5V5.8L12 3zM8.5 12l2.5 2.5 4.5-5',
  download: 'M12 4v11M7.5 11l4.5 4.5 4.5-4.5M4.5 20h15',
  chevron: 'M9 5.5l6.5 6.5L9 18.5',
  doc: 'M6 3.5h8l4.5 4.5v12.5H6zM14 3.5V8h4.5M9 12.5h6M9 16h6',
} as const;

export type IconName = keyof typeof PATHS;

export function Icon({ name, size = 24 }: { name: IconName; size?: number }) {
  return (
    <svg className="icon" width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <path d={PATHS[name]} />
    </svg>
  );
}

/** Uygulama simgesindeki kalp ve nabız çizgisi (konsolun icon.svg'siyle aynı biçim). */
export function BrandMark() {
  return (
    <svg className="mark" width="36" height="36" viewBox="0 0 512 512" aria-hidden="true" focusable="false">
      <rect width="512" height="512" rx="116" fill="var(--brand)" />
      <path
        d="M256 404c-8 0-16-3-22-9L126 290a96 96 0 0 1 130-141 96 96 0 0 1 130 141L278 395c-6 6-14 9-22 9z"
        fill="#fff"
      />
      <path
        d="M176 262h52l22-48 30 96 20-48h36"
        fill="none"
        stroke="var(--brand)"
        strokeWidth="22"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
