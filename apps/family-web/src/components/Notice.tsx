import type { ReactNode } from 'react';

import { Icon, type IconName } from './Icon';

/** Bildirim: renk + simge + cümle. `warn` ilgi ister, `ok` tamamlandı, `info` bilgi. */
export function Notice({
  tone,
  icon,
  role,
  children,
}: {
  tone: 'warn' | 'ok' | 'info';
  icon?: IconName;
  role?: 'alert' | 'status';
  children: ReactNode;
}) {
  return (
    <div className={`notice ${tone}`} role={role}>
      <Icon name={icon ?? (tone === 'warn' ? 'alert' : tone === 'ok' ? 'check' : 'info')} />
      <div>{children}</div>
    </div>
  );
}
