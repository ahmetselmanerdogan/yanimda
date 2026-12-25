import tokens from '@yanimda/ui-tokens/tokens.json';

const kebab = (s: string) => s.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);

/** packages/ui-tokens → CSS değişkenleri. Konsol gece vardiyası için koyudur (`color.console`): `--on-action` gibi. */
export function applyTheme(root: HTMLElement = document.documentElement) {
  const type = tokens.typography.console;
  const vars: Record<string, string> = {
    ...Object.fromEntries(Object.entries(tokens.color.console).map(([k, v]) => [`--${kebab(k)}`, v])),
    '--font-body': `${type.body}px`,
    '--font-table': `${type.table}px`,
    '--font-card-title': `${type.cardTitle}px`,
  };
  for (const [k, v] of Object.entries(vars)) root.style.setProperty(k, v);
}
