import { describe, expect, it } from 'vitest';

import type { SubscriptionView } from './flow';
import { t } from './i18n';
import {
  firstInvalid,
  formatPhone,
  memberLines,
  splitLabel,
  splitLead,
  splitList,
  splitNote,
  stageProgress,
  statusTone,
  validateBilling,
} from './present';

/** Katalog metni ekranda bölünür (başlık + açıklama, etiket + değer); hiçbir sözcük kaybolmaz ya da değişmez. */
const joined = (...parts: string[]) => parts.filter(Boolean).join(' ');

describe('katalog metninin sunumu', () => {
  it('ilk cümle başlık olur, kalanı açıklama', () => {
    const text = t('F-WEB-TRIAL', { days: 30 });
    const { lead, rest } = splitLead(text);
    expect(lead).toBe('İlk 30 gün ücretsiz deneme.');
    expect(joined(lead, rest)).toBe(text);
    expect(splitLead('Tek cümle.')).toEqual({ lead: 'Tek cümle.', rest: '' });
    expect(splitLead('Noktasız')).toEqual({ lead: 'Noktasız', rest: '' });
  });

  it('paket içeriği maddelere bölünür', () => {
    const items = splitList(t('F-WEB-PLAN-INCLUDES'));
    expect(items.length).toBeGreaterThan(1);
    expect(items.join(', ')).toBe(t('F-WEB-PLAN-INCLUDES'));
  });

  it('"Etiket: değer" satırı; değerdeki iki nokta bölünmez', () => {
    expect(splitLabel(t('F-WEB-PLAN-AMOUNT', { plan: 'Aylık', amount: '₺499,00' }))).toEqual({
      label: 'Paket:',
      value: 'Aylık, ₺499,00',
    });
    expect(splitLabel('Saat: 10:30')).toEqual({ label: 'Saat:', value: '10:30' });
    expect(splitLabel('Etiketsiz satır')).toEqual({ label: '', value: 'Etiketsiz satır' });
  });

  it('etiketteki parantezli örnek ayrılır', () => {
    for (const code of ['F-WEB-ELDER-NAME', 'F-WEB-ELDER-FULL-NAME', 'F-WEB-ADDRESS-LINE', 'F-WEB-MEMBERS-RELATION']) {
      const { main, note } = splitNote(t(code));
      expect(note).toMatch(/^\(.+\)$/);
      expect(joined(main, note)).toBe(t(code));
    }
    expect(splitNote('Adınız')).toEqual({ main: 'Adınız', note: '' });
  });
});

describe('telefon ve durum gösterimi', () => {
  it('E.164 numara okunur kümelere ayrılır; tanınmayan olduğu gibi kalır', () => {
    // Boşluklar bölünmez (U+00A0): numara satır sonunda ikiye ayrılmasın.
    const shown = (phone: string) => formatPhone(phone).split('\u00a0');
    expect(shown('+905551112233')).toEqual(['+90', '555', '111', '22', '33']);
    expect(shown('+902120000001')).toEqual(['+90', '212', '000', '00', '01']);
    expect(shown('+14155550100')).toEqual(['+1', '415', '555', '0100']);
    expect(shown('+90 212 000 00 00')).toEqual(['+90', '212', '000', '00', '00']);
    expect(formatPhone('112')).toBe('112');
    expect(formatPhone('')).toBe('');
  });

  it('durum tonu: abonelik sürüyor mavi (yeşil yalnız gerçek koruma); ödeme, iptal ve kapalı koruma dikkat', () => {
    const tone = (effectiveStatus: SubscriptionView['effectiveStatus']) => statusTone({ effectiveStatus });
    expect([tone('TRIAL'), tone('ACTIVE'), tone(null)]).toEqual(['info', 'info', 'info']);
    for (const s of ['CANCELING', 'PAYMENT_PENDING', 'SUSPENDED', 'CANCELED'] as const) expect(tone(s)).toBe('warn');
  });

  it('üye satırı: ad başlıkta, rol ve yakınlık altında; ad yoksa rol başlıkta', () => {
    expect(memberLines({ displayName: 'Mehmet', relation: 'Oğlu' }, 'Aile üyesi')).toEqual({
      title: 'Mehmet',
      detail: 'Aile üyesi · Oğlu',
    });
    expect(memberLines({ displayName: null, relation: 'Oğlu' }, 'Aile üyesi')).toEqual({
      title: 'Aile üyesi',
      detail: 'Oğlu',
    });
    expect(memberLines({ relation: null }, 'Aile üyesi')).toEqual({ title: 'Aile üyesi', detail: '' });
  });
});

describe('sihirbaz ilerlemesi ve hatalar', () => {
  it('ikinci adımın dört ekranı çizgiyi sırayla doldurur', () => {
    expect(stageProgress('plan')).toEqual({ step: 1, part: 0 });
    const parts = (['account', 'elder', 'phone', 'payment'] as const).map((s) => stageProgress(s));
    expect(parts.every((p) => p.step === 2)).toBe(true);
    expect(parts.map((p) => p.part)).toEqual([0.2, 0.4, 0.6, 0.8]);
  });

  it('odak ilk hatalı alana gider (ekran sırasıyla)', () => {
    expect(firstInvalid({ line: 'x', city: 'x' }, ['elderName', 'city', 'district', 'line'])).toBe('city');
    expect(firstInvalid({}, ['city'])).toBeUndefined();
  });

  it('fatura adresi hatası alanında gösterilir', () => {
    expect(validateBilling({ city: ' ', address: '' })).toEqual({ city: 'F-WEB-REQUIRED', address: 'F-WEB-REQUIRED' });
    expect(validateBilling({ city: 'İstanbul', address: 'Moda' })).toEqual({});
  });
});
