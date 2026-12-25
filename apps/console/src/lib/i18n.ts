import catalog from '@yanimda/messages/tr.json';

interface Message {
  channel: string;
  text: string;
  action?: string;
}
const messages = catalog as Record<string, Message>;

/** Katalog metni (02 "Mesaj kataloğu"). Eksik değişken "bilinmiyor" olur (T-024: boş alan "bilinmiyor"). */
export function t(code: string, vars: Record<string, string | number | null | undefined> = {}): string {
  const m = messages[code];
  if (!m) {
    console.warn(`Mesaj kataloğunda yok: ${code}`);
    return code;
  }
  return m.text.replace(/\{(\w+)\}/g, (_, k: string) => {
    const v = vars[k];
    if (v === undefined || v === null || v === '') return messages['O-UI-UNKNOWN']?.text ?? '?';
    return typeof v === 'number' && !Number.isInteger(v) ? v.toLocaleString('tr-TR') : String(v); // 2,4 sn
  });
}

/** Katalog kaydının düğme metni (action). */
export function action(code: string): string {
  return messages[code]?.action ?? t(code);
}

export const has = (code: string) => code in messages;
/** Katalog metni `{alan}` yer tutucusu taşıyor mu (sunucu hatasında dolu `detail` tercih edilir). */
export const hasVars = (code: string) => /\{\w+\}/.test(messages[code]?.text ?? '');
