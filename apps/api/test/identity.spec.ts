import type { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { DbJwksStore } from '../src/modules/identity/jwks-store';
import { AdminGuard, OidcGuard, Roles, type UserRequest } from '../src/modules/identity/oidc.guard';
import {
  graceSecFromEnv,
  IdpResponseError,
  oidcConfigFromEnv,
  OidcVerifier,
  type VerifierOptions,
} from '../src/modules/identity/oidc-verifier';
import { type FakeOidc, startFakeOidc } from './support/fake-oidc';
import { createHarness, type Harness } from './support/harness';

/**
 * T-020 kimlik ve erişim. Kabul:
 *  - token'sız GET /v1/queue 401
 *  - FAMILY rolü 403
 *  - OTP olmadan operations girişi reddedilir (amr'de otp yoksa 401; Keycloak akışı da OTP'yi zorunlu kılar)
 */
let idp: FakeOidc;
let verifier: OidcVerifier;
beforeAll(async () => {
  idp = await startFakeOidc();
  verifier = new OidcVerifier(oidcConfigFromEnv({ ...idp.env, NODE_ENV: 'test' }));
});
afterAll(async () => {
  await idp.close();
});

class QueueLike {
  @Roles('OPERATOR', 'SUPERVISOR') queue() {}
  @Roles('ADMIN') admin() {}
  open() {}
}

const ctx = (
  headers: Record<string, string>,
  handler: keyof QueueLike = 'queue',
  at: { method?: string; originalUrl?: string } = {},
) => {
  const req: UserRequest = { headers, ...at };
  return {
    req,
    c: {
      switchToHttp: () => ({ getRequest: () => req }),
      getHandler: () => QueueLike.prototype[handler],
      getClass: () => QueueLike,
    } as unknown as ExecutionContext,
  };
};
const bearer = (t: string) => ({ authorization: `Bearer ${t}` });
const status = async (p: Promise<unknown> | (() => unknown)) => {
  try {
    await (typeof p === 'function' ? p() : p);
    return 'ok';
  } catch (e) {
    return (e as { status?: number; message?: string }).status ?? (e as Error).message;
  }
};

describe('OidcVerifier', () => {
  it('geçerli operations token → kimlik ve realm rolleri', async () => {
    const p = await verifier.verify(idp.token({ sub: 'op-1', roles: ['OPERATOR', 'offline_access'], name: 'Ayşe' }));
    expect(p).toEqual({ sub: 'op-1', realm: 'operations', roles: ['OPERATOR'], name: 'Ayşe' });
  });
  it('ES256 de kabul edilir', async () => {
    expect((await verifier.verify(idp.token({ alg: 'ES256' }))).realm).toBe('operations');
  });
  it.each([
    ['alg none', { alg: 'none' as const }],
    ['HS256 (açık anahtarı sır olarak kullanma)', { alg: 'HS256' as const }],
    ['yabancı anahtarla imza', { foreignKey: true }],
    ['süresi dolmuş', { expInSec: -60 }],
    ['yanlış aud', { aud: 'account' }],
    ['bilinmeyen realm', { realm: 'master' }],
    ['OTP olmadan operations', { amr: ['pwd'] }],
    ['ID token (typ)', { extra: { typ: 'ID' } }],
  ])('%s → reddedilir', async (_n, o) => {
    await expect(verifier.verify(idp.token(o))).rejects.toThrow();
  });
  it('consumers realm OTP istemez; operasyon rolü taşısa bile alınmaz', async () => {
    const p = await verifier.verify(idp.token({ realm: 'consumers', roles: ['FAMILY', 'ADMIN'] }));
    expect(p).toMatchObject({ realm: 'consumers', roles: ['FAMILY'] });
  });
  it('operations realm tüketici rolünü taşımaz', async () => {
    expect((await verifier.verify(idp.token({ roles: ['FAMILY', 'OPERATOR'] }))).roles).toEqual(['OPERATOR']);
  });
  it('bozuk biçim reddedilir', async () => {
    for (const t of ['', 'a.b', 'a.b.c', '...']) await expect(verifier.verify(t)).rejects.toThrow();
  });
  it('anahtar döndürülünce yeni kid için JWKS yeniden çekilir', async () => {
    const own = await startFakeOidc();
    try {
      const v = new OidcVerifier(oidcConfigFromEnv({ ...own.env }));
      await v.verify(own.token());
      own.rotate();
      await expect(v.verify(own.token())).rejects.toThrow(); // 30 sn içinde yeniden çekilmez (kid taşması)
      const later = new Date(Date.now() + 31_000);
      await expect(v.verify(own.token({ expInSec: 600 }), later)).resolves.toMatchObject({ realm: 'operations' });
    } finally {
      await own.close();
    }
  });
});

/** Kimlik sunucusu benzetimi: açık (gerçek sahte sağlayıcı), ağ hatası ya da HTTP durum kodu. */
function switchable(opts: VerifierOptions = {}) {
  const st = { mode: 'up' as 'up' | 'net' | number, calls: 0 };
  const v = new OidcVerifier(
    oidcConfigFromEnv({ ...idp.env, NODE_ENV: 'test' }),
    async (url) => {
      st.calls++;
      if (st.mode === 'net') throw new TypeError('fetch failed');
      if (st.mode !== 'up') throw new IdpResponseError(`HTTP ${st.mode}`, st.mode);
      return (await fetch(url)).json();
    },
    { graceSec: 900, ...opts },
  );
  return { v, st };
}
const after = (sec: number) => new Date(Date.now() + sec * 1000);

describe('kimlik sunucusu kesintisi (T-104, sistem-12)', () => {
  it('ağ hatasında süresi dolan operatör token’ı en çok 900 sn daha geçer; yalnız istenirse', async () => {
    const { v, st } = switchable();
    const t = idp.token({ sub: 'op-1', expInSec: 60 });
    expect(await v.verify(t)).not.toHaveProperty('graceExp');
    st.mode = 'net';
    await expect(v.verify(t, after(120))).rejects.toThrow('exp');
    expect(await v.verify(t, after(120), { grace: true })).toMatchObject({ sub: 'op-1', roles: ['OPERATOR'] });
    expect((await v.verify(t, after(950), { grace: true })).graceExp).toBeTypeOf('number');
    await expect(v.verify(t, after(965), { grace: true })).rejects.toThrow('exp');
    expect(v.authState(after(120))).toBe('grace');
  });
  it.each([401, 403, 404, 500])('sunucu %i dönüyorsa ayaktadır: uzatma yok', async (code) => {
    const { v, st } = switchable();
    const t = idp.token({ expInSec: 60 });
    await v.verify(t);
    st.mode = code;
    await expect(v.verify(t, after(120), { grace: true })).rejects.toThrow('exp');
    expect(v.authState(after(120))).toBe('ok');
  });
  it('vekil arkadaki kimlik sunucusuna ulaşamıyorsa (502–504) kapalı sayılır', async () => {
    for (const code of [502, 503, 504]) {
      const { v, st } = switchable();
      const t = idp.token({ expInSec: 60 });
      await v.verify(t);
      st.mode = code;
      expect((await v.verify(t, after(120), { grace: true })).graceExp).toBeTypeOf('number');
    }
  });
  it('sunucu geri gelince uzatma biter ve durum "ok" olur', async () => {
    const { v, st } = switchable();
    const t = idp.token({ expInSec: 60 });
    await v.verify(t);
    st.mode = 'net';
    await v.verify(t, after(120), { grace: true });
    st.mode = 'up';
    await expect(v.verify(t, after(140), { grace: true })).rejects.toThrow('exp');
    expect(v.authState(after(200))).toBe('ok');
  });
  it('bozuk imza, OTP’siz token ve tüketici token’ı kesintide de reddedilir', async () => {
    const { v, st } = switchable();
    await v.verify(idp.token());
    await v.verify(idp.token({ realm: 'consumers', roles: ['FAMILY'] }));
    st.mode = 'net';
    for (const o of [{ foreignKey: true }, { amr: ['pwd'] }, { aud: 'x' }, { realm: 'consumers', roles: ['FAMILY'] }])
      await expect(v.verify(idp.token({ ...o, expInSec: 60 }), after(120), { grace: true })).rejects.toThrow();
  });
  it('kapalı sunucu her istekte yeniden denenmez (istek 5 sn beklemesin)', async () => {
    const { v, st } = switchable();
    const t = idp.token({ expInSec: 60 });
    await v.verify(t);
    st.mode = 'net';
    await v.verify(t, after(700), { grace: true });
    const n = st.calls;
    for (let i = 0; i < 5; i++) await v.verify(t, after(701 + i), { grace: true });
    expect(st.calls).toBe(n);
  });
  it('AUTH_GRACE_SEC: varsayılan 900, üst sınır 900', () => {
    expect(graceSecFromEnv({})).toBe(900);
    expect(graceSecFromEnv({ AUTH_GRACE_SEC: '0' })).toBe(0);
    expect(() => graceSecFromEnv({ AUTH_GRACE_SEC: '3600' })).toThrow('AUTH_GRACE_SEC');
  });

  it('guard: yalnız olay yürütme uçlarında uzatır; kabul denetlenir, okuma dakikada bir', async () => {
    const uses: { sub: string; use: string }[] = [];
    const { v, st } = switchable({
      onGrace: async (g) => {
        uses.push(g);
      },
    });
    const g = new OidcGuard(v, new Reflector());
    const t = idp.token({ sub: 'op-9', expInSec: -120 }); // 2 dk önce doldu
    await v.verify(idp.token());
    st.mode = 'net';
    await v.verify(idp.token(), after(700)).catch(() => undefined); // yoklama: kapalı
    const call = (method: string, originalUrl: string) =>
      status(g.canActivate(ctx(bearer(t), 'queue', { method, originalUrl }).c));
    st.mode = 'net';
    expect(await call('GET', '/v1/queue?limit=50')).toBe('ok');
    expect(await call('GET', '/v1/ops/status')).toBe('ok');
    expect(await call('POST', '/v1/events/e1/chain/steps/1/call')).toBe('ok');
    expect(await call('POST', '/v1/events/e1/chain/steps/1/result')).toBe('ok');
    // Açık görüşme yürüsün: yazılım telefonu token'ı, bekletme, konferans, kapatma
    expect(await call('GET', '/v1/telephony/token')).toBe('ok');
    for (const a of ['hold', 'conference', 'hangup'])
      expect(await call('POST', `/v1/telephony/calls/c1/${a}`)).toBe('ok');
    for (const u of ['/v1/telephony/tokens', '/v1/telephony/config', '/v1/webhooks/cpaas/status'])
      expect(await call('GET', u)).toBe(401);
    for (const u of ['/v1/supervisor/dashboard', '/v1/queue-x', '/v1/operator/persons/search', '/x/v1/events/1', ''])
      expect(await call('GET', u)).toBe(401);
    expect(uses.map((u) => u.use)).toEqual([
      'GET QueueLike.queue',
      ...Array.from({ length: 5 }, () => 'POST QueueLike.queue'),
    ]);
    expect(uses.every((u) => u.sub === 'op-9')).toBe(true);
  });
});

describe('soğuk başlangıç: kalıcı JWKS (S-C-114)', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => {
    await h.close();
  });
  it('kimlik sunucusu kapalıyken yeni süreç 24 saate kadar son JWKS ile açılır; sonrası ve boş kopya 401', async () => {
    const store = new DbJwksStore(h.db);
    const cold = () => {
      const x = switchable({ store });
      x.st.mode = 'net';
      return x.v;
    };
    const t = idp.token({ sub: 'op-1' });
    await expect(cold().verify(t)).rejects.toThrow('jwks'); // hiç kopya yok
    await switchable({ store }).v.verify(t); // çalışan süreç kopyayı yazar
    expect(await cold().verify(t)).toMatchObject({ sub: 'op-1' });
    await expect(cold().verify(idp.token({ foreignKey: true }))).rejects.toThrow('imza');
    await h.pg.query("UPDATE identity.jwks_cache SET fetched_at = now() - interval '25 hours'");
    await expect(cold().verify(t)).rejects.toThrow('jwks');
    expect(JSON.stringify(await h.rows('SELECT jwks FROM identity.jwks_cache'))).not.toMatch(/"(d|p|q)":/);
  });
});

describe('oidcConfigFromEnv', () => {
  it('KEYCLOAK_URL → iki realm; operations MFA zorunlu', () => {
    const c = oidcConfigFromEnv({ KEYCLOAK_URL: 'http://kc:8080/' });
    expect(c.issuers).toEqual([
      { realm: 'operations', issuer: 'http://kc:8080/realms/operations', requireMfa: true },
      { realm: 'consumers', issuer: 'http://kc:8080/realms/consumers', requireMfa: false },
    ]);
    expect(c.audience).toBe('yanimda-api');
  });
  it('yapılandırma yoksa kapalı; üretimde MFA kapatılamaz', () => {
    expect(new OidcVerifier(oidcConfigFromEnv({})).enabled).toBe(false);
    expect(() =>
      oidcConfigFromEnv({ KEYCLOAK_URL: 'http://kc', OIDC_REQUIRE_MFA: 'false', NODE_ENV: 'production' }),
    ).toThrow();
  });
});

describe('OidcGuard ve @Roles', () => {
  const guard = () => new OidcGuard(verifier, new Reflector());
  it("token'sız kuyruk → 401", async () => {
    expect(await status(guard().canActivate(ctx({}).c))).toBe(401);
    expect(await status(guard().canActivate(ctx({ authorization: 'Basic eDp5' }).c))).toBe(401);
    expect(await status(guard().canActivate(ctx({ 'x-operator-id': 'op-dev' }).c))).toBe(401);
  });
  it('FAMILY rolü → 403', async () => {
    const t = idp.token({ realm: 'consumers', roles: ['FAMILY'] });
    expect(await status(guard().canActivate(ctx(bearer(t)).c))).toBe(403);
  });
  it('OTP olmadan operatör → 401', async () => {
    expect(await status(guard().canActivate(ctx(bearer(idp.token({ amr: ['pwd'] }))).c))).toBe(401);
  });
  it('OPERATOR → izin; req.user token kimliği', async () => {
    const { c, req } = ctx(bearer(idp.token({ sub: 'op-7' })));
    expect(await guard().canActivate(c)).toBe(true);
    expect(req.user).toMatchObject({ sub: 'op-7', roles: ['OPERATOR'] });
  });
  it('rol istemeyen uç geçerli token ile açılır; ADMIN ucu OPERATOR’a 403', async () => {
    expect(await guard().canActivate(ctx(bearer(idp.token({ realm: 'consumers', roles: ['FAMILY'] })), 'open').c)).toBe(
      true,
    );
    expect(await status(guard().canActivate(ctx(bearer(idp.token()), 'admin').c))).toBe(403);
  });
  it('kimlik sağlayıcı yapılandırılmamışsa 401', async () => {
    const g = new OidcGuard(new OidcVerifier(oidcConfigFromEnv({})), new Reflector());
    expect(await status(g.canActivate(ctx(bearer(idp.token())).c))).toBe(401);
  });
});

describe('AdminGuard', () => {
  const prev = process.env.ADMIN_TOKEN;
  afterEach(() => {
    if (prev === undefined) delete process.env.ADMIN_TOKEN;
    else process.env.ADMIN_TOKEN = prev;
  });
  const g = () => new AdminGuard(verifier);
  it('OIDC ADMIN → izin, OPERATOR → 403, geçersiz Bearer paylaşılan token’a düşmez → 401', async () => {
    process.env.ADMIN_TOKEN = 'dogru-token-123';
    expect(await g().canActivate(ctx(bearer(idp.token({ roles: ['ADMIN'] }))).c)).toBe(true);
    expect(await status(g().canActivate(ctx(bearer(idp.token())).c))).toBe(403);
    const bad = { authorization: 'Bearer bozuk', 'x-admin-token': 'dogru-token-123' };
    expect(await status(g().canActivate(ctx(bad).c))).toBe(401);
  });
  it('Bearer yoksa x-admin-token (betikler/CI)', async () => {
    process.env.ADMIN_TOKEN = 'dogru-token-123';
    expect(await g().canActivate(ctx({ 'x-admin-token': 'dogru-token-123' }).c)).toBe(true);
    expect(await status(g().canActivate(ctx({}).c))).toBe(403);
  });
  it('T-081 G-4: üretimde x-admin-token yok sayılır (401), OIDC ADMIN çalışır', async () => {
    const env = process.env.NODE_ENV;
    process.env.ADMIN_TOKEN = 'dogru-token-123';
    process.env.NODE_ENV = 'production';
    try {
      expect(await status(g().canActivate(ctx({ 'x-admin-token': 'dogru-token-123' }).c))).toBe(401);
      expect(await g().canActivate(ctx(bearer(idp.token({ roles: ['ADMIN'] }))).c)).toBe(true);
    } finally {
      process.env.NODE_ENV = env;
    }
  });
});
