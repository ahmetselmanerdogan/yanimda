import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { t } from '@yanimda/messages';
import { describe, expect, it } from 'vitest';

import { deliveryFor } from '../src/modules/notify/policy';
import { smsParts } from './support/sms-parts';

/**
 * T-106 katalog dil denetimleri (packages/messages/SOZLUK.md). Aileye ve yaşlıya giden her söz doğru, kısa ve çıkış
 * yolu gösteren olsun: ek uyumsuzluğu, teknik söz, İngilizce metin, SMS/push/ses metninde adres ve doğrulanmamış
 * iddia burada yakalanır. `dev: true` metinler yalnız geliştirme ekranlarındadır, dil denetimine girmez.
 */
interface Entry {
  channel: string;
  text: string;
  action?: string;
  sms?: string;
  voice?: string;
  dev?: boolean;
}
const ROOT = join(__dirname, '../../..');
const raw = readFileSync(join(ROOT, 'packages/messages/tr.json'), 'utf8');
const catalog = JSON.parse(raw) as Record<string, Entry>;
const entries = Object.entries(catalog);
/** Yaşlının ve ailenin gördüğü / duyduğu metinler (konsol ve API geliştirici metni değil). */
const PEOPLE = new Set(['watch', 'phone', 'family', 'voice', 'sms', 'auth']);
const people = entries.filter(([, v]) => PEOPLE.has(v.channel) && !v.dev);
const strings = (v: Entry) => [v.text, v.action, v.sms, v.voice].filter((s): s is string => s !== undefined);
const hits = (list: [string, Entry][], re: RegExp) =>
  list.filter(([, v]) => strings(v).some((s) => re.test(s))).map(([k]) => k);

/** Olay anında SMS ve sesle giden kodlar. */
const EMERGENCY = ['F-EVT-FALL', 'F-EVT-SOS', 'F-EVT-112', 'F-NO-OPERATOR', 'F-EVT-UNREACHABLE', 'F-EVT-EMERGENCY'];
/** Aileden iş isteyen acil metin: "kendisini arayın, sonra 112" tek parçaya sığmaz. */
const ASKS_FAMILY = new Set(['F-NO-OPERATOR', 'F-EVT-UNREACHABLE', 'F-EVT-EMERGENCY']);

describe('katalog biçimi', () => {
  it('aynı anahtar iki kez yazılmamış (JSON.parse sonuncuyu sessizce seçer; dal birleştirme kazası)', () => {
    const keys = [...raw.matchAll(/^ {2}"([^"]+)": \{/gm)].map((m) => m[1]!);
    expect(keys.filter((k, i) => keys.indexOf(k) !== i)).toEqual([]);
    expect(keys).toHaveLength(entries.length);
  });

  it('yalnız bilinen alanlar; sms/voice/dev doğru türde', () => {
    const known = new Set(['channel', 'text', 'action', 'sms', 'voice', 'dev']);
    const bad = entries.filter(
      ([, v]) =>
        Object.keys(v).some((f) => !known.has(f)) ||
        [v.sms, v.voice].some((s) => s !== undefined && (typeof s !== 'string' || !s.trim())) ||
        (v.dev !== undefined && v.dev !== true),
    );
    expect(bad.map(([k]) => k)).toEqual([]);
  });

  it('kanal metni ana metindeki dışında yer tutucu kullanmaz', () => {
    const vars = (s = '') => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]!);
    const bad = entries.filter(([, v]) => [...vars(v.sms), ...vars(v.voice)].some((x) => !vars(v.text).includes(x)));
    expect(bad.map(([k]) => k)).toEqual([]);
  });
});

describe('Türkçe', () => {
  it("ada ek getirilmez: {name}'ın her adda yanlış okunur (Mehmet'ın); {name}: … kalıbı kullanılır", () => {
    expect(hits(entries, /\{(name|contact|owner)\}['’]/)).toEqual([]);
  });

  it('yaşlı ve aile metninde "SOS", "okuma" (ölçüm) ve "tekrar dene" (yeniden dene) yok', () => {
    expect(hits(people, /\bSOS\b/)).toEqual([]);
    expect(hits(people, /(^|[^\p{L}])okuma/iu)).toEqual([]);
    expect(hits(people, /tekrar dene/i)).toEqual([]);
  });

  it('İngilizce metin yok', () => {
    const english =
      /\b(the|and|is|are|was|please|error|errors|internal|failed|failure|invalid|required|missing|unknown|try|again|found|server|bad|request|unauthorized|forbidden|must|value|empty|loading|retry|cancel|submit|save|close)\b/i;
    const plain = entries.filter(([, v]) => strings(v).some((s) => english.test(s.replace(/\{\w+\}/g, ''))));
    expect(plain.map(([k]) => k)).toEqual([]);
  });

  it('aileye çıkan hata metninde alan adı ya da biçim kısaltması yok (sleepWindow, E.164, SS:DD)', () => {
    const errors = entries.filter(([k]) => /^F-(ERR|WEB-ERROR|MEMBER)-/.test(k));
    expect(errors.length).toBeGreaterThan(50);
    // camelCase, noktalı alan yolu, E.164, SS:DD, true/false
    expect(
      hits(errors, /\b[a-z]+[A-Z]\w*|\b[a-z]+\.[a-z]+\b|E\.164|SS:DD|true\/false|\bendpoint\b|\bwindow\b/),
    ).toEqual([]);
  });
});

describe('doğruluk: sistemin o anda bilmediği söylenmez', () => {
  it('"operatör hatta", "ambulans yolda", "{name} iyi", "telefonunuz sizi koruyor" hiçbir metinde yok', () => {
    expect(
      hits(people, /operatör(ümüz)? hatta|ambulans yolda|\{name\} iyi|telefonunuz sizi koruyor|her zaman çalışır/i),
    ).toEqual([]);
  });

  it('adres SMS / push / sesle gitmez (aile-10): {address} yalnız operatör metninde', () => {
    expect(
      hits(
        entries.filter(([k]) => !k.startsWith('O-')),
        /\{address\}/,
      ),
    ).toEqual([]);
  });

  it("koruma ya da bağlantı yokken çıkış yolu söylenir: 112'yi arayın", () => {
    for (const k of [
      'P-SOS-QUEUED',
      'P-HOME-UNPROTECTED',
      'P-COVERAGE-NONE',
      'W-STATUS-NO-LINK',
      'W-SUB-OFF',
      'P-SUB-OFF',
      'A-ERR-INTERNAL',
      'V-COVERAGE-NONE',
      'F-NO-OPERATOR',
      'F-EVT-UNREACHABLE',
      'F-EVT-EMERGENCY',
      'F-WELLNESS-MISSED',
      'F-WELLNESS-NOT-CALLED',
    ])
      expect(catalog[k]!.text, k).toContain("112'yi arayın");
  });

  it('yalnız telefon korurken düşme algılamanın kapalı olduğu söylenir', () => {
    for (const k of [
      'P-HOME-PHONE',
      'P-HOME-PHONE-ONLY',
      'P-COVERAGE-PHONE_ONLY',
      'P-HOME-WATCH-OFF',
      'P-HOME-WATCH-BATTERY',
    ])
      expect(catalog[k]!.text, k).toMatch(
        /^Yardım düğmesi telefonunuzda çalışıyor\. Düşme algılama kapalı: saatinizi /,
      );
  });
});

describe('kanal metinleri (icerik-8, icerik-9)', () => {
  const name = 'Ayşe K.';
  const longName = 'Muhammed Abdurrahman Karaosmanoğlu';

  it('acil kodların SMS metni "Yanımda:" ile başlar; kısa adla tek, uzun adla en çok 2 parça', () => {
    for (const code of EMERGENCY) {
      const sms = (n: string) => t(code, 'tr', { name: n }, { channel: 'sms' });
      expect(catalog[code]!.sms, code).toMatch(/^Yanımda: /);
      expect(smsParts(sms(longName)), code).toBeLessThanOrEqual(2);
      if (!ASKS_FAMILY.has(code)) expect(smsParts(sms(name)), code).toBe(1);
    }
  });

  it('kendi SMS metni olmayan bildirimler de (yedek SMS) en çok 2 parça', () => {
    const vars = { name, hours: 4, min: 90, pct: 15, days: 7, n: 5, count: 3, windowDays: 30, hospital: 'Şehir H.' };
    const sent = entries.filter(
      ([k, v]) =>
        v.channel === 'family' &&
        /^F-(?!UI-|WEB-|ERR-|MEMBER-|VITAL-WELLNESS-NOTE)/.test(k) &&
        deliveryFor(k).smsFallbackSec,
    );
    expect(sent.length).toBeGreaterThan(15);
    const long = sent
      .map(([k]) => [k, smsParts(t(k, 'tr', vars, { channel: 'sms' }))])
      .filter(([, n]) => Number(n) > 2);
    expect(long).toEqual([]);
  });

  it('acil kodların ses metni servis adıyla başlar, ana cümle iki kez geçer', () => {
    const INTRO = 'Yanımda acil yardım servisinden arıyoruz. ';
    const AGAIN = 'Tekrar ediyorum: ';
    for (const code of EMERGENCY) {
      const v = catalog[code]!.voice!;
      expect(v, code).toMatch(new RegExp(`^${INTRO}`));
      const [first, second] = v.slice(INTRO.length).split(` ${AGAIN}`);
      expect(second, code).toBe(first);
    }
    expect(catalog['V-NOTICE-KEYS']!.text).toBe("Duyduysanız 1'e basın. Tekrar dinlemek için 2'ye basın.");
  });

  it('SMS kanalı metinleri (kod, davet) tek parça', () => {
    expect(smsParts(t('S-INVITE', 'tr', { code: '123456' }))).toBe(1);
    expect(smsParts(t('S-SIGNUP-CODE', 'tr', { code: '123456' }))).toBe(1);
  });

  it('t(): kanal metni yoksa ana metne düşer; eski imza değişmedi', () => {
    expect(t('F-BAT-10', 'tr', { name }, { channel: 'sms' })).toBe(t('F-BAT-10', 'tr', { name }));
    expect(t('F-EVT-SOS', 'tr', { name })).toBe(`${name} yardım istedi. Operatörümüz şimdi kendisini arayacak.`);
    expect(t('F-EVT-SOS', 'tr', { name }, { channel: 'voice' })).not.toBe(t('F-EVT-SOS', 'tr', { name }));
  });
});

describe('SMS parça sayacı', () => {
  it('GSM-7 160/153, Türkçe harfle UCS-2 70/67', () => {
    expect(smsParts('a'.repeat(160))).toBe(1);
    expect(smsParts('a'.repeat(161))).toBe(2);
    expect(smsParts('ş' + 'a'.repeat(69))).toBe(1);
    expect(smsParts('ş' + 'a'.repeat(70))).toBe(2);
    expect(smsParts('ş' + 'a'.repeat(134))).toBe(3);
    // Genişletme tablosundaki € iki yer tutar.
    expect(smsParts('€'.repeat(80))).toBe(1);
    expect(smsParts('€'.repeat(81))).toBe(2);
  });
});

describe('geliştirme metinleri', () => {
  const DEV = /^(F-WEB-DEV-|F-WEB-FAKE-|O-UI-PHONE-FAKE$|F-ERR-FAKE-|W-TEST-(?!MONTHLY))/;
  it('dev: true yalnız geliştirme ve sahte sağlayıcı ekranlarında', () => {
    expect(entries.filter(([k, v]) => DEV.test(k) !== (v.dev === true)).map(([k]) => k)).toEqual([]);
  });

  it('üretim metninde "sahte" ya da "geliştirme" geçmez', () => {
    expect(
      hits(
        entries.filter(([, v]) => !v.dev),
        /\bsahte\b|geliştirme/i,
      ),
    ).toEqual([]);
  });
});

/** Kodda `fail(X, 'KOD')` / `t('KOD')` değişkensiz çağrılıyorsa metinde yer tutucu olamaz (ekrana `{hours}` düşer). */
describe('yer tutucular', () => {
  function sources(dir: string): string[] {
    return readdirSync(dir).flatMap((n) => {
      const p = join(dir, n);
      return statSync(p).isDirectory() ? sources(p) : p.endsWith('.ts') ? [readFileSync(p, 'utf8')] : [];
    });
  }
  it('fail() değişkensiz çağrıldığında metin yer tutucusuz', () => {
    const src = sources(join(__dirname, '../src')).join('\n');
    const calls = [...src.matchAll(/\bfail\(\s*[\w.]+,\s*'([A-Z]-[A-Z0-9_-]+)'\s*\)/g)].map((m) => m[1]!);
    expect(calls.length).toBeGreaterThan(100);
    expect([...new Set(calls)].filter((c) => /\{\w+\}/.test(catalog[c]?.text ?? ''))).toEqual([]);
  });
});
