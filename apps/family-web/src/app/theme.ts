import tokens from '@yanimda/ui-tokens/tokens.json';

const vars = (theme: Record<string, string>) =>
  Object.entries(theme)
    .map(([k, v]) => `--${k.replace(/[A-Z]/g, (x) => `-${x.toLowerCase()}`)}:${v}`)
    .join(';');

/** packages/ui-tokens → CSS değişkenleri: açık / koyu tema (`color.app`), dolgu renkleri, yazı, köşe ve dokunma ölçüsü. */
export function themeCss(): string {
  const { color: c, typography, shape, touch } = tokens;
  const f = typography.family;
  const fixed = {
    brand: c.brand,
    safe: c.safe,
    help: c.help,
    attention: c.attention,
    'fs-title': `${f.title}px`,
    'fs-heading': `${f.heading}px`,
    'fs-body': `${f.body}px`,
    'fs-caption': `${f.caption}px`,
    'fs-button': `${f.button}px`,
    'r-card': `${shape.card}px`,
    'r-control': `${shape.control}px`,
    touch: `${touch.phoneMinDp}px`,
  };
  return `:root{color-scheme:light dark;${vars(fixed)};${vars(c.app.light)}}
@media (prefers-color-scheme: dark){:root{${vars(c.app.dark)}}}`;
}
