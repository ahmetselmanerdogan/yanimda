import type { CloseReason, Country, SubscriptionView } from './flow';
import type { MemberView } from './members';
import { freshToken, refreshToken } from './oidc';

/** API çağrıları (aynı kök: next.config rewrite `/v1/*`). Hata → ApiError(status). Gövdede kişisel veri log'lanmaz. */
export class ApiError extends Error {
  /** `code`: sunucunun problem+json katalog kodu (varsa, örn. F-MEMBER-CODE-USED). */
  constructor(
    readonly status: number,
    readonly code?: string,
  ) {
    super(`HTTP ${status}`);
  }
}

async function call<T>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<T> {
  const r = await fetch(`/v1${path}`, {
    method,
    headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  if (!r.ok) {
    const problem = (await r.json().catch(() => null)) as { code?: unknown } | null;
    throw new ApiError(r.status, typeof problem?.code === 'string' ? problem.code : undefined);
  }
  if (r.status === 204) return undefined as T;
  return (await r.json()) as T;
}

export interface Plan {
  code: string;
  interval: 'month' | 'year';
  nameCode: string;
  currency: string;
  amountMinor: number;
  placeholder: boolean;
}
export interface PlansResponse {
  country: Country;
  trialDays: number;
  kvkkNoticeVersion: string;
  plans: Plan[];
  /** Kaydın açık olduğu ülkeler (tekse seçim gösterilmez). */
  countries: Country[];
  /** Ön bilgilendirme ve sözleşme: ödeme isteği gösterilen metnin özetini geri gönderir. */
  legal: Record<'precontract' | 'contract', { version: string; hash: string }>;
}
export interface ContractConsents {
  precontractHash: string;
  contractHash: string;
}
export interface Support {
  phone: string | null;
  email: string | null;
  serviceNumber: string | null;
  kvkkContact: string | null;
  seller: { name: string; mersis: string; address: string } | null;
}
export interface MemberSignup {
  code: string;
  email: string;
  firstName: string;
  lastName: string;
  phone: string;
  kvkkVersion: string;
}
export interface SignupResponse {
  subscriptionId: string;
  protectedPersonId: string;
  signupToken: string;
  signupTokenExpiresAt: string;
  trialEndsAt: string;
  phoneVerification: 'SENT' | 'UNAVAILABLE';
  devCode?: string;
}
export type CheckoutSession =
  { kind: 'redirect'; url: string; checkoutRef: string } | { kind: 'embed'; html: string; checkoutRef: string };

const tok = (token: string) => ({ 'x-signup-token': token });

/**
 * Girişli çağrı: token süresi dolmuşsa önce sessizce yenilenir; yine de 401 gelirse (saat farkı, oturum kapatma) bir kez
 * yenilenip yinelenir. 401 yanıtında sunucu işlem yapmamıştır, yineleme güvenlidir.
 */
async function authed<T>(at: string, method: string, path: string, body?: unknown): Promise<T> {
  const send = (token: string) => call<T>(method, path, body, { authorization: `Bearer ${token}` });
  const token = (await freshToken()) ?? at;
  try {
    return await send(token);
  } catch (e) {
    const next = e instanceof ApiError && e.status === 401 ? await refreshToken() : null;
    if (!next) throw e;
    return send(next);
  }
}
const sub = (personId: string, action = '') => `/protected-persons/${personId}/subscription${action}`;

export const api = {
  plans: (country: Country) => call<PlansResponse>('GET', `/plans?country=${country}`),
  signup: (body: unknown) => call<SignupResponse>('POST', '/signup', body),
  resendCode: (id: string, token: string) =>
    call<{ phoneVerification: 'SENT'; devCode?: string }>('POST', `/signup/${id}/phone/code`, {}, tok(token)),
  verifyPhone: (id: string, token: string, code: string) =>
    call<{ phoneVerified: true }>('POST', `/signup/${id}/phone/verify`, { code }, tok(token)),
  checkout: (id: string, token: string, consents: ContractConsents, billing?: { city: string; address: string }) =>
    call<CheckoutSession>('POST', `/signup/${id}/checkout`, { consents, ...(billing ? { billing } : {}) }, tok(token)),
  signupStatus: (id: string, token: string) =>
    call<SubscriptionView>('GET', `/signup/${id}/subscription`, undefined, tok(token)),
  fakePay: (ref: string, outcome: 'success' | 'fail') =>
    call<{ redirect: string }>('POST', `/payments/fake/${encodeURIComponent(ref)}/pay`, { outcome }),
  // Girişsiz: destek bilgisi, SMS'teki "Beni çıkar", hesabı olmayan davetlinin kaydı
  support: () => call<Support>('GET', '/public/support'),
  optOut: (code: string) => call<{ optedOut: true }>('POST', '/public/contacts/opt-out', { code }),
  memberSignup: (body: MemberSignup) =>
    call<{ protectedPersonId: string; role: 'MEMBER' }>('POST', '/family/members/signup', body),
  persons: (at: string) =>
    authed<{ items: { id: string; displayName: string; myRole: string | null }[] }>(at, 'GET', '/protected-persons'),
  subscription: (at: string, personId: string) => authed<SubscriptionView>(at, 'GET', sub(personId)),
  cancel: (at: string, personId: string) => authed<SubscriptionView>(at, 'POST', sub(personId, '/cancel'), {}),
  undoCancel: (at: string, personId: string) => authed<SubscriptionView>(at, 'POST', sub(personId, '/cancel/undo'), {}),
  restart: (at: string, personId: string) => authed<SubscriptionView>(at, 'POST', sub(personId, '/restart'), {}),
  terminate: (at: string, personId: string, reason: CloseReason) =>
    authed<void>(at, 'POST', `/protected-persons/${personId}/terminate`, { reason }),
  sendPhoneCode: (at: string, personId: string) =>
    authed<{ phoneVerification: 'SENT'; devCode?: string }>(at, 'POST', sub(personId, '/phone/code'), {}),
  verifyPersonPhone: (at: string, personId: string, code: string) =>
    authed<{ phoneVerified: true }>(at, 'POST', sub(personId, '/phone/verify'), { code }),
  checkoutForPerson: (
    at: string,
    personId: string,
    consents: ContractConsents,
    billing?: { city: string; address: string },
  ) => authed<CheckoutSession>(at, 'POST', sub(personId, '/checkout'), { consents, ...(billing ? { billing } : {}) }),
  // T-040 aile üyeleri (C-02, C-04)
  members: (at: string, personId: string) =>
    authed<{ items: MemberView[] }>(at, 'GET', `/protected-persons/${personId}/members`),
  createMemberInvite: (at: string, personId: string, relation: string | null) =>
    authed<{ code: string; expiresAt: string; relation: string | null }>(
      at,
      'POST',
      `/protected-persons/${personId}/members/invite`,
      { relation },
    ),
  removeMember: (at: string, personId: string, memberId: string) =>
    authed<void>(at, 'DELETE', `/protected-persons/${personId}/members/${memberId}`),
  transferOwner: (at: string, personId: string, memberId: string) =>
    authed<void>(at, 'POST', `/protected-persons/${personId}/owner/transfer`, { memberId }),
  // T-081 (ASVS 8.3.2, KVKK m.11) kişisel veri dışa aktarma: içerik yalnız dosyaya yazılır, saklanmaz.
  dataExport: (at: string) => authed<unknown>(at, 'GET', '/family/data-export'),
  acceptMemberInvite: (at: string, body: { code: string; displayName?: string; kvkkVersion?: string }) =>
    authed<{ protectedPersonId: string; memberId: string; role: 'MEMBER' }>(at, 'POST', '/family/members/accept', body),
};
