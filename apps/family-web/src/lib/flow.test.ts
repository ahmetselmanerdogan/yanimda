import catalog from '@yanimda/messages/tr.json';
import { describe, expect, it } from 'vitest';

import {
  type AccountForm,
  cancellable,
  cancelNotice,
  cancelQuestion,
  closedLine,
  closeUndoable,
  errorCode,
  formatPrice,
  needsPayment,
  normalizePhone,
  planLines,
  restartable,
  restartHint,
  statusLine,
  type SubscriptionView,
  validateAccount,
  validateElder,
} from './flow';

const ok: AccountForm = {
  firstName: 'Ayşe',
  lastName: 'Yılmaz',
  email: 'ayse@example.com',
  phone: '0532 111 22 33',
  elderName: 'Fatma Hanım',
  elderFullName: 'Fatma Yılmaz',
  city: 'İstanbul',
  district: 'Kadıköy',
  line: 'Moda Cd. No:1 D:4',
  kvkkRead: true,
  explicitConsent: true,
};

const view = (over: Partial<SubscriptionView> = {}): SubscriptionView => ({
  id: 's',
  protectedPersonId: 'p',
  plan: 'STANDARD',
  countryCode: 'TR',
  status: 'ACTIVE',
  effectiveStatus: 'ACTIVE',
  protectionActive: true,
  until: null,
  trialEndsAt: null,
  canceledAt: null,
  provider: 'IYZICO',
  paymentMethodOnFile: true,
  renewsAt: '2026-12-20T09:00:00Z',
  cancelAt: null,
  cancelUndoable: false,
  amountMinor: 49_900,
  currency: 'TRY',
  closed: null,
  ...over,
});

describe('kayıt akışı yardımcıları', () => {
  it('telefon E.164', () => {
    expect(normalizePhone('0532 111 22 33', 'TR')).toBe('+905321112233');
    expect(normalizePhone('5321112233', 'TR')).toBe('+905321112233');
    expect(normalizePhone('(415) 555-0100', 'US')).toBe('+14155550100');
    expect(normalizePhone('0090 532 111 22 33', 'TR')).toBe('+905321112233');
  });

  it('doğrulama: rıza ve aydınlatma zorunlu, e-posta ve telefon biçimi', () => {
    expect(validateAccount(ok, 'TR')).toEqual({});
    expect(validateElder(ok)).toEqual({});
    expect(validateElder({ ...ok, explicitConsent: false, kvkkRead: false })).toEqual({
      explicitConsent: 'F-WEB-REQUIRED',
      kvkkRead: 'F-WEB-REQUIRED',
    });
    expect(validateAccount({ ...ok, email: 'x@y', phone: '12' }, 'TR')).toEqual({
      email: 'F-WEB-ERROR-INVALID',
      phone: 'F-WEB-ERROR-INVALID',
    });
  });

  it('korunan kişinin il, ilçe ve açık adresi zorunlu (yardım bu adrese yönlendirilir)', () => {
    expect(validateElder({ ...ok, city: '', district: ' ', line: '', elderFullName: '' })).toEqual({
      city: 'F-WEB-REQUIRED',
      district: 'F-WEB-REQUIRED',
      line: 'F-WEB-REQUIRED',
      elderFullName: 'F-WEB-REQUIRED',
    });
    expect(validateElder({ ...ok, line: 'x'.repeat(201) })).toEqual({ line: 'F-WEB-ERROR-INVALID' });
  });

  it('sunucunun açıklayıcı kodu genel iletiye inmez; bilinmeyen ve değişkenli kod iner', () => {
    const shown = [
      ['F-ERR-PHONE-NOT-VERIFIED', 409, 'checkout'],
      ['F-ERR-SIGNUP-OFF', 503, 'signup'],
      ['F-ERR-PROVINCE-OFF', 409, 'signup'],
      ['F-ERR-CONTRACT-CONSENT', 400, 'checkout'],
      ['F-ERR-CANCEL-UNDO-OFF', 409, 'other'],
      ['F-ERR-ACCOUNT-CLOSED', 409, 'checkout'],
      ['F-ERR-OPTOUT-USED', 410, 'other'],
    ] as const;
    for (const [code, status, step] of shown) {
      expect(errorCode(status, step, code)).toBe(code);
      expect((catalog as Record<string, { text: string }>)[code]!.text, code).not.toMatch(/\{/);
    }
    expect(errorCode(500, 'other', 'F-ERR-BILINMEYEN')).toBe('F-WEB-ERROR');
    expect(errorCode(409, 'signup', undefined)).toBe('F-WEB-ERROR-EMAIL-TAKEN');
  });

  it('hata ve durum kodları katalogda', () => {
    const codes = [
      errorCode(409, 'signup'),
      errorCode(400, 'verify'),
      errorCode(429, 'checkout'),
      errorCode(502, 'checkout'),
      errorCode(500, 'other'),
      ...(['TRIAL', 'ACTIVE', 'CANCELING', 'PAYMENT_PENDING', 'SUSPENDED', 'CANCELED'] as const).map(
        (s) => statusLine({ effectiveStatus: s, until: null }).code,
      ),
      ...validateAccount({ ...ok, firstName: '', email: 'x' }, 'TR').firstName!.split(' '),
    ];
    for (const c of codes) expect(catalog).toHaveProperty([c]);
    expect(errorCode(409, 'signup')).toBe('F-WEB-ERROR-EMAIL-TAKEN');
  });

  it('düğmeler', () => {
    expect(needsPayment({ status: 'PAST_DUE' })).toBe(true);
    expect(needsPayment({ status: 'ACTIVE' })).toBe(false);
    expect(cancellable({ status: 'CANCELED' })).toBe(false);
    // İptali süren abonelikte ne iptal ne ödeme; kapatılan hesapta hiçbiri.
    const canceling = view({ cancelAt: '2026-12-20T09:00:00Z' });
    expect([cancellable(canceling), needsPayment(canceling), restartable(canceling)]).toEqual([false, false, false]);
    const closed = { reason: 'OTHER', pending: false, purgeAt: '2026-12-20T09:00:00Z' } as const;
    expect(needsPayment(view({ status: 'PAST_DUE', closed }))).toBe(false);
    expect(restartable(view({ status: 'CANCELED' }))).toBe(true);
    expect(restartable(view({ status: 'CANCELED', closed }))).toBe(true);
    expect(restartable(view({ status: 'CANCELED', closed: { ...closed, pending: true } }))).toBe(false);
    expect(restartable(view({ status: 'CANCELED', closed: { ...closed, reason: 'DECEASED' } }))).toBe(false);
  });

  it('kapatmaktan vazgeçme yalnız istek beklerken; kapatılmış hesapta saat yeniden eşleştirilir', () => {
    const closed = { reason: 'OTHER', pending: true, purgeAt: '2026-12-20T09:00:00Z' } as const;
    expect(closeUndoable(view({ closed }))).toBe(true);
    expect(closeUndoable(view({ closed: null }))).toBe(false);
    expect(closeUndoable(view({ status: 'CANCELED', closed: { ...closed, pending: false } }))).toBe(false);
    expect(restartHint(view({ status: 'CANCELED' }))).toBe('F-WEB-RESTART-HINT');
    expect(restartHint(view({ status: 'CANCELED', closed: { ...closed, pending: false } }))).toBe(
      'F-WEB-RESTART-HINT-CLOSED',
    );
  });

  it('iptal sorusu ve bildirimi: ödenmiş dönemde koruma sonuna kadar sürer, denemede hemen kapanır', () => {
    expect(cancelQuestion(view())).toEqual({ code: 'F-WEB-CANCEL-CONFIRM-PAID', vars: { date: '20 Aralık 2026' } });
    expect(cancelQuestion(view({ status: 'TRIAL', renewsAt: null })).code).toBe('F-WEB-CANCEL-CONFIRM');
    expect(cancelNotice(view({ cancelAt: '2026-12-20T09:00:00Z' }))).toEqual({
      code: 'F-WEB-CANCELED-PAID',
      vars: { date: '20 Aralık 2026' },
    });
    expect(cancelNotice(view({ status: 'CANCELED' })).code).toBe('F-WEB-CANCELED');
  });

  it('paket ve tarih satırları; iptal edilmişse sonraki ödeme yazılmaz', () => {
    expect(planLines(view()).map((x) => x.code)).toEqual(['F-WEB-PLAN-AMOUNT', 'F-WEB-NEXT-CHARGE']);
    expect(planLines(view())[0]!.vars.plan).toBe('Aylık');
    expect(planLines(view({ cancelAt: '2026-12-20T09:00:00Z' })).map((x) => x.code)).toEqual(['F-WEB-PLAN-AMOUNT']);
    const trial = view({ status: 'TRIAL', renewsAt: null, trialEndsAt: '2026-12-01T09:00:00Z' });
    expect(planLines(trial).map((x) => x.code)).toEqual(['F-WEB-PLAN-AMOUNT', 'F-WEB-TRIAL-END']);
    expect(planLines(view({ status: 'CANCELED' }))).toEqual([]);
  });

  it('kapatılan hesap: vefatta yalnız başsağlığı', () => {
    const c = { reason: 'DECEASED', pending: false, purgeAt: '2026-12-20T09:00:00Z' } as const;
    expect(closedLine(c)).toEqual({ code: 'F-UI-CONDOLENCE', vars: {} });
    expect(closedLine({ ...c, reason: 'CARE_HOME' })).toEqual({
      code: 'F-WEB-CLOSED',
      vars: { date: '20 Aralık 2026' },
    });
    expect(closedLine({ ...c, pending: true }).code).toBe('F-WEB-CLOSE-PENDING');
  });

  it('fiyat biçimi', () => {
    expect(formatPrice(39_900, 'TRY')).toMatch(/399/);
    expect(formatPrice(2_900, 'USD', 'en-US')).toBe('$29.00');
  });

  it('web akışının kullandığı her F-WEB-* kodu katalogda', async () => {
    const { readdirSync, readFileSync, statSync } = await import('node:fs');
    const { join } = await import('node:path');
    const walk = (d: string): string[] =>
      readdirSync(d).flatMap((n) => (statSync(join(d, n)).isDirectory() ? walk(join(d, n)) : [join(d, n)]));
    const root = join(__dirname, '..');
    const used = new Set<string>();
    for (const f of walk(root).filter((f) => /\.(tsx?)$/.test(f) && !f.endsWith('.test.ts')))
      for (const m of readFileSync(f, 'utf8').matchAll(/'(F-WEB-[A-Z0-9_-]+|F-SUB-[A-Z-]+)'/g)) used.add(m[1]!);
    expect(used.size).toBeGreaterThan(20);
    for (const c of used) expect(catalog, c).toHaveProperty([c]);
  });
});
