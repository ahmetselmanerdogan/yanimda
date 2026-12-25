/**
 * "Aboneliğim" girişi: Keycloak consumers realm, genel istemci `family-web`, Authorization Code + PKCE (S256).
 * Token'lar yalnız sessionStorage'da (sekme kapanınca gider). Erişim token'ı 5 dk yaşar ve yenileme token'ıyla sessizce
 * yenilenir (T-107); web oturumunun sınırı Keycloak'ta: 30 dk boşta, 12 sa mutlak (`family-web` istemcisi).
 */
const ISSUER = (process.env.NEXT_PUBLIC_OIDC_ISSUER ?? 'http://localhost:8080/realms/consumers').replace(/\/+$/, '');
const CLIENT_ID = process.env.NEXT_PUBLIC_OIDC_CLIENT_ID ?? 'family-web';
const KEY = 'yanimda.oidc';

const b64url = (buf: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(buf instanceof Uint8Array ? buf : new Uint8Array(buf))))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');

const random = (n = 32) => b64url(crypto.getRandomValues(new Uint8Array(n)));
const redirectUri = () => `${window.location.origin}/hesap/callback`;

/** Girişten sonra dönülecek sayfa: yalnız uygulama içi bilinen yollar (açık yönlendirme yok). */
const RETURN_PATHS = ['/hesap', '/hesap/davet'] as const;
export type ReturnPath = (typeof RETURN_PATHS)[number];

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** `?kisi=<uuid>`: uygulamanın ve bildirimlerin açtığı kişi kartı. Geçersizse null. */
export function personParam(search: string): string | null {
  const id = new URLSearchParams(search).get('kisi');
  return id && UUID.test(id) ? id : null;
}

/** Callback: girişten önce kaydedilen dönüş yolunu bir kez okur (yoksa /hesap). Kişi kartı girişten sonra da açılır. */
export function takeReturnPath(): string {
  const [path, query = ''] = (sessionStorage.getItem(`${KEY}.return`) ?? '').split('?');
  sessionStorage.removeItem(`${KEY}.return`);
  if (!(RETURN_PATHS as readonly string[]).includes(path ?? '')) return '/hesap';
  const person = personParam(query);
  return person ? `${path}?kisi=${person}` : path!;
}

/** `reauth`: parola yeniden sorulur (sahiplik devri sunucuda son 10 dakikada giriş ister). */
export async function login(
  returnTo: ReturnPath = '/hesap',
  { reauth = false, personId }: { reauth?: boolean; personId?: string } = {},
): Promise<void> {
  const verifier = random(48);
  const state = random(16);
  const challenge = b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  sessionStorage.setItem(`${KEY}.pkce`, JSON.stringify({ verifier, state }));
  const person = personId ?? personParam(window.location.search);
  sessionStorage.setItem(`${KEY}.return`, person ? `${returnTo}?kisi=${person}` : returnTo);
  const q = new URLSearchParams({
    client_id: CLIENT_ID,
    response_type: 'code',
    scope: 'openid',
    redirect_uri: redirectUri(),
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state,
    ui_locales: 'tr',
    ...(reauth ? { prompt: 'login' } : {}),
  });
  window.location.assign(`${ISSUER}/protocol/openid-connect/auth?${q}`);
}

/** Callback: kod → token. Başarılıysa true. */
export async function completeLogin(search: URLSearchParams): Promise<boolean> {
  const saved = sessionStorage.getItem(`${KEY}.pkce`);
  sessionStorage.removeItem(`${KEY}.pkce`);
  const code = search.get('code');
  if (!saved || !code) return false;
  const { verifier, state } = JSON.parse(saved) as { verifier: string; state: string };
  if (search.get('state') !== state) return false;
  const r = await fetch(`${ISSUER}/protocol/openid-connect/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: CLIENT_ID,
      code,
      redirect_uri: redirectUri(),
      code_verifier: verifier,
    }),
  });
  if (!r.ok) return false;
  store((await r.json()) as TokenResponse);
  return true;
}

interface TokenResponse {
  access_token: string;
  expires_in: number;
  id_token?: string;
  refresh_token?: string;
}
interface Stored {
  at: string;
  until: number;
  idt: string | null;
  rt: string | null;
}

function stored(): Stored | null {
  try {
    return JSON.parse(sessionStorage.getItem(KEY) ?? 'null') as Stored | null;
  } catch {
    return null;
  }
}

function store(j: TokenResponse) {
  const old = stored();
  const next: Stored = {
    at: j.access_token,
    until: Date.now() + (j.expires_in - 15) * 1000,
    idt: j.id_token ?? old?.idt ?? null,
    rt: j.refresh_token ?? null,
  };
  sessionStorage.setItem(KEY, JSON.stringify(next));
}

export function accessToken(): string | null {
  const s = stored();
  return s && s.until > Date.now() ? s.at : null;
}

let refreshing: Promise<string | null> | null = null;

/**
 * Sessiz yenileme. Aynı anda tek istek: yenileme token'ı her kullanımda değişir (`revokeRefreshToken`), ikinci istek
 * eski token'la gidip oturumu düşürürdü. Keycloak reddederse oturum silinir → giriş kapısı; ağ hatasında kalır.
 */
export function refreshToken(): Promise<string | null> {
  refreshing ??= doRefresh().finally(() => {
    refreshing = null;
  });
  return refreshing;
}

async function doRefresh(): Promise<string | null> {
  const s = stored();
  if (!s?.rt) return null;
  try {
    const r = await fetch(`${ISSUER}/protocol/openid-connect/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', client_id: CLIENT_ID, refresh_token: s.rt }),
    });
    if (r.ok) {
      // Yanıt gelene kadar çıkış yapıldıysa oturum geri yazılmaz.
      if (!stored()) return null;
      store((await r.json()) as TokenResponse);
      return accessToken();
    }
    if (r.status === 400 || r.status === 401) sessionStorage.removeItem(KEY);
  } catch {
    /* ağ hatası: oturum kalır, sonraki istek yeniden dener */
  }
  return null;
}

/** Geçerli erişim token'ı; süresi dolduysa yenilenmişi. Oturum yoksa null. */
export const freshToken = async (): Promise<string | null> => accessToken() ?? (await refreshToken());

export function logout() {
  const idt = stored()?.idt;
  sessionStorage.removeItem(KEY);
  const q = new URLSearchParams({ client_id: CLIENT_ID, post_logout_redirect_uri: `${window.location.origin}/hesap` });
  if (idt) q.set('id_token_hint', idt);
  window.location.assign(`${ISSUER}/protocol/openid-connect/logout?${q}`);
}
