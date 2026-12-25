import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { ALERT_TONE, alertText, alertTone } from '../components/Alerts';
import { has, t } from './i18n';

/** Sunucunun gönderdiği her amir uyarısı konsolda metniyle ve rengiyle bilinir: kodlar sunucu kaynağından taranır. */
const API = join(__dirname, '../../../api/src');
const files = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((d) =>
    d.isDirectory() ? files(join(dir, d.name)) : d.name.endsWith('.ts') ? [join(dir, d.name)] : [],
  );
const codesIn = (src: string) => [...src.matchAll(/'(O-[A-Z0-9][A-Z0-9-]+)'/g)].map((m) => m[1]!);
/** Uyarı olmayan konsol kodları: hata, ekran, olay notu, metin ve adım anahtarları; 112 yetki hatası, öneri ve gerekçe metni. */
const NOT_ALERT =
  /^O-(ERR|UI|NOTE|SKIP|SCRIPT|STEP|TYPE|STATE|OUT|ASSESS|PLACE)-|^O-DISPATCH-(NOT-OWNER|HOSPITAL-MODE)$|^O-112-REASON-/;
const raising = files(API).filter((f) => /supervisorAlert|raiseAlert|SupervisorAlert\b/.test(readFileSync(f, 'utf8')));
const scanned = [...new Set(raising.flatMap((f) => codesIn(readFileSync(f, 'utf8'))))].filter(
  (c) => !NOT_ALERT.test(c),
);
const REQUIRED = [
  'O-112-DEADLINE',
  'O-NO-OPERATOR',
  'O-FIRST-CALL-LATE',
  'O-EMERGENCY-NO-112',
  'O-ALARM-DLQ',
  'O-ALARM-NO-EVENT',
  'O-CPAAS-DOWN',
  'O-INBOUND-WAITING',
  'O-INBOUND-AMBIGUOUS-LOST',
  'O-OPERATOR-OVERLOAD',
  'O-CLOSE-UNVERIFIED',
  'O-ENROLL-LIMIT',
  'O-DISPATCH-REMIND',
];

describe('sunucunun uyarı kodları', () => {
  it('tarama uyarıları gerçekten buluyor', () => {
    expect(REQUIRED.filter((c) => !scanned.includes(c))).toEqual([]);
  });
  it('her birinin katalog metni ve rengi var; tabloda eskimiş kod yok', () => {
    expect(scanned.filter((c) => !has(c))).toEqual([]);
    expect(scanned.filter((c) => !(c in ALERT_TONE))).toEqual([]);
    expect(Object.keys(ALERT_TONE).filter((c) => !has(c))).toEqual([]);
  });
  it.each(Object.keys(ALERT_TONE))('%s: kod ya da boş değişken ekrana düşmez', (code) => {
    for (const eventType of ['SOS', 'SYSTEM', 'PARTNER', 'CALLBACK']) {
      const text = alertText({ code, eventType });
      expect(text).not.toContain(code);
      expect(text).not.toMatch(/[{}]/);
      expect(text).not.toContain(t('O-UI-UNKNOWN'));
    }
  });
  it('bildirimde acil sayılan uyarı panoda da kırmızı', () => {
    const src = readFileSync(join(API, 'modules/webpush/webpush.service.ts'), 'utf8');
    const urgent = codesIn(/const URGENT[\s\S]*?\]\)/.exec(src)![0]);
    expect(urgent.length).toBeGreaterThan(10);
    expect(urgent.filter((c) => alertTone(c) !== 'danger')).toEqual([]);
  });
  it('bilinmeyen kod (sürüm farkı) kaybolmaz ve sakin görünmez', () => {
    expect(alertTone('O-HENUZ-YOK')).toBe('danger');
  });
});
