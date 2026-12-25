import type { StepResult } from '@yanimda/contracts';

/** Klavye kısayolları (E-10). Saf eşleme; test edilir. */
/** Odak bir yazı alanında mı (kısayollar ve odak taşıma bunu bozmaz). */
export const isEditing = (el: Element | null) =>
  !!el &&
  (el.tagName === 'TEXTAREA' ||
    el.tagName === 'SELECT' ||
    (el.tagName === 'INPUT' && (el as HTMLInputElement).type !== 'radio'));

/** `dialog`: küçük pencere açık (mola, hoparlör, devir …): yalnız Esc ve Ctrl+1. */
export type Mode = 'normal' | 'assess' | 'skip' | 'close' | 'escalate' | 'note' | 'dialog';
export type Command =
  | { kind: 'up' }
  | { kind: 'down' }
  | { kind: 'claim' }
  | { kind: 'call' }
  | { kind: 'result'; result: Exclude<StepResult, 'SKIPPED'> }
  | { kind: 'skip' }
  | { kind: 'assess'; assessment: 'OK' | 'EMERGENCY' | 'CONTINUE' }
  /** T-108: yakın kişinin yanında mı (değerlendirme sırasında E / H). */
  | { kind: 'withPerson'; value: boolean }
  | { kind: 'note' }
  | { kind: 'handover' }
  | { kind: 'close' }
  | { kind: 'escalate' }
  | { kind: 'escape' };

export interface KeyInput {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  /** Odak metin alanında mı (textarea/input/select)? */
  editing: boolean;
}

const RESULTS: Record<string, Exclude<StepResult, 'SKIPPED' | 'REACHED'>> = {
  '2': 'NO_ANSWER',
  '3': 'BUSY',
  '4': 'WRONG_NUMBER',
  // T-087: otomatik cevaplı cihaz araması sessiz (olası acil durum)
  '6': 'SILENT',
};

export function commandFor(e: KeyInput, mode: Mode): Command | null {
  if (e.key === 'Escape') return { kind: 'escape' };
  if ((e.ctrlKey || e.metaKey) && e.key === '1') return { kind: 'escalate' };
  if (e.editing || e.ctrlKey || e.metaKey || e.altKey) return null;
  if (mode === 'assess') {
    if (e.key === '1') return { kind: 'assess', assessment: 'OK' };
    if (e.key === '2') return { kind: 'assess', assessment: 'EMERGENCY' };
    if (e.key === '3') return { kind: 'assess', assessment: 'CONTINUE' };
    if (e.key === 'e' || e.key === 'E') return { kind: 'withPerson', value: true };
    if (e.key === 'h' || e.key === 'H') return { kind: 'withPerson', value: false };
    return null;
  }
  if (mode !== 'normal') return null;
  switch (e.key) {
    case 'ArrowUp':
      return { kind: 'up' };
    case 'ArrowDown':
      return { kind: 'down' };
    case 'Enter':
      return { kind: 'claim' };
    case 'a':
    case 'A':
      return { kind: 'call' };
    case '1':
      return { kind: 'result', result: 'REACHED' };
    case '5':
      return { kind: 'skip' };
    case 'n':
    case 'N':
      return { kind: 'note' };
    case 'c':
    case 'C':
      return { kind: 'close' };
    case 'd':
    case 'D':
      return { kind: 'handover' };
  }
  const r = RESULTS[e.key];
  return r ? { kind: 'result', result: r } : null;
}
