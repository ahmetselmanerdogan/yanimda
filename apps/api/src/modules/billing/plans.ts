/**
 * T-060 paketler. Fiyatın kendisi sağlayıcı panosundadır (Stripe Price / iyzico fiyat planı); burada web'de
 * gösterilecek tutar ve sağlayıcı referansının ortam değişkeni adı durur.
 * YER TUTUCU: tutarlar ürün/finans onayı bekliyor (`placeholder: true`). Üretimde yer tutucu paket varken yeni kayıt
 * kapalıdır (launch-gate.ts); fiyat kesinleşince tutarla birlikte `placeholder: false` yapılır.
 */
export type Country = 'TR' | 'US';
export const COUNTRIES: readonly Country[] = ['TR', 'US'];

export interface Plan {
  code: string;
  interval: 'month' | 'year';
  /** Katalog kodu (paket adı, web). */
  nameCode: string;
  prices: Record<Country, { currency: string; amountMinor: number }>;
  /** Tutar onaylı değil. */
  placeholder: boolean;
}

export const PLANS: readonly Plan[] = [
  {
    code: 'STANDARD',
    interval: 'month',
    nameCode: 'F-WEB-PLAN-STANDARD',
    prices: { TR: { currency: 'TRY', amountMinor: 39_900 }, US: { currency: 'USD', amountMinor: 2_900 } },
    placeholder: true,
  },
  {
    code: 'STANDARD_YEARLY',
    interval: 'year',
    nameCode: 'F-WEB-PLAN-STANDARD_YEARLY',
    prices: { TR: { currency: 'TRY', amountMinor: 399_000 }, US: { currency: 'USD', amountMinor: 29_000 } },
    placeholder: true,
  },
];

export const planOf = (code: unknown): Plan | undefined => PLANS.find((p) => p.code === code);
export const isCountry = (c: unknown): c is Country => COUNTRIES.includes(c as Country);

/** Sağlayıcı fiyat referansı: Stripe `STRIPE_PRICE_<PLAN>`, iyzico `IYZICO_PLAN_<PLAN>`; sahte sağlayıcıda plan kodu. */
export function priceRefOf(
  plan: Plan,
  provider: 'IYZICO' | 'STRIPE' | 'FAKE',
  env: NodeJS.ProcessEnv,
): string | undefined {
  if (provider === 'FAKE') return plan.code;
  return env[`${provider === 'STRIPE' ? 'STRIPE_PRICE' : 'IYZICO_PLAN'}_${plan.code}`] || undefined;
}

export function publicPlans(country: Country) {
  return PLANS.map((p) => ({
    code: p.code,
    interval: p.interval,
    nameCode: p.nameCode,
    currency: p.prices[country].currency,
    amountMinor: p.prices[country].amountMinor,
    placeholder: p.placeholder,
  }));
}

/** Bir dönem sonrası (takvim ayı / yılı; 31 Ocak + 1 ay = 28 Şubat). */
export function addInterval(at: Date, interval: Plan['interval'], n = 1): Date {
  const d = new Date(at);
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + (interval === 'year' ? 12 : 1) * n);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, last));
  return d;
}

/** Ödenmiş dönemin kalan kısmının tutarı (kuruş / sent, aşağı yuvarlanır). Yalnız bilgi: iade yapmaz. */
export function refundMinor(
  sub: { plan: string; countryCode: string; renewsAt: Date | null },
  at: Date,
): number | null {
  const plan = planOf(sub.plan);
  if (!plan || !isCountry(sub.countryCode) || !sub.renewsAt || sub.renewsAt <= at) return null;
  const start = addInterval(sub.renewsAt, plan.interval, -1);
  const left =
    (sub.renewsAt.getTime() - Math.max(at.getTime(), start.getTime())) / (sub.renewsAt.getTime() - start.getTime());
  return Math.floor(plan.prices[sub.countryCode].amountMinor * left);
}

const LOCALE = 'tr-TR';
export function amountText(planCode: string, country: string): string {
  const plan = planOf(planCode);
  if (!plan || !isCountry(country)) return '';
  const p = plan.prices[country];
  return new Intl.NumberFormat(LOCALE, { style: 'currency', currency: p.currency }).format(p.amountMinor / 100);
}
export const dateText = (d: Date, timeZone = 'Europe/Istanbul') =>
  new Intl.DateTimeFormat(LOCALE, { day: 'numeric', month: 'long', year: 'numeric', timeZone }).format(d);
