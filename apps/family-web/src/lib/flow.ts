/**
 * T-060 kayıt akışının saf yardımcıları (birim testli): telefon normalleştirme, alan doğrulama, fiyat biçimi,
 * API hatası → katalog kodu, abonelik durumu → katalog kodu.
 */
import { t } from './i18n';

export type Country = 'TR' | 'US';

export interface AccountForm {
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
  elderName: string;
  elderFullName: string;
  city: string;
  district: string;
  line: string;
  kvkkRead: boolean;
  explicitConsent: boolean;
}

export type FieldErrors = Partial<Record<keyof AccountForm, string>>;

const E164 = /^\+[1-9]\d{6,14}$/;
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,255}\.[^\s@]{2,}$/;

/** "0532 111 22 33" / "5321112233" (TR), "(415) 555-0100" (US) → E.164. Tanınmazsa olduğu gibi (boşluksuz). */
export function normalizePhone(input: string, country: Country): string {
  const raw = input.replace(/[\s()\-.]/g, '');
  if (raw.startsWith('+')) return raw;
  if (raw.startsWith('00')) return `+${raw.slice(2)}`;
  if (country === 'TR') {
    if (/^0\d{10}$/.test(raw)) return `+90${raw.slice(1)}`;
    if (/^5\d{9}$/.test(raw)) return `+90${raw}`;
  }
  if (country === 'US') {
    if (/^\d{10}$/.test(raw)) return `+1${raw}`;
    if (/^1\d{10}$/.test(raw)) return `+${raw}`;
  }
  return raw;
}

const required = (f: AccountForm, e: FieldErrors) => (k: keyof AccountForm, max: number) => {
  const v = String(f[k]).trim();
  if (!v) e[k] = 'F-WEB-REQUIRED';
  else if (v.length > max) e[k] = 'F-WEB-ERROR-INVALID';
};

/** Hesap sahibinin bilgileri (davetli kaydı da aynı alanları kullanır). */
export function validateAccount(
  f: Pick<AccountForm, 'firstName' | 'lastName' | 'email' | 'phone'>,
  country: Country,
): FieldErrors {
  const e: FieldErrors = {};
  const req = required(f as AccountForm, e);
  req('firstName', 60);
  req('lastName', 60);
  if (!f.email.trim()) e.email = 'F-WEB-REQUIRED';
  else if (!EMAIL.test(f.email.trim())) e.email = 'F-WEB-ERROR-INVALID';
  if (!f.phone.trim()) e.phone = 'F-WEB-REQUIRED';
  else if (!E164.test(normalizePhone(f.phone, country))) e.phone = 'F-WEB-ERROR-INVALID';
  return e;
}

/** Korunan kişi: ad, adres (yardım bu adrese yönlendirilir; il, ilçe ve açık adres zorunlu) ve rızalar. */
export function validateElder(f: AccountForm): FieldErrors {
  const e: FieldErrors = {};
  const req = required(f, e);
  req('elderName', 100);
  req('elderFullName', 100);
  req('city', 60);
  req('district', 60);
  req('line', 200);
  if (!f.kvkkRead) e.kvkkRead = 'F-WEB-REQUIRED';
  if (!f.explicitConsent) e.explicitConsent = 'F-WEB-REQUIRED';
  return e;
}

export function formatPrice(amountMinor: number, currency: string, locale = 'tr-TR'): string {
  return new Intl.NumberFormat(locale, { style: 'currency', currency, maximumFractionDigits: 2 }).format(
    amountMinor / 100,
  );
}

export function formatDate(iso: string | null | undefined, locale = 'tr-TR'): string {
  if (!iso) return '';
  return new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'long', year: 'numeric' }).format(new Date(iso));
}

/** Sunucunun, kullanıcıya olduğu gibi gösterilen kodları (değişkensiz metinler). Diğerleri genel iletiye iner. */
const SHOWN: ReadonlySet<string> = new Set([
  'F-ERR-SIGNUP-OFF',
  'F-ERR-PROVINCE-OFF',
  'F-ERR-PHONE-NOT-VERIFIED',
  'F-ERR-PHONE-ALREADY-VERIFIED',
  'F-ERR-CONTRACT-CONSENT',
  'F-ERR-ACCOUNT-CLOSED',
  'F-ERR-SUB-ACTIVE',
  'F-ERR-SUB-NOT-CANCELING',
  'F-ERR-CANCEL-UNDO-OFF',
  'F-ERR-KVKK-VERSION',
  'F-ERR-REAUTH',
  'F-ERR-OPTOUT-INVALID',
  'F-ERR-OPTOUT-USED',
]);

/** Sağlayıcı/API hatası → kullanıcıya gösterilecek katalog kodu. `step`: hangi çağrıda; `code`: sunucunun kodu. */
export function errorCode(
  status: number,
  step: 'signup' | 'verify' | 'checkout' | 'cancel' | 'other',
  code?: string,
): string {
  if (code && SHOWN.has(code)) return code;
  if (status === 429) return 'F-WEB-ERROR-TOO-MANY';
  if (step === 'signup' && status === 409) return 'F-WEB-ERROR-EMAIL-TAKEN';
  if (step === 'signup' && status === 400) return 'F-WEB-ERROR-INVALID';
  if (step === 'verify' && (status === 400 || status === 410)) return 'F-WEB-ERROR-CODE';
  if (step === 'checkout' && status === 502) return 'F-WEB-PAY-FAILED';
  return 'F-WEB-ERROR';
}

export type EffectiveStatus = 'TRIAL' | 'ACTIVE' | 'CANCELING' | 'PAYMENT_PENDING' | 'SUSPENDED' | 'CANCELED' | null;

export interface SubscriptionView {
  id: string;
  protectedPersonId: string;
  plan: string;
  countryCode: Country;
  status: 'TRIAL' | 'ACTIVE' | 'PAST_DUE' | 'CANCELED';
  effectiveStatus: EffectiveStatus;
  protectionActive: boolean;
  until: string | null;
  trialEndsAt: string | null;
  canceledAt: string | null;
  provider: 'IYZICO' | 'STRIPE' | 'FAKE' | null;
  paymentMethodOnFile: boolean;
  /** Sonraki tahsilat (ödenmiş ve iptal edilmemiş abonelik). */
  renewsAt: string | null;
  /** İptal edildi; koruma bu ana kadar sürer. */
  cancelAt: string | null;
  cancelUndoable: boolean;
  amountMinor: number | null;
  currency: string | null;
  closed: { reason: CloseReason; pending: boolean; purgeAt: string } | null;
}

export const CLOSE_REASONS = ['DECEASED', 'CARE_HOME', 'OTHER'] as const;
export type CloseReason = (typeof CLOSE_REASONS)[number];

/** Paket ve tarih satırları: tutar, deneme bitişi, sonraki ödeme (iptal edilmişse ya da kapalıysa ödeme satırı yok). */
export function planLines(v: SubscriptionView): { code: string; vars: Record<string, string> }[] {
  if (v.status === 'CANCELED' || v.amountMinor === null || !v.currency) return [];
  const amount = formatPrice(v.amountMinor, v.currency, v.countryCode === 'US' ? 'en-US' : 'tr-TR');
  const lines: { code: string; vars: Record<string, string> }[] = [
    { code: 'F-WEB-PLAN-AMOUNT', vars: { plan: t(`F-WEB-PLAN-${v.plan}`), amount } },
  ];
  if (v.status === 'TRIAL' && v.trialEndsAt)
    lines.push({ code: 'F-WEB-TRIAL-END', vars: { date: formatDate(v.trialEndsAt) } });
  if (v.renewsAt && !v.cancelAt)
    lines.push({ code: 'F-WEB-NEXT-CHARGE', vars: { date: formatDate(v.renewsAt), amount } });
  return lines;
}

/** Hesap kapatıldıysa satır: vefatta yalnız başsağlığı (silme tarihi bile yazılmaz), diğerlerinde silme tarihi. */
export function closedLine(c: NonNullable<SubscriptionView['closed']>): { code: string; vars: Record<string, string> } {
  if (c.pending) return { code: 'F-WEB-CLOSE-PENDING', vars: {} };
  if (c.reason === 'DECEASED') return { code: 'F-UI-CONDOLENCE', vars: {} };
  return { code: 'F-WEB-CLOSED', vars: { date: formatDate(c.purgeAt) } };
}

/** Durum satırı: katalog kodu + değişkenler. */
export function statusLine(v: Pick<SubscriptionView, 'effectiveStatus' | 'until'>): {
  code: string;
  vars: Record<string, string>;
} {
  const s = v.effectiveStatus ?? 'ACTIVE';
  return { code: `F-WEB-STATUS-${s}`, vars: { date: formatDate(v.until) } };
}

type Actionable = Pick<SubscriptionView, 'status'> & Partial<Pick<SubscriptionView, 'cancelAt' | 'closed'>>;

/** "Ödemeyi tamamla" düğmesi gösterilsin mi. */
export const needsPayment = (v: Actionable) =>
  !v.closed && !v.cancelAt && (v.status === 'TRIAL' || v.status === 'PAST_DUE');
/** Tek tık iptal gösterilsin mi. */
export const cancellable = (v: Actionable) => !v.closed && !v.cancelAt && v.status !== 'CANCELED';
/** İptal edilmiş abonelik yeniden başlatılabilir mi. Vefat bildirilmiş ya da kapatması süren hesapta yok. */
export const restartable = (v: Actionable) =>
  v.status === 'CANCELED' && (!v.closed || (!v.closed.pending && v.closed.reason !== 'DECEASED'));

/** Kapatma isteği süren acil olayı bekliyor: henüz hiçbir şey kapanmadı, istekten vazgeçilebilir. */
export const closeUndoable = (v: Actionable) => !!v.closed?.pending && v.status !== 'CANCELED';
/** "Yeniden başlat" açıklaması: kapatılmış hesapta saatin bağlantısı kesilmiştir. */
export const restartHint = (v: Actionable) => (v.closed ? 'F-WEB-RESTART-HINT-CLOSED' : 'F-WEB-RESTART-HINT');

/** İptalden önce sorulacak soru: ödenmiş dönem varsa koruma o güne kadar sürer. */
export function cancelQuestion(v: Pick<SubscriptionView, 'status' | 'renewsAt'>): {
  code: string;
  vars: Record<string, string>;
} {
  return v.status === 'ACTIVE' && v.renewsAt
    ? { code: 'F-WEB-CANCEL-CONFIRM-PAID', vars: { date: formatDate(v.renewsAt) } }
    : { code: 'F-WEB-CANCEL-CONFIRM', vars: {} };
}
/** İptalden sonraki bildirim (sunucunun yanıtına göre). */
export function cancelNotice(v: Pick<SubscriptionView, 'status' | 'cancelAt'>): {
  code: string;
  vars: Record<string, string>;
} {
  return v.status !== 'CANCELED' && v.cancelAt
    ? { code: 'F-WEB-CANCELED-PAID', vars: { date: formatDate(v.cancelAt) } }
    : { code: 'F-WEB-CANCELED', vars: {} };
}
