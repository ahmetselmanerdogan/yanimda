import { createPublicKey, type KeyObject, verify } from 'node:crypto';

import { Logger } from '@nestjs/common';

import { safeError } from '../../common/safe-error';
import type { JwksStore } from './jwks-store';

/**
 * T-020 OIDC erişim token'ı doğrulama (Keycloak). Bağımlılık eklememek için node:crypto ile yazıldı.
 * - Yalnız RS256 / ES256 kabul edilir (alg: none, HS* reddedilir: açık anahtarı HMAC sırrı gibi kullanma saldırısı).
 * - iss yapılandırılmış realm'lerden biri olmalı; anahtarlar o realm'in JWKS'inden (discovery → jwks_uri) gelir.
 * - aud `yanimda-api` içermeli; exp/nbf 30 sn saat kayması payıyla.
 * - Roller realm'e bağlıdır: operasyon rolleri yalnız `operations`, tüketici rolleri yalnız `consumers` realm'inden.
 * - operations realm'inde amr içinde "otp" zorunludur (requireMfa): parolayla tek başına giriş reddedilir.
 * - T-104 (sistem-12): kimlik sunucusuna erişilemiyorsa (ağ hatası, zaman aşımı, vekilden 502–504) operatörün süresi
 *   dolan token'ı en çok AUTH_GRACE_SEC (900) daha geçer; yalnız çağıran `grace` isterse (olay yürütme uçları ve canlı
 *   kuyruk). İmza, alıcı, MFA ve rol denetimi aynen yapılır. Sunucu cevap veriyorsa (401 dahil) uzatma yoktur.
 * - Son başarılı JWKS kalıcı tutulur (JwksStore): API kesinti sırasında yeniden başlarsa en çok 24 saat onunla açılır.
 */

export type Realm = 'operations' | 'consumers';
export const OPERATION_ROLES = ['OPERATOR', 'SUPERVISOR', 'ADMIN'] as const;
export const CONSUMER_ROLES = ['ELDER', 'FAMILY'] as const;
export type Role = (typeof OPERATION_ROLES)[number] | (typeof CONSUMER_ROLES)[number];

const REALM_ROLES: Record<Realm, readonly Role[]> = { operations: OPERATION_ROLES, consumers: CONSUMER_ROLES };

export interface UserPrincipal {
  sub: string;
  realm: Realm;
  roles: Role[];
  /** Ekranda gösterilecek ad (ör. operatör adı). Log'a yazılmaz. */
  name?: string;
  /** Token'ın süresi doldu; kimlik sunucusu kapalı olduğu için geçici kabul edildi (saniye: exp). */
  graceExp?: number;
  /** Son parola girişi (epoch sn, `auth_time`): hassas işlemde yeniden giriş istenir (T-107). */
  authTime?: number;
  /** Token'ın alındığı istemci (`azp`, ör. family-app / family-web): rıza kaydının kanalı. */
  client?: string;
}

export interface IssuerConfig {
  realm: Realm;
  issuer: string;
  requireMfa: boolean;
}

export interface OidcConfig {
  issuers: IssuerConfig[];
  audience: string;
  clockSkewSec: number;
}

export class TokenError extends Error {}

const trimSlash = (s: string) => s.replace(/\/+$/, '');

/** Ortamdan yapılandırma. OIDC_*_ISSUER yoksa KEYCLOAK_URL/realms/<realm>. İkisi de yoksa realm kapalıdır. */
export function oidcConfigFromEnv(env: NodeJS.ProcessEnv = process.env): OidcConfig {
  const base = env.KEYCLOAK_URL ? `${trimSlash(env.KEYCLOAK_URL)}/realms` : undefined;
  const issuers: IssuerConfig[] = [];
  const ops = env.OIDC_OPERATIONS_ISSUER || (base && `${base}/operations`);
  const cons = env.OIDC_CONSUMERS_ISSUER || (base && `${base}/consumers`);
  if (ops) issuers.push({ realm: 'operations', issuer: trimSlash(ops), requireMfa: env.OIDC_REQUIRE_MFA !== 'false' });
  if (cons) issuers.push({ realm: 'consumers', issuer: trimSlash(cons), requireMfa: false });
  if (env.NODE_ENV === 'production' && env.OIDC_REQUIRE_MFA === 'false')
    throw new Error('Üretimde OIDC_REQUIRE_MFA=false olamaz');
  return { issuers, audience: env.OIDC_AUDIENCE || 'yanimda-api', clockSkewSec: 30 };
}

export type FetchJson = (url: string) => Promise<unknown>;

/** Kimlik sunucusu cevap verdi ama JWKS alınamadı: sunucu ayakta sayılır (502–504: vekil arkadakine ulaşamıyor). */
export class IdpResponseError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}
const isUnreachable = (e: unknown) =>
  e instanceof IdpResponseError ? [502, 503, 504].includes(e.status ?? 0) : !(e instanceof SyntaxError);

const defaultFetch: FetchJson = async (url) => {
  const r = await fetch(url, { signal: AbortSignal.timeout(5000) });
  if (!r.ok) throw new IdpResponseError(`HTTP ${r.status}`, r.status);
  return r.json();
};

export interface VerifierOptions {
  store?: JwksStore;
  /** Kimlik sunucusu kapalıyken süresi dolmuş operatör token'ının ek ömrü (sn). 0 = kapalı. */
  graceSec?: number;
  /** Uzatmayla kabul edilen istek (denetim). */
  onGrace?: (g: { sub: string; use: string }) => Promise<void>;
}

/** AUTH_GRACE_SEC: varsayılan 900; en çok 900 (daha uzunu iptal edilmiş oturumu yaşatır). */
export const graceSecFromEnv = (env: NodeJS.ProcessEnv = process.env): number => {
  const n = Number(env.AUTH_GRACE_SEC || MAX_GRACE_SEC);
  if (!Number.isInteger(n) || n < 0 || n > MAX_GRACE_SEC)
    throw new Error(`AUTH_GRACE_SEC 0–${MAX_GRACE_SEC} arası tam sayı olmalı`);
  return n;
};

/** JWKS anahtarı (RFC 7517). @types/node 26'da `node:crypto` JsonWebKey dışa vermez; kendi tipimiz. */
interface Jwk {
  kty?: string;
  crv?: string;
  kid?: string;
  use?: string;
  alg?: string;
  [k: string]: unknown;
}
type JwkInput = Extract<Parameters<typeof createPublicKey>[0], { format: 'jwk' }>;

interface KeySet {
  keys: Map<string, { key: KeyObject; alg?: string }>;
  fetchedAt: number;
}

/** Bilinmeyen kid'de JWKS en fazla bu aralıkla yeniden çekilir (anahtar döndürme). */
const REFETCH_MIN_MS = 30_000;
/** Bilinen anahtarlar da bu süre sonra tazelenir (iptal edilmiş anahtar kullanılmaya devam etmesin). */
const MAX_AGE_MS = 10 * 60_000;

/** Kalıcı kopyadan okunan JWKS en çok bu kadar eski olabilir. */
const STORED_MAX_AGE_MS = 24 * 3600_000;
/** Değişmeyen JWKS bu aralıktan sık yazılmaz. */
const STORE_EVERY_MS = 5 * 60_000;
const MAX_GRACE_SEC = 900;
/** Erişilebilirlik sonucu bu süre geçerli: kapalıyken her istek 5 sn beklemesin, açılınca uzatma hemen bitsin. */
const PROBE_DOWN_MS = 15_000;
const PROBE_UP_MS = 3_000;
/** Son uzatmadan sonra `auth: grace` bu kadar gösterilir. */
const GRACE_SHOWN_MS = 60_000;

const ALGS = { RS256: { hash: 'sha256', ec: false }, ES256: { hash: 'sha256', ec: true } } as const;
type Alg = keyof typeof ALGS;

export class OidcVerifier {
  private readonly log = new Logger('Oidc');
  private readonly sets = new Map<string, KeySet>();
  private readonly inflight = new Map<string, Promise<KeySet>>();
  /** Kimlik sunucusuna son denemenin sonucu. */
  private readonly reach = new Map<string, { up: boolean; at: number }>();
  private readonly saved = new Map<string, { at: number; kids: string }>();
  private readonly graceReads = new Map<string, number>();
  private lastGraceAt = -Infinity;
  readonly graceSec: number;

  constructor(
    readonly config: OidcConfig,
    private readonly fetchJson: FetchJson = defaultFetch,
    private readonly opts: VerifierOptions = {},
  ) {
    this.graceSec = opts.graceSec ?? 0;
  }

  get enabled(): boolean {
    return this.config.issuers.length > 0;
  }

  /** Geçerliyse kimlik; değilse TokenError (mesaj istemciye dönmez, guard genel 401 verir). */
  async verify(token: string, now = new Date(), opts: { grace?: boolean } = {}): Promise<UserPrincipal> {
    const parts = token.split('.');
    if (parts.length !== 3) throw new TokenError('biçim');
    const [h, p, s] = parts as [string, string, string];
    const header = parseJson<{ alg?: string; kid?: string; typ?: string }>(h);
    const claims = parseJson<Record<string, unknown>>(p);
    if (!header || !claims) throw new TokenError('biçim');
    if (!header.alg || !(header.alg in ALGS)) throw new TokenError('alg');
    const alg = header.alg as Alg;

    const iss = typeof claims.iss === 'string' ? trimSlash(claims.iss) : '';
    const issuer = this.config.issuers.find((i) => i.issuer === iss);
    if (!issuer) throw new TokenError('iss');

    const key = await this.keyFor(issuer.issuer, header.kid, now);
    if (key.alg && key.alg !== alg) throw new TokenError('alg');
    const ok = verify(
      ALGS[alg].hash,
      Buffer.from(`${h}.${p}`),
      ALGS[alg].ec ? { key: key.key, dsaEncoding: 'ieee-p1363' } : key.key,
      Buffer.from(s, 'base64url'),
    );
    if (!ok) throw new TokenError('imza');

    const t = Math.floor(now.getTime() / 1000);
    const skew = this.config.clockSkewSec;
    if (typeof claims.exp !== 'number') throw new TokenError('exp');
    const expired = claims.exp + skew <= t;
    if (expired && (!opts.grace || issuer.realm !== 'operations' || claims.exp + this.graceSec <= t))
      throw new TokenError('exp');
    if (typeof claims.nbf === 'number' && claims.nbf - skew > t) throw new TokenError('nbf');
    const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!aud.includes(this.config.audience)) throw new TokenError('aud');
    if (claims.typ !== undefined && claims.typ !== 'Bearer') throw new TokenError('typ'); // ID/refresh token değil
    if (typeof claims.sub !== 'string' || !claims.sub) throw new TokenError('sub');

    if (issuer.requireMfa) {
      const amr = Array.isArray(claims.amr) ? claims.amr : [];
      if (!amr.includes('otp')) throw new TokenError('mfa');
    }

    const allowed = REALM_ROLES[issuer.realm];
    const raw = (claims.realm_access as { roles?: unknown } | undefined)?.roles;
    const roles = (Array.isArray(raw) ? raw : []).filter((r): r is Role => allowed.includes(r as Role));
    const name =
      typeof claims.name === 'string'
        ? claims.name
        : typeof claims.preferred_username === 'string'
          ? claims.preferred_username
          : undefined;
    // En sonda: diğer denetimlerden geçmeyen token için kimlik sunucusu yoklanmaz.
    if (expired) {
      if (await this.reachable(issuer.issuer, now)) throw new TokenError('exp');
      this.lastGraceAt = now.getTime();
    }
    return {
      sub: claims.sub,
      realm: issuer.realm,
      roles,
      ...(name ? { name } : {}),
      ...(expired ? { graceExp: claims.exp } : {}),
      ...(typeof claims.auth_time === 'number' ? { authTime: claims.auth_time } : {}),
      ...(typeof claims.azp === 'string' ? { client: claims.azp } : {}),
    };
  }

  /**
   * Uzatmayla kabul edilen kullanım denetime yazılır (`auth.grace`). Değiştiren her istek ayrı; okumalar (konsol
   * 5 sn'de bir yoklar) token başına dakikada bir. Denetim yazılamazsa alarm işi durmaz, hata log'a düşer.
   */
  async auditGrace(user: UserPrincipal, use: { method: string; what: string }, now = new Date()): Promise<void> {
    if (user.graceExp === undefined || !this.opts.onGrace) return;
    if (use.method === 'GET') {
      const key = `${user.sub}:${user.graceExp}`;
      if (now.getTime() - (this.graceReads.get(key) ?? -Infinity) < 60_000) return;
      if (this.graceReads.size > 5_000) this.graceReads.clear();
      this.graceReads.set(key, now.getTime());
    }
    try {
      await this.opts.onGrace({ sub: user.sub, use: `${use.method} ${use.what}` });
    } catch (e) {
      this.log.error(`auth.grace denetimi yazılamadı: ${safeError(e)}`);
    }
  }

  /** `GET /v1/ops/status.auth`: operatör oturumları kimlik sunucusu olmadan mı sürüyor. */
  authState(now = new Date()): 'ok' | 'grace' {
    const ops = this.config.issuers.find((i) => i.realm === 'operations');
    if (!ops) return 'ok';
    const r = this.reach.get(ops.issuer);
    if (!r || r.up) return 'ok';
    // Kapalı biliniyor: arka planda yeniden yokla (sunucu geri gelince bant kalksın).
    if (now.getTime() - r.at > PROBE_DOWN_MS) void this.load(ops.issuer, now).catch(() => undefined);
    return this.sets.has(ops.issuer) || now.getTime() - this.lastGraceAt < GRACE_SHOWN_MS ? 'grace' : 'ok';
  }

  /** Operasyon realm'inin kimlik sunucusu şu an kapalı mı (canlı bağlantı kapatılmadan önce sorulur). */
  async idpDown(now = new Date()): Promise<boolean> {
    const ops = this.config.issuers.find((i) => i.realm === 'operations');
    return !!ops && this.graceSec > 0 && !(await this.reachable(ops.issuer, now));
  }

  private async reachable(issuer: string, now: Date): Promise<boolean> {
    const last = this.reach.get(issuer);
    const age = last ? now.getTime() - last.at : Infinity;
    if (last && age >= 0 && age < (last.up ? PROBE_UP_MS : PROBE_DOWN_MS)) return last.up;
    await this.load(issuer, now).catch(() => undefined);
    return this.reach.get(issuer)?.up ?? false;
  }

  private async keyFor(issuer: string, kid: string | undefined, now: Date) {
    let set = this.sets.get(issuer);
    const age = set ? now.getTime() - set.fetchedAt : Infinity;
    const find = (s?: KeySet) => s && (kid ? s.keys.get(kid) : s.keys.size === 1 ? [...s.keys.values()][0] : undefined);
    if (!find(set) || age > MAX_AGE_MS) {
      // Sunucu kapalıyken elde anahtar seti varsa her istek yeniden denemez (deneme 5 sn sürebilir).
      const r = this.reach.get(issuer);
      const waiting = !!r && !r.up && now.getTime() - r.at < PROBE_DOWN_MS;
      if (!set || (age > REFETCH_MIN_MS && !waiting)) set = await this.load(issuer, now);
    }
    const key = find(set);
    if (!key) throw new TokenError('kid');
    return key;
  }

  private load(issuer: string, now: Date): Promise<KeySet> {
    const running = this.inflight.get(issuer);
    if (running) return running;
    const p = (async () => {
      try {
        const disc = (await this.fetchJson(`${issuer}/.well-known/openid-configuration`)) as { jwks_uri?: string };
        if (!disc?.jwks_uri) throw new IdpResponseError('jwks_uri yok');
        const jwks = (await this.fetchJson(disc.jwks_uri)) as { keys?: Jwk[] };
        const set = { keys: keysOf(jwks), fetchedAt: now.getTime() };
        this.sets.set(issuer, set);
        this.reach.set(issuer, { up: true, at: now.getTime() });
        await this.persist(issuer, jwks, set, now);
        return set;
      } catch (e) {
        this.reach.set(issuer, { up: !isUnreachable(e), at: now.getTime() });
        this.log.warn(`JWKS alınamadı (${issuer}): ${(e as Error).message}`);
        const stale = this.sets.get(issuer) ?? (await this.restore(issuer, now));
        if (stale) return stale; // kimlik sağlayıcı kısa süre erişilemezse son bilinen anahtarlarla devam
        throw new TokenError('jwks');
      } finally {
        this.inflight.delete(issuer);
      }
    })();
    this.inflight.set(issuer, p);
    return p;
  }

  private async persist(issuer: string, jwks: unknown, set: KeySet, now: Date): Promise<void> {
    if (!this.opts.store || !set.keys.size) return;
    const kids = [...set.keys.keys()].sort().join(',');
    const last = this.saved.get(issuer);
    if (last && last.kids === kids && now.getTime() - last.at < STORE_EVERY_MS) return;
    try {
      await this.opts.store.save(issuer, jwks, now);
      this.saved.set(issuer, { at: now.getTime(), kids });
    } catch (e) {
      this.log.warn(`JWKS kopyası yazılamadı: ${safeError(e)}`);
    }
  }

  /** Soğuk başlangıç: bellekte anahtar yok, kimlik sunucusu da yok → en çok 24 saatlik kalıcı kopya. */
  private async restore(issuer: string, now: Date): Promise<KeySet | undefined> {
    if (!this.opts.store) return undefined;
    try {
      const s = await this.opts.store.load(issuer);
      if (!s || now.getTime() - s.fetchedAt.getTime() > STORED_MAX_AGE_MS) return undefined;
      const set = { keys: keysOf(s.jwks as { keys?: Jwk[] }), fetchedAt: s.fetchedAt.getTime() };
      if (!set.keys.size) return undefined;
      this.sets.set(issuer, set);
      this.log.warn(`Kimlik sunucusu yok: kalıcı JWKS kopyası kullanılıyor (${issuer})`);
      return set;
    } catch (e) {
      this.log.warn(`JWKS kopyası okunamadı: ${safeError(e)}`);
      return undefined;
    }
  }
}

function keysOf(jwks: { keys?: Jwk[] } | null | undefined): KeySet['keys'] {
  const keys: KeySet['keys'] = new Map();
  for (const k of jwks?.keys ?? []) {
    if (k.use && k.use !== 'sig') continue;
    if (k.kty !== 'RSA' && !(k.kty === 'EC' && k.crv === 'P-256')) continue;
    try {
      keys.set(k.kid ?? '', { key: createPublicKey({ key: k as JwkInput['key'], format: 'jwk' }), alg: k.alg });
    } catch {
      /* bozuk anahtar atlanır */
    }
  }
  return keys;
}

function parseJson<T>(b64: string): T | null {
  try {
    const v = JSON.parse(Buffer.from(b64, 'base64url').toString('utf8')) as unknown;
    return v && typeof v === 'object' ? (v as T) : null;
  } catch {
    return null;
  }
}
