/**
 * T-060 / T-107 (C-01) abonelik yaşam döngüsü — saf fonksiyonlar, tablo testiyle sabitlenir.
 *
 * Durumlar (profile.subscription.status, 0009): TRIAL · ACTIVE · PAST_DUE · CANCELED.
 *  - Deneme (TRIAL): kayıtta başlar, hesap sahibi başına bir kez. 30 günde ya da operatör kuyruğuna ulaşan ilk gerçek
 *    SOS / düşmede biter. Kişinin saatten "İyiyim" dediği olay, hareketsizlik ve sistem olayları bitirmez. Olayla
 *    biten deneme olay KAPANDIKTAN 24 saat (acil durumda 72 saat) sonra sona erer: aileye olayın içinde ödeme
 *    bildirimi gitmez, 7 günlük bekleme de o andan başlar.
 *  - Ödeme bekliyor (PAST_DUE): 7 gün koruma sürer (grace_until). Bildirim nedene göre: deneme bitti F-SUB-TRIAL-ENDED,
 *    kart gerçekten reddedildi F-SUB-PAY, ödeme kuruluşu aboneliği kapattı F-SUB-PROVIDER-ENDED. Süre dolunca askıda
 *    (SUSPENDED, türetilmiş): koruma kapalı, F-SUB-SUSPENDED (bir kez).
 *  - Ödeme alındı (checkout / yenileme) → ACTIVE; bekleme ve askı temizlenir.
 *  - İptal: ödenmiş dönemde cancel_at = yenileme tarihi (CANCELING, koruma o ana kadar sürer, geri alınabilir); tarih
 *    gelince CANCELED ve F-CANCEL-ENDED (bitişten 7 gün önce de F-CANCEL-MEMBERS yinelenir). Denemede ve ödeme beklerken hemen CANCELED (süren acil olay varsa olay kapanınca).
 *  - Süren (test olmayan) olay varken koruma hiçbir yoldan kapanmaz.
 * Sağlayıcı olayları sıra dışı ve gecikmeli gelebilir: son işlenen olaydan eski bir olay durumu değiştirmez (yalnız
 * sağlayıcı referanslarını bağlar); bekleme süresi bildirimin bize ulaştığı andan sayılır.
 */
export const TRIAL_DAYS = 30;
export const GRACE_DAYS = 7;
/** Olayla biten denemede olay kapanışı ile deneme sonu arası (saat). */
export const TRIAL_END_AFTER_EVENT_H = 24;
export const TRIAL_END_AFTER_EMERGENCY_H = 72;
/** İptal edilmiş korumanın bitişinden bu kadar önce hatırlatılır (gün). */
export const CANCEL_NOTICE_DAYS = 7;
/** Yenileme tarihi bu kadar geçmiş ve sağlayıcıdan haber yoksa sorulur. */
export const RECONCILE_AFTER_DAYS = 3;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

export type SubscriptionStatus = 'TRIAL' | 'ACTIVE' | 'PAST_DUE' | 'CANCELED';
/** Aileye gösterilen (türetilmiş) durum. Cihaza CANCELING gitmez (subscription-protection.ts). */
export type EffectiveStatus = 'TRIAL' | 'ACTIVE' | 'PAYMENT_PENDING' | 'CANCELING' | 'SUSPENDED' | 'CANCELED';

export interface SubscriptionFacts {
  status: SubscriptionStatus;
  startedAt: Date;
  trialEndsAt: Date | null;
  pastDueSince: Date | null;
  graceUntil: Date | null;
  suspendedAt: Date | null;
  renewsAt: Date | null;
  lastProviderEventAt: Date | null;
  cancelAt?: Date | null;
  trialEndNoticeAt?: Date | null;
  renewNoticeAt?: Date | null;
  providerSubscriptionRef?: string | null;
  plan?: string;
}

/** Sağlayıcıdan bağımsız ödeme olayı (providers/* webhook'u buna çevirir). */
export type PaymentEventType =
  | 'CHECKOUT_COMPLETED'
  | 'PAYMENT_SUCCEEDED'
  | 'PAYMENT_FAILED'
  | 'SUBSCRIPTION_CANCELED'
  /** İade ya da ters ibraz: durum değişmez, denetime yazılır (S-C-030). */
  | 'CHARGE_REVERSED'
  | 'IGNORED';

export interface PaymentEvent {
  provider: 'IYZICO' | 'STRIPE' | 'FAKE';
  /** Sağlayıcının olay kimliği (tekrar ayıklama anahtarı). */
  eventId: string;
  type: PaymentEventType;
  occurredAt: Date;
  /** Bizim abonelik kimliğimiz (checkout'a metadata olarak verildiyse). */
  subscriptionId?: string;
  providerSubscriptionRef?: string;
  providerCustomerRef?: string;
  checkoutRef?: string;
  /** İade / ters ibrazda tahsilat kimliği (müşteri gövdede yoksa buradan bulunur). */
  chargeRef?: string;
  /** Ödenen dönemin sonu (yenileme tarihi). */
  periodEnd?: Date;
  /** Sağlayıcının ham olay türü (kayıt için; PII yok). */
  rawType: string;
}

export type Patch = Partial<
  Omit<SubscriptionFacts, 'startedAt' | 'plan'> & {
    canceledAt: Date | null;
    providerCustomerRef: string;
    refundMinor: number | null;
  }
>;

export interface Notice {
  code: string;
  dedupeKey: string;
  vars?: Record<string, string | number>;
}

export interface Transition {
  patch: Patch;
  /** Aileye gidecek katalog kodu; dedupe anahtarı ile. */
  notify?: Notice;
  /**
   * applied · stale (eski olay) · terminal (iptal edilmiş) · ignored · double_charge (abonelik zaten ödenmiş ya da
   * iptalken yeni tahsilat: iade için işaretlenir, sağlayıcıdaki ikinci abonelik kapatılır).
   */
  outcome: 'applied' | 'stale' | 'terminal' | 'ignored' | 'double_charge';
}

export const trialEndOf = (f: Pick<SubscriptionFacts, 'trialEndsAt' | 'startedAt'>): Date =>
  f.trialEndsAt ?? new Date(f.startedAt.getTime() + TRIAL_DAYS * DAY);

export interface Effective {
  status: EffectiveStatus | null;
  protectionActive: boolean;
  until: Date | null;
}

/**
 * Geçerli durum ve korumanın açık olup olmadığı. `openEvent`: kişinin süren (kapanmamış, test olmayan) olayı var mı —
 * varsa süresi dolmuş bekleme / iptal korumayı kapatmaz (tarama da aynı olayı bekler).
 */
export function effective(f: SubscriptionFacts | null, now: Date, openEvent = false): Effective {
  if (!f) return { status: null, protectionActive: true, until: null }; // abonelik dışı (kurumsal / yönetici) kişi
  if (f.status === 'CANCELED') return { status: 'CANCELED', protectionActive: false, until: null };
  if (f.cancelAt) {
    return now < f.cancelAt || openEvent
      ? { status: 'CANCELING', protectionActive: true, until: f.cancelAt }
      : { status: 'CANCELED', protectionActive: false, until: null };
  }
  const pending = (grace: Date): Effective =>
    now < grace || openEvent
      ? { status: 'PAYMENT_PENDING', protectionActive: true, until: grace }
      : { status: 'SUSPENDED', protectionActive: false, until: null };
  switch (f.status) {
    case 'ACTIVE':
      return { status: 'ACTIVE', protectionActive: true, until: f.renewsAt };
    case 'TRIAL': {
      const end = trialEndOf(f);
      if (now < end) return { status: 'TRIAL', protectionActive: true, until: end };
      // Denemesi biten satırı PAST_DUE'ya tarama çevirir; aileye bildirim o an gider ve 7 gün oradan başlar. O ana dek
      // koruma, ne kadar gecikirse geciksin açıktır (S-C-042: olay yüzünden ertelenmiş geçiş, S-C-121: duran tarama).
      return {
        status: 'PAYMENT_PENDING',
        protectionActive: true,
        until: new Date(end.getTime() + GRACE_DAYS * DAY),
      };
    }
    case 'PAST_DUE':
      // Askıya bir kez alındıysa (F-SUB-SUSPENDED gitti) yeni bir olay durumu geri çevirmez.
      if (f.suspendedAt) return { status: 'SUSPENDED', protectionActive: false, until: null };
      return pending(f.graceUntil ?? new Date((f.pastDueSince ?? now).getTime() + GRACE_DAYS * DAY));
  }
}

const pastDue = (subscriptionId: string, code: string, since: Date, from: Date): Transition => ({
  patch: {
    status: 'PAST_DUE',
    pastDueSince: since,
    graceUntil: new Date(from.getTime() + GRACE_DAYS * DAY),
    suspendedAt: null,
    cancelAt: null,
  },
  notify: {
    code,
    dedupeKey: `subscription:${subscriptionId}:past-due:${since.getTime()}`,
    vars: { days: GRACE_DAYS },
  },
  outcome: 'applied',
});

/** Sağlayıcı aboneliği kendisi kapattı: referans düşer (yeniden ödeme açılabilsin), 7 gün koruma sürer. */
export const providerEnded = (subscriptionId: string, now: Date): Transition => {
  const t = pastDue(subscriptionId, 'F-SUB-PROVIDER-ENDED', now, now);
  return { ...t, patch: { ...t.patch, providerSubscriptionRef: null } };
};

/** Sağlayıcı olayının durum etkisi. `now`: bize ulaştığı an (gecikmiş olayda bekleme buradan sayılır). */
export function onPaymentEvent(
  subscriptionId: string,
  f: SubscriptionFacts,
  ev: PaymentEvent,
  now: Date = ev.occurredAt,
): Transition {
  const other =
    !!ev.providerSubscriptionRef &&
    !!f.providerSubscriptionRef &&
    ev.providerSubscriptionRef !== f.providerSubscriptionRef;
  // İadenin müşterisi / tahsilatı aboneliğinki olmayabilir (çift tahsilatın iadesi): referanslara da dokunulmaz.
  if (ev.type === 'CHARGE_REVERSED') return { patch: {}, outcome: 'ignored' };
  const paid = ev.type === 'CHECKOUT_COMPLETED' || ev.type === 'PAYMENT_SUCCEEDED';
  if (f.status === 'CANCELED') {
    if (ev.type === 'IGNORED') return { patch: {}, outcome: 'ignored' };
    // İptalden sonra ödenen sayfa (iptalden önce başka sekmede açık kalmış): para alındı, hizmet yok.
    const known = !!ev.providerSubscriptionRef && ev.providerSubscriptionRef === f.providerSubscriptionRef;
    const orphan = (ev.type === 'CHECKOUT_COMPLETED' && !known) || (paid && other);
    return { patch: {}, outcome: orphan ? 'double_charge' : 'terminal' };
  }
  if (other) {
    // Bu abonelik zaten başka bir sağlayıcı aboneliğiyle ödenmiş.
    if (paid && f.status === 'ACTIVE') return { patch: {}, outcome: 'double_charge' };
    if (!paid) return { patch: {}, outcome: 'ignored' };
  }
  const refs: Patch = {
    ...(ev.providerSubscriptionRef ? { providerSubscriptionRef: ev.providerSubscriptionRef } : {}),
    ...(ev.providerCustomerRef ? { providerCustomerRef: ev.providerCustomerRef } : {}),
  };
  if (ev.type === 'IGNORED') return { patch: refs, outcome: 'ignored' };
  // Ödenmiş sayfa eski de olsa işlenir: müşteri yeni kartla ödedi, para alındı.
  const stale = !!f.lastProviderEventAt && ev.occurredAt < f.lastProviderEventAt;
  if (stale && !(ev.type === 'CHECKOUT_COMPLETED' && f.status !== 'ACTIVE' && !f.providerSubscriptionRef))
    return { patch: refs, outcome: 'stale' };
  const seen: Patch = stale ? {} : { lastProviderEventAt: ev.occurredAt };
  const received = now > ev.occurredAt ? now : ev.occurredAt;
  // Sayfanın sonucu saatler sonra da sorulur: zaten bağlı ve etkin ödemenin geç okunan sonucu, arada istenen (dönem
  // sonuna yazılmış, ileri tarihli) iptali geri almaz. Etkin olmayan abonelikte ya da anı geçmiş iptalde (açık olay
  // yüzünden bekleyen, ödemeden önceki iptal) ödeme iptali düşürür: kimlik önceden bağlanmış olabilir (iyzico PENDING,
  // Stripe invoice.paid); iptal kalsaydı ödenmiş aboneliğin koruması olay kapanınca kapanırdı.
  const lateResult =
    !!ev.providerSubscriptionRef &&
    ev.providerSubscriptionRef === f.providerSubscriptionRef &&
    f.status === 'ACTIVE' &&
    !!f.cancelAt &&
    f.cancelAt > now;
  const newPayment = !lateResult;
  switch (ev.type) {
    case 'CHECKOUT_COMPLETED':
    case 'PAYMENT_SUCCEEDED':
      return {
        patch: {
          ...refs,
          ...seen,
          status: 'ACTIVE',
          pastDueSince: null,
          graceUntil: null,
          suspendedAt: null,
          ...(ev.type === 'CHECKOUT_COMPLETED' && newPayment ? { cancelAt: null, refundMinor: null } : {}),
          ...(ev.periodEnd ? { renewsAt: ev.periodEnd } : {}),
        },
        outcome: 'applied',
      };
    case 'PAYMENT_FAILED': {
      // Denemede kart reddi denemeyi kısaltmaz; zaten bekliyorsa süre uzamaz, bildirim tekrarlanmaz. İptal edilmiş
      // (dönem sonu bekleyen) abonelikte yenileme zaten istenmiyor.
      if (f.status !== 'ACTIVE' || f.cancelAt) return { patch: { ...refs, ...seen }, outcome: 'applied' };
      const t = pastDue(subscriptionId, 'F-SUB-PAY', ev.occurredAt, received);
      return { ...t, patch: { ...refs, ...seen, ...t.patch } };
    }
    case 'SUBSCRIPTION_CANCELED': {
      // Dönem sonu iptalini biz istedik: koruma cancel_at'e kadar sürer, durumu tarama kapatır.
      if (f.cancelAt) return { patch: seen, outcome: 'applied' };
      // Denemede ya da ödeme beklerken sağlayıcı da kapattı: süreler değişmez, yalnız referans düşer.
      if (f.status !== 'ACTIVE') return { patch: { ...seen, providerSubscriptionRef: null }, outcome: 'applied' };
      const t = providerEnded(subscriptionId, received);
      return { ...t, patch: { ...seen, ...t.patch } };
    }
  }
}

/** Denemeyi bitiren olay türleri: kişinin operatörden gerçekten yararlandığı alarmlar. */
export const TRIAL_ENDING_TYPES: readonly string[] = ['SOS', 'FALL'];
export const endsTrial = (type: string | undefined) => !!type && TRIAL_ENDING_TYPES.includes(type);

/**
 * Operatör kuyruğuna ulaşmış, kişinin iptal etmediği SOS / düşme kapandı (denetim çağıranda). Deneme sonu = kapanış +
 * 24 sa (EMERGENCY'de 72 sa). Deneme zaten daha önce bitecekse aynı ana uzar: hastane günlerinde ödeme istenmez.
 */
export function onAlarmClosed(f: SubscriptionFacts, closedAt: Date, outcome: string | null): Patch | null {
  if (f.status !== 'TRIAL' || f.cancelAt) return null;
  const h = outcome === 'EMERGENCY' ? TRIAL_END_AFTER_EMERGENCY_H : TRIAL_END_AFTER_EVENT_H;
  // Sık alarm denemeyi sınırsız uzatmasın: en çok 30 gün + 72 saat.
  const cap = f.startedAt.getTime() + TRIAL_DAYS * DAY + TRIAL_END_AFTER_EMERGENCY_H * HOUR;
  const end = new Date(Math.min(closedAt.getTime() + h * HOUR, Math.max(cap, trialEndOf(f).getTime())));
  return end > closedAt ? { trialEndsAt: end, trialEndNoticeAt: end } : null;
}

/** Zaman taraması: deneme bitti → PAST_DUE; bekleme bitti → askıda; iptal tarihi geldi → CANCELED (bir kez). */
export function onSweep(subscriptionId: string, f: SubscriptionFacts, now: Date): Transition | null {
  if (f.status === 'CANCELED') return null;
  if (f.cancelAt)
    return f.cancelAt <= now
      ? {
          patch: { status: 'CANCELED', canceledAt: now, cancelAt: null },
          // İptal aylar önce onaylanmış olabilir: korumanın kapandığı gün aile ayrıca haber alır.
          notify: { code: 'F-CANCEL-ENDED', dedupeKey: `subscription:${subscriptionId}:canceled` },
          outcome: 'applied',
        }
      : null;
  if (f.status === 'TRIAL') {
    const end = trialEndOf(f);
    // Süren olay yüzünden geciken geçişte 7 gün bildirimden başlar.
    return end <= now ? pastDue(subscriptionId, 'F-SUB-TRIAL-ENDED', end, now) : null;
  }
  if (f.status === 'PAST_DUE' && !f.suspendedAt) {
    if (effective(f, now).status !== 'SUSPENDED') return null;
    return {
      patch: { suspendedAt: now },
      notify: {
        code: 'F-SUB-SUSPENDED',
        dedupeKey: `subscription:${subscriptionId}:suspended:${(f.pastDueSince ?? now).getTime()}`,
      },
      outcome: 'applied',
    };
  }
  return null;
}

/**
 * Deneme sonundan 7 ve 1 gün önce, yıllık yenilemeden 30 ve 7 gün önce, iptal edilmiş korumanın bitişinden 7 gün önce ön
 * bildirim. Son ikisi aynı işareti (`renewNoticeAt`) kullanır: iptal edilen dönem yenilenmez.
 */
export function dueReminder(
  subscriptionId: string,
  f: SubscriptionFacts,
  now: Date,
): { patch: Patch; kind: 'TRIAL_7D' | 'TRIAL_1D' | 'RENEW' | 'CANCEL'; dedupeKey: string } | null {
  const due = (end: Date, days: number, last: Date | null | undefined) => {
    const at = new Date(end.getTime() - days * DAY);
    return at <= now && now < end && !(last && last >= at);
  };
  if (f.cancelAt)
    return f.status !== 'CANCELED' && due(f.cancelAt, CANCEL_NOTICE_DAYS, f.renewNoticeAt)
      ? {
          patch: { renewNoticeAt: now },
          kind: 'CANCEL',
          dedupeKey: `subscription:${subscriptionId}:cancel-soon:${f.cancelAt.getTime()}`,
        }
      : null;
  if (f.status === 'TRIAL') {
    const end = trialEndOf(f);
    const key = `subscription:${subscriptionId}:trial-end:${end.getTime()}`;
    if (due(end, 1, f.trialEndNoticeAt))
      return { patch: { trialEndNoticeAt: now }, kind: 'TRIAL_1D', dedupeKey: `${key}:1` };
    if (due(end, 7, f.trialEndNoticeAt))
      return { patch: { trialEndNoticeAt: now }, kind: 'TRIAL_7D', dedupeKey: `${key}:7` };
  }
  if (f.status === 'ACTIVE' && f.renewsAt && f.plan?.endsWith('YEARLY')) {
    const key = `subscription:${subscriptionId}:renew:${f.renewsAt.getTime()}`;
    for (const days of [7, 30])
      if (due(f.renewsAt, days, f.renewNoticeAt))
        return { patch: { renewNoticeAt: now }, kind: 'RENEW', dedupeKey: `${key}:${days}` };
  }
  return null;
}
