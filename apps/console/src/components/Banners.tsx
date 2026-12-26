import { action, t } from '../lib/i18n';
import type { Banner, BannerKind } from '../lib/ops';

const ACTIONS: Partial<Record<BannerKind, true>> = {
  'not-responding': true,
  'sound-off': true,
  'sound-check': true,
};

/** T-108 kalıcı bantlar: üst barın altında, kapatma düğmesi yok; neden düzelince kalkar. */
export function Banners({
  items,
  error,
  onAction,
}: {
  items: Banner[];
  /** Son işlemin hatası; telefonda kuyruk ya da kişi bölmesi açıkken olay kartındaki ileti görünmez. */
  error?: string | null;
  onAction?(k: BannerKind): void;
}) {
  if (!items.length && !error) return null;
  return (
    <div className="banners" data-testid="banners">
      {error && (
        <p className="banner danger" role="alert">
          {error}
        </p>
      )}
      {items.map((b) => (
        <p key={b.kind} className={`banner ${b.tone}`} role="alert" data-testid={`banner-${b.kind}`}>
          <span>{t(b.code, { n: b.n })}</span>
          {ACTIONS[b.kind] && onAction && (
            <button type="button" onClick={() => onAction(b.kind)}>
              {action(b.code)}
            </button>
          )}
        </p>
      ))}
    </div>
  );
}
