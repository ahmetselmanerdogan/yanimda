import { type ReactNode, useEffect, useRef, useState } from 'react';

let open = 0;
/** Ekranda açık pencere var mı: konsolun kısayolları arkadaki olaya işlemesin. */
export const modalOpen = () => open > 0;

const FOCUSABLE = 'a[href], button, input, select, textarea, [tabindex]:not([tabindex="-1"])';

/**
 * Pencerelerin ortak kabuğu: odak içeride döner (uçlardaki görünmez duraklar), pencere kapanınca açan öğeye geri gider.
 * Yerel `<dialog>` değil: konsolun genel klavye işleyicisi (Esc, Ctrl+1) pencere açıkken de çalışır.
 */
export function Modal({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [opener] = useState(() => (typeof document === 'undefined' ? null : (document.activeElement as HTMLElement)));
  useEffect(() => {
    open++;
    return () => {
      open--;
      const at = document.activeElement;
      if (opener?.isConnected && (!at || at === document.body)) opener.focus();
    };
  }, [opener]);
  const wrap = (to: 'first' | 'last') => () => {
    const xs = [...ref.current!.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
      (el) => !('edge' in el.dataset) && !el.matches(':disabled') && el.getClientRects().length > 0,
    );
    xs.at(to === 'first' ? 0 : -1)?.focus();
  };
  return (
    <div className="dialog-backdrop" ref={ref}>
      <span className="sr-only" tabIndex={0} data-edge="" onFocus={wrap('last')} />
      {children}
      <span className="sr-only" tabIndex={0} data-edge="" onFocus={wrap('first')} />
    </div>
  );
}
