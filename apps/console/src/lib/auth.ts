import { type User, UserManager, WebStorageStateStore } from 'oidc-client-ts';

import { runtimeConfig } from './config';

/**
 * T-020 konsol girişi: Keycloak `operations` realm'i, PKCE (S256) yetkilendirme kodu akışı, OTP Keycloak'ta zorunlu.
 * Oturum Keycloak'ta 12 saat; erişim token'ı 5 dk, yenileme token'ıyla sessiz yenilenir. Token yalnız oturum
 * deposunda (sessionStorage) tutulur: sekme kapanınca yeniden giriş.
 * Issuer ve istemci kimliği çalışma zamanı yapılandırmasından (lib/config.ts): bu modül `loadRuntimeConfig`
 * tamamlandıktan sonra yüklenir (main.tsx dinamik import).
 */
const { oidcAuthority: authority, oidcClientId } = runtimeConfig();

export const userManager = new UserManager({
  authority,
  client_id: oidcClientId,
  redirect_uri: `${window.location.origin}/`,
  post_logout_redirect_uri: `${window.location.origin}/`,
  response_type: 'code',
  scope: 'openid profile',
  automaticSilentRenew: true,
  userStore: new WebStorageStateStore({ store: window.sessionStorage }),
});

export const OPERATOR_ROLES = ['OPERATOR', 'SUPERVISOR', 'ADMIN'];
/** Yönetim paneli (/yonetim): amir ve yönetici. */
export const MANAGEMENT_ROLES = ['SUPERVISOR', 'ADMIN'];

/** Erişim token'ındaki realm rolleri (yalnız arayüz kararı; yetki API'de denetlenir). */
export function rolesOf(user: User): string[] {
  try {
    const claims = JSON.parse(atob(user.access_token.split('.')[1]!.replace(/-/g, '+').replace(/_/g, '/'))) as {
      realm_access?: { roles?: string[] };
    };
    return claims.realm_access?.roles ?? [];
  } catch {
    return [];
  }
}

let restoring: Promise<User | null> | undefined;

/**
 * Dönüşte (?code=…) girişi tamamlar ve adresi temizler; değilse kayıtlı oturumu döner. Tek sefer çalışır: kod
 * yalnız bir kez değiştirilebilir (React StrictMode efekti iki kez çağırır).
 */
export function restoreSession(): Promise<User | null> {
  restoring ??= restore();
  return restoring;
}

async function restore(): Promise<User | null> {
  const params = new URLSearchParams(window.location.search);
  if (params.has('code') && params.has('state')) {
    let back: string | null = null;
    try {
      const user = await userManager.signinRedirectCallback();
      back = returnPath((user?.state as { returnTo?: unknown } | undefined)?.returnTo);
      return user;
    } finally {
      // Başarısız dönüşte de (süresi geçmiş / kullanılmış kod, state uyuşmazlığı) kod adreste kalmaz: yenilemede
      // aynı kod yeniden denenmez, geçmişte ve paylaşılan adreste görünmez.
      params.delete('code');
      params.delete('state');
      params.delete('session_state');
      params.delete('iss');
      const q = params.toString();
      window.history.replaceState({}, '', back ?? `${window.location.pathname}${q ? `?${q}` : ''}`);
    }
  }
  const user = await userManager.getUser();
  if (user && !user.expired) return user;
  if (user?.refresh_token) return (await renew()) ?? (inGrace(user) ? user : null);
  return null;
}

/** Yalnız bu konsolun yolu (`/konsol?event=…`): dış adrese yönlendirme olmaz. */
export const returnPath = (v: unknown): string | null => (typeof v === 'string' && /^\/(?![/\\])/.test(v) ? v : null);

/** Giriş: bildirimden açılan sayfa (`/konsol?event=…`) dönüşte korunur; OIDC dönüş adresi hep köktür. */
export const signIn = () =>
  userManager.signinRedirect({ state: { returnTo: `${window.location.pathname}${window.location.search}` } });

/**
 * T-108 (sistem-5) Keycloak'a ulaşılamıyorsa oturum, token'ın bitişinden sonra 15 dk daha korunur (sunucu aynı süre
 * kabul eder: AUTH_GRACE_SEC): operatör olayın ortasında giriş ekranına düşmez. Keycloak'ın reddettiği yenileme
 * (oturum kapandı, hesap kilitlendi) uzatılmaz.
 */
export const GRACE_MS = 15 * 60_000;
const GRACE_RETRY_MS = 15_000;
let unreachable = false;
let graceUntil = 0;
let lastTry = 0;

/** Yenileme hatası: Keycloak cevap verip reddettiyse oturum biter; ağ, zaman aşımı ve 5xx uzatma nedenidir. */
export function noteRenewError(e: unknown): void {
  const code = (e as { error?: unknown } | null)?.error;
  unreachable = typeof code !== 'string' || code === 'server_error' || code === 'temporarily_unavailable';
}
function inGrace(u: User): boolean {
  if (!unreachable) return false;
  graceUntil = (u.expires_at ?? 0) * 1000 + GRACE_MS;
  return Date.now() < graceUntil;
}
/** Konsol şu an süresi dolmuş token'la mı çalışıyor (bant: O-UI-AUTH-GRACE). */
export const authGrace = () => unreachable && Date.now() < graceUntil;

let renewing: Promise<User | null> | undefined;

/**
 * Tek uçuşlu yenileme: aynı anda birden çok çağrı (API, WS, açılış) tek yenileme isteği paylaşır. Keycloak aynı
 * yenileme token'ıyla eş zamanlı ikinci isteği 400 ile reddeder.
 */
export function renew(): Promise<User | null> {
  renewing ??= userManager
    .signinSilent()
    .then((u) => {
      unreachable = false;
      graceUntil = 0;
      return u;
    })
    .catch((e: unknown) => {
      noteRenewError(e);
      return null;
    })
    .finally(() => (renewing = undefined));
  return renewing;
}

export async function currentToken(): Promise<string | null> {
  const u = await userManager.getUser();
  if (u && !u.expired) return u.access_token;
  if (u && inGrace(u)) {
    // Uzatmada istekler yenilemeyi beklemez (Keycloak cevap vermezken her biri zaman aşımına takılırdı).
    if (Date.now() - lastTry >= GRACE_RETRY_MS) {
      lastTry = Date.now();
      void renew();
    }
    return u.access_token;
  }
  return (await renew())?.access_token ?? (u && inGrace(u) ? u.access_token : null);
}

/** Yenileme hatası tek başına çıkış nedeni değildir (eş zamanlı istek); token gerçekten geçersizse true. */
export async function sessionLost(): Promise<boolean> {
  const u = await userManager.getUser();
  if (u && !u.expired) return false;
  return !(await renew()) && !(u && inGrace(u));
}
