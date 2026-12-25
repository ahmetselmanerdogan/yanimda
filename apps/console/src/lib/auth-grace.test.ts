import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** T-108 (sistem-5): Keycloak'a ulaşılamıyorsa oturum 15 dk korunur; reddedilen yenileme uzatılmaz. */
const T0 = Date.parse('2026-12-01T10:00:00Z');
const EXP = T0 / 1000 + 60;
const silent = vi.fn<() => Promise<unknown>>();
const callback = vi.fn<() => Promise<unknown>>();
const redirect = vi.fn<(a: unknown) => Promise<void>>(async () => undefined);
vi.mock('oidc-client-ts', () => ({
  UserManager: class {
    signinSilent = silent;
    signinRedirectCallback = callback;
    signinRedirect = redirect;
    getUser = async () => ({
      access_token: 'eski',
      refresh_token: 'r',
      expires_at: EXP,
      expired: Date.now() / 1000 >= EXP,
    });
  },
  WebStorageStateStore: class {},
}));
const replaceState = vi.fn();
const page = (pathname: string, search = '') =>
  vi.stubGlobal('window', {
    location: { origin: 'http://localhost:5173', pathname, search },
    sessionStorage: {},
    history: { replaceState },
  });

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  silent.mockReset();
  replaceState.mockReset();
  page('/');
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('kimlik sunucusu yokken oturum', () => {
  it('ağ hatasında token bitişinden 15 dk sonrasına kadar kullanılır; sonra oturum biter', async () => {
    const a = await import('./auth');
    silent.mockRejectedValue(new TypeError('Failed to fetch'));
    expect(await a.currentToken()).toBe('eski');
    expect(a.authGrace()).toBe(false);
    vi.setSystemTime(EXP * 1000 + 1000);
    expect(await a.currentToken()).toBe('eski');
    expect(a.authGrace()).toBe(true);
    expect(await a.sessionLost()).toBe(false);
    vi.setSystemTime(EXP * 1000 + a.GRACE_MS + 1000);
    expect(await a.currentToken()).toBeNull();
    expect(a.authGrace()).toBe(false);
    expect(await a.sessionLost()).toBe(true);
  });
  it('uzatmada istekler asılı kalan yenilemeyi beklemez; yenileme 15 sn’de bir denenir', async () => {
    const a = await import('./auth');
    a.noteRenewError(new TypeError('Failed to fetch')); // otomatik yenileme token bitmeden denedi
    vi.setSystemTime(EXP * 1000 + 1000);
    silent.mockReturnValue(new Promise(() => undefined));
    expect(await a.currentToken()).toBe('eski');
    expect(await a.currentToken()).toBe('eski');
    expect(silent).toHaveBeenCalledTimes(1);
  });
  it('Keycloak reddettiyse (oturum kapandı) uzatma yok; sunucu dönünce uzatma biter', async () => {
    const a = await import('./auth');
    vi.setSystemTime(EXP * 1000 + 1000);
    silent.mockRejectedValueOnce(Object.assign(new Error('x'), { error: 'invalid_grant' }));
    expect(await a.currentToken()).toBeNull();
    silent.mockRejectedValueOnce(Object.assign(new Error('x'), { error: 'temporarily_unavailable' }));
    expect(await a.currentToken()).toBe('eski');
    expect(a.authGrace()).toBe(true);
    silent.mockResolvedValueOnce({ access_token: 'yeni' });
    await a.renew();
    expect(a.authGrace()).toBe(false);
  });
});

describe('bildirimden açılan olay girişten sonra da açılır', () => {
  it('giriş isteği yolu taşır; dönüşte adres geri yüklenir, dış adres kabul edilmez', async () => {
    page('/konsol', '?event=e1');
    const a = await import('./auth');
    await a.signIn();
    expect(redirect).toHaveBeenCalledWith({ state: { returnTo: '/konsol?event=e1' } });
    page('/', '?code=c&state=s');
    callback.mockResolvedValueOnce({ access_token: 't', state: { returnTo: '/konsol?event=e1' } });
    await a.restoreSession();
    expect(replaceState).toHaveBeenCalledWith({}, '', '/konsol?event=e1');
    expect(a.returnPath('//evil.example')).toBeNull();
    expect(a.returnPath('/\\evil.example')).toBeNull();
    expect(a.returnPath('https://evil.example')).toBeNull();
    expect(a.returnPath(undefined)).toBeNull();
  });
});
