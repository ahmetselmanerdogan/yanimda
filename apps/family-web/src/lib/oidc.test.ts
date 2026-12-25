import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { api } from './api';
import { accessToken, completeLogin, freshToken, login, personParam, refreshToken, takeReturnPath } from './oidc';

const PERSON = '01960000-0000-7000-8000-000000000002';
const KEY = 'yanimda.oidc';
let store: Map<string, string>;
let fetchMock: ReturnType<typeof vi.fn>;
let assigned: string[];

const json = (status: number, body: unknown = {}) => new Response(JSON.stringify(body), { status });
const tokens = (n: number) => json(200, { access_token: `at${n}`, expires_in: 300, refresh_token: `rt${n}` });
const session = (over: Record<string, unknown> = {}) =>
  store.set(KEY, JSON.stringify({ at: 'at1', until: Date.now() + 60_000, idt: 'id', rt: 'rt1', ...over }));

beforeEach(() => {
  store = new Map();
  assigned = [];
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal('sessionStorage', {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  });
  vi.stubGlobal('window', {
    location: { origin: 'http://web', search: '', assign: (u: string) => void assigned.push(u) },
  });
});
afterEach(() => vi.unstubAllGlobals());

describe('sessiz oturum yenileme (T-107)', () => {
  it('geçerli token yenilenmez; süresi dolunca yenileme token’ı değişerek saklanır', async () => {
    session();
    expect(await freshToken()).toBe('at1');
    expect(fetchMock).not.toHaveBeenCalled();
    session({ until: Date.now() - 1 });
    fetchMock.mockResolvedValueOnce(tokens(2));
    expect(await freshToken()).toBe('at2');
    expect(String(fetchMock.mock.calls[0]![1].body)).toContain('grant_type=refresh_token');
    expect(JSON.parse(store.get(KEY)!)).toMatchObject({ rt: 'rt2', idt: 'id' });
    expect(accessToken()).toBe('at2');
  });

  it('aynı anda tek yenileme isteği (dönen token ikinci kez kullanılmaz)', async () => {
    session({ until: 0 });
    fetchMock.mockResolvedValueOnce(tokens(2));
    expect(await Promise.all([freshToken(), freshToken(), refreshToken()])).toEqual(['at2', 'at2', 'at2']);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('oturum bitmişse silinir; ağ hatasında ve sunucu arızasında kalır', async () => {
    session({ until: 0 });
    fetchMock.mockRejectedValueOnce(new TypeError('ağ'));
    expect(await freshToken()).toBeNull();
    fetchMock.mockResolvedValueOnce(json(503));
    expect(await freshToken()).toBeNull();
    expect(store.has(KEY)).toBe(true);
    fetchMock.mockResolvedValueOnce(json(400, { error: 'invalid_grant' }));
    expect(await freshToken()).toBeNull();
    expect(store.has(KEY)).toBe(false);
    expect(await freshToken()).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('API 401: bir kez yenilenip yinelenir; yenileme de olmazsa 401 döner', async () => {
    session();
    fetchMock
      .mockResolvedValueOnce(json(401))
      .mockResolvedValueOnce(tokens(2))
      .mockResolvedValueOnce(json(200, { items: [] }));
    expect(await api.persons('at1')).toEqual({ items: [] });
    expect(fetchMock.mock.calls[2]![1].headers.authorization).toBe('Bearer at2');
    fetchMock.mockReset();
    fetchMock.mockResolvedValueOnce(json(401)).mockResolvedValueOnce(json(400));
    await expect(api.persons('at2')).rejects.toMatchObject({ status: 401 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('giriş dönüşü', () => {
  const callback = async () => {
    const { state } = JSON.parse(store.get(`${KEY}.pkce`)!) as { state: string };
    fetchMock.mockResolvedValueOnce(tokens(1));
    return completeLogin(new URLSearchParams({ code: 'c', state }));
  };

  it('?kisi= girişten sonra korunur; UUID olmayan ve bilinmeyen yol atılır', async () => {
    window.location.search = `?kisi=${PERSON}`;
    await login();
    expect(await callback()).toBe(true);
    expect(takeReturnPath()).toBe(`/hesap?kisi=${PERSON}`);
    expect(takeReturnPath()).toBe('/hesap');
    expect(personParam('?kisi=../x')).toBeNull();
    store.set(`${KEY}.return`, `//kotu.example?kisi=${PERSON}`);
    expect(takeReturnPath()).toBe('/hesap');
    store.set(`${KEY}.return`, '/hesap/davet');
    expect(takeReturnPath()).toBe('/hesap/davet');
  });

  it('yeniden giriş (sahiplik devri) parolayı yeniden sorar', async () => {
    await login('/hesap', { reauth: true, personId: PERSON });
    expect(new URL(assigned[0]!).searchParams.get('prompt')).toBe('login');
    expect(takeReturnPath()).toBe(`/hesap?kisi=${PERSON}`);
    await login();
    expect(new URL(assigned[1]!).searchParams.has('prompt')).toBe(false);
  });
});
