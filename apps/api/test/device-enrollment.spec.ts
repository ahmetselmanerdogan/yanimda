import { createHmac } from 'node:crypto';

import type { ExecutionContext } from '@nestjs/common';
import { drizzle } from 'drizzle-orm/pglite';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { MemoryWindow } from '../src/common/memory-window';
import { OpenApiBody } from '../src/common/openapi-body';
import type { Db } from '../src/db/client';
import * as schema from '../src/db/schema';
import { bridgeAddressKey } from '../src/modules/device/bridged.service';
import { CompanionService } from '../src/modules/device/companion.service';
import {
  DEVICE_TOKEN_ALARM_GRACE_SEC,
  deviceTokenKeyring,
  parseDeviceTokenSecrets,
  signDeviceToken,
  verifyDeviceToken,
} from '../src/modules/device/device-token';
import {
  type DeviceRequest,
  DeviceTokenGuard,
  DeviceTokenRefreshGuard,
  SignalAuthGuard,
} from '../src/modules/device/device-token.guard';
import { EnrollmentController } from '../src/modules/device/enrollment.controller';
import {
  type DevicePrincipal,
  ENROLL_MAX_FAILURES,
  ENROLL_MAX_FAILURES_TOTAL,
  ENROLL_SLOW_EVERY_SEC,
  EnrollmentService,
  etagMatches,
} from '../src/modules/device/enrollment.service';
import { simulatorEnabled } from '../src/modules/device/simulator-mode';
import { ProtectionService } from '../src/modules/event/protection.service';
import { loadRulePack, staticRules } from '../src/modules/event/rules.loader';
import { SignalController } from '../src/modules/signal/signal.controller';
import { createHarness, type Harness, sig } from './support/harness';

/**
 * T-041 cihaz kaydı ve yapılandırma. Kabul:
 *  - yanlış kod 400
 *  - token iptali (aile "cihazı kaldır") sonrası 401
 *  - config ETag 304
 * + davet kodu 15 dk sonra geçersiz (T-040 kabulünün bu görevdeki parçası), kod düz metin saklanmaz.
 */
const SECRET = 'test-secret-0123456789abcdef0123456789';
const PERSON = '00000000-0000-0000-0000-0000000000a1';
const OTHER = '00000000-0000-0000-0000-0000000000a2';
const DEV = '7c1e3f4a-2b5d-4e6f-8a9b-0c1d2e3f4a5b';
const DEV2 = '7c1e3f4a-2b5d-4e6f-8a9b-0c1d2e3f4a5c';
const WATCH = '7c1e3f4a-2b5d-4e6f-8a9b-0c1d2e3f4a5d';
const T0 = new Date('2026-11-09T09:00:00Z');
const later = (min: number) => new Date(T0.getTime() + min * 60_000);

let h: Harness;
let svc: EnrollmentService;
beforeAll(async () => {
  h = await createHarness();
});
beforeEach(async () => {
  await h.reset();
  await h.pg.exec(`INSERT INTO profile.protected_person (id, display_name) VALUES
    ('${PERSON}', 'A'), ('${OTHER}', 'B')`);
  svc = new EnrollmentService(
    h.db,
    h.redis as never,
    new ProtectionService(h.db, h.outbox),
    staticRules(loadRulePack()),
    SECRET,
  );
});
afterAll(async () => {
  await h.close();
});

const enrollBody = (code: string, extra: Record<string, unknown> = {}) => ({
  inviteCode: code,
  deviceId: DEV,
  kind: 'IOS_PHONE',
  model: 'iPhone17,1',
  osVersion: '26.1',
  appVersion: '0.1.0',
  ...extra,
});
const status = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'ok';
  } catch (e) {
    return (e as { status?: number }).status;
  }
};

const errorCode = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'ok';
  } catch (e) {
    const r = (e as { getResponse?: () => { code?: string } }).getResponse?.();
    return `${(e as { status?: number }).status}:${r?.code}`;
  }
};

describe('cihaz token (HS256)', () => {
  const c = { sub: DEV, pp: PERSON, kind: 'IOS_PHONE' };
  it('imzalanır ve doğrulanır; 1 yıl geçerli', () => {
    const { token, claims } = signDeviceToken(c, SECRET, T0);
    expect(claims.exp - claims.iat).toBe(365 * 24 * 3600);
    expect(verifyDeviceToken(token, SECRET, T0)).toMatchObject({ sub: DEV, pp: PERSON, typ: 'device' });
  });
  it('yanlış anahtar, değiştirilmiş gövde, süresi dolmuş, alg:none → null', () => {
    const { token } = signDeviceToken(c, SECRET, T0);
    expect(verifyDeviceToken(token, 'baska-anahtar-0123456789abcdef0123', T0)).toBeNull();
    const [hd, , sig] = token.split('.');
    const forged = Buffer.from(JSON.stringify({ ...c, sub: DEV2, typ: 'device', exp: 9e9 })).toString('base64url');
    expect(verifyDeviceToken(`${hd}.${forged}.${sig}`, SECRET, T0)).toBeNull();
    expect(verifyDeviceToken(token, SECRET, new Date(T0.getTime() + 366 * 24 * 3600_000))).toBeNull();
    const none = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
    expect(verifyDeviceToken(`${none}.${token.split('.')[1]}.`, SECRET, T0)).toBeNull();
    expect(verifyDeviceToken('abc', SECRET, T0)).toBeNull();
  });
});

/** T-081 G-7 (ASVS 1.6.3): `DEVICE_TOKEN_SECRETS` çoklu anahtar + başlıkta `kid`; eski tek anahtarla geriye uyumlu. */
describe('cihaz token anahtar döndürme (kid)', () => {
  const c = { sub: DEV, pp: PERSON, kind: 'IOS_PHONE' };
  const NEW = 'yeni-anahtar-2027-0123456789abcdef0123';
  const OLD2 = 'eski-anahtar-2026-0123456789abcdef0123';
  const hdr = (t: string) => JSON.parse(Buffer.from(t.split('.')[0]!, 'base64url').toString()) as object;

  it('tek DEVICE_TOKEN_SECRET: başlık değişmez (kid yok), eski token doğrulanır', () => {
    const ring = deviceTokenKeyring({ NODE_ENV: 'production', DEVICE_TOKEN_SECRET: SECRET });
    const { token } = signDeviceToken(c, ring, T0);
    expect(hdr(token)).toEqual({ alg: 'HS256', typ: 'JWT' });
    // Bu değişiklikten önce üretilmiş token (string anahtar = eski API) yeni anahtarlıkla doğrulanır.
    expect(verifyDeviceToken(signDeviceToken(c, SECRET, T0).token, ring, T0)).toMatchObject({ sub: DEV });
  });

  it('DEVICE_TOKEN_SECRETS: ilki imzalar (kid başlıkta), hepsi doğrular; kid’siz token eski anahtarla', () => {
    const before = deviceTokenKeyring({ NODE_ENV: 'production', DEVICE_TOKEN_SECRETS: `k2026:${OLD2}` });
    const oldKid = signDeviceToken(c, before, T0).token;
    expect(hdr(oldKid)).toEqual({ alg: 'HS256', typ: 'JWT', kid: 'k2026' });
    const legacyTok = signDeviceToken(c, SECRET, T0).token;

    const ring = deviceTokenKeyring({
      NODE_ENV: 'production',
      DEVICE_TOKEN_SECRETS: `k2027:${NEW}, k2026:${OLD2}`,
      DEVICE_TOKEN_SECRET: SECRET,
    });
    const fresh = signDeviceToken(c, ring, T0).token;
    expect(hdr(fresh)).toEqual({ alg: 'HS256', typ: 'JWT', kid: 'k2027' });
    for (const t of [fresh, oldKid, legacyTok]) expect(verifyDeviceToken(t, ring, T0)).toMatchObject({ sub: DEV });

    // Eski anahtar listeden çıkınca onunla imzalı token'lar reddedilir; kid'siz token eski tek anahtar yoksa reddedilir.
    const after = deviceTokenKeyring({ NODE_ENV: 'production', DEVICE_TOKEN_SECRETS: `k2027:${NEW}` });
    expect(verifyDeviceToken(fresh, after, T0)).not.toBeNull();
    expect(verifyDeviceToken(oldKid, after, T0)).toBeNull();
    expect(verifyDeviceToken(legacyTok, after, T0)).toBeNull();
  });

  it('ilk geçiş fazları: legacy:<eski>,yeni → legacy imzalar (kid yok); sonra yeni başa; sonra eski çıkar', () => {
    const legacyTok = signDeviceToken(c, SECRET, T0).token;
    // Faz 1: imzalayan değişmez (kid'siz) → henüz yeni listeyi bilmeyen örnekler de yeni token'ları doğrular.
    const p1 = deviceTokenKeyring({ NODE_ENV: 'production', DEVICE_TOKEN_SECRETS: `legacy:${SECRET},k2027:${NEW}` });
    const t1 = signDeviceToken(c, p1, T0).token;
    expect(hdr(t1)).toEqual({ alg: 'HS256', typ: 'JWT' });
    expect(verifyDeviceToken(t1, SECRET, T0)).not.toBeNull();
    // Faz 2: yeni anahtar imzalar; Faz 1'de dağıtılmış örnekler onu zaten doğrular.
    const p2 = deviceTokenKeyring({ NODE_ENV: 'production', DEVICE_TOKEN_SECRETS: `k2027:${NEW},legacy:${SECRET}` });
    const t2 = signDeviceToken(c, p2, T0).token;
    expect(hdr(t2)).toMatchObject({ kid: 'k2027' });
    for (const ring of [p1, p2])
      for (const t of [legacyTok, t1, t2]) expect(verifyDeviceToken(t, ring, T0)).not.toBeNull();
    // `kid: legacy` başlığı kabul edilmez (ayrılmış ad).
    const h = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT', kid: 'legacy' })).toString('base64url');
    const [, p] = legacyTok.split('.');
    const sig = createHmac('sha256', SECRET).update(`${h}.${p}`).digest('base64url');
    expect(verifyDeviceToken(`${h}.${p}.${sig}`, p2, T0)).toBeNull();
    // DEVICE_TOKEN_SECRET ile listedeki legacy çelişirse açılmaz.
    expect(() =>
      deviceTokenKeyring({ NODE_ENV: 'test', DEVICE_TOKEN_SECRETS: `legacy:${NEW}`, DEVICE_TOKEN_SECRET: SECRET }),
    ).toThrow(/farklı/);
  });

  it('kid sahteciliği: bilinmeyen kid, başka anahtarın kid’i, kanonik olmayan başlık, alg:none → null', () => {
    const ring = deviceTokenKeyring({ NODE_ENV: 'test', DEVICE_TOKEN_SECRETS: `a:${NEW},b:${OLD2}` });
    const tok = signDeviceToken(c, ring, T0).token;
    const [, p, s] = tok.split('.');
    const h = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
    expect(verifyDeviceToken(`${h({ alg: 'HS256', typ: 'JWT', kid: 'b' })}.${p}.${s}`, ring, T0)).toBeNull();
    expect(verifyDeviceToken(`${h({ alg: 'HS256', typ: 'JWT', kid: 'zz' })}.${p}.${s}`, ring, T0)).toBeNull();
    expect(verifyDeviceToken(`${h({ typ: 'JWT', alg: 'HS256', kid: 'a' })}.${p}.${s}`, ring, T0)).toBeNull();
    expect(verifyDeviceToken(`${h({ alg: 'none', typ: 'JWT', kid: 'a' })}.${p}.`, ring, T0)).toBeNull();
    expect(verifyDeviceToken(`${h({ alg: 'HS256', typ: 'JWT', kid: 'a', x: 1 })}.${p}.${s}`, ring, T0)).toBeNull();
    // kid'li token, kid'siz eski anahtarlıkla (DEVICE_TOKEN_SECRETS bilmeyen örnek) doğrulanmaz.
    expect(verifyDeviceToken(tok, NEW, T0)).toBeNull();
  });

  it('biçim ve uzunluk: her sır ≥ 32, kid [A-Za-z0-9_-] tekil; üretimde biri zorunlu; hata sırrı içermez', () => {
    expect(() => parseDeviceTokenSecrets('k1:kisa')).toThrow(/biçimi/);
    expect(() => parseDeviceTokenSecrets(`:${NEW}`)).toThrow();
    expect(() => parseDeviceTokenSecrets(`k 1:${NEW}`)).toThrow();
    expect(() => parseDeviceTokenSecrets(`k1:${NEW},k1:${OLD2}`)).toThrow();
    expect(() => parseDeviceTokenSecrets(' , ')).toThrow(/boş/);
    expect(parseDeviceTokenSecrets(`k1:${NEW}:ek`).get('k1')).toBe(`${NEW}:ek`);
    expect(() => deviceTokenKeyring({ NODE_ENV: 'production' })).toThrow(/zorunlu/);
    // T-103 (S-C-113): rastgele sır yalnız açıkça geliştirme / testte; unutulmuş ya da başka ortamda açılmaz.
    for (const NODE_ENV of [undefined, '', 'staging', 'prod']) {
      expect(() => deviceTokenKeyring({ NODE_ENV })).toThrow(/zorunlu/);
      expect(() => bridgeAddressKey({ NODE_ENV })).toThrow(/zorunlu/);
      expect(() => deviceTokenKeyring({ NODE_ENV, DEVICE_TOKEN_SECRET: 'kisa' })).toThrow(/kısa/);
    }
    expect(deviceTokenKeyring({ NODE_ENV: 'development' }).signer.secret.length).toBeGreaterThanOrEqual(32);
    expect(() => deviceTokenKeyring({ NODE_ENV: 'production', DEVICE_TOKEN_SECRET: 'kisa' })).toThrow(/kısa/);
    expect(() => deviceTokenKeyring({ NODE_ENV: 'test', DEVICE_TOKEN_SECRETS: 'k1:kisa-sir' })).toThrow();
    try {
      deviceTokenKeyring({ NODE_ENV: 'production', DEVICE_TOKEN_SECRETS: 'k1:gizli-ama-kisa' });
    } catch (e) {
      expect(String(e)).not.toContain('gizli-ama-kisa');
    }
    expect(deviceTokenKeyring({ NODE_ENV: 'test' }).signer.secret.length).toBeGreaterThanOrEqual(32);
  });

  it('BLE adres özeti yedeği döndürmeden etkilenmez: yalnız DEVICE_TOKEN_SECRETS varsa üretimde pepper gerekir', () => {
    expect(bridgeAddressKey({ NODE_ENV: 'production', DEVICE_TOKEN_SECRET: SECRET })).toBe(SECRET);
    expect(() => bridgeAddressKey({ NODE_ENV: 'production', DEVICE_TOKEN_SECRETS: `k1:${NEW}` })).toThrow(
      /BLE_ADDRESS_PEPPER/,
    );
    expect(
      bridgeAddressKey({ NODE_ENV: 'production', DEVICE_TOKEN_SECRETS: `k1:${NEW}`, BLE_ADDRESS_PEPPER: OLD2 }),
    ).toBe(OLD2);
  });

  it('EnrollmentService anahtarlıkla: yeni token kid’li, eski kid’siz token hâlâ geçerli (kesintisiz döndürme)', async () => {
    const legacySvc = svc;
    const inv = await legacySvc.createInvite(PERSON, T0);
    const r = (await legacySvc.enroll(enrollBody(inv.code), '10.0.0.1', T0)).body;
    const ring = deviceTokenKeyring({
      NODE_ENV: 'test',
      DEVICE_TOKEN_SECRETS: `k2027:${NEW}`,
      DEVICE_TOKEN_SECRET: SECRET,
    });
    const rotated = new EnrollmentService(
      h.db,
      h.redis as never,
      new ProtectionService(h.db, h.outbox),
      staticRules(loadRulePack()),
      ring,
    );
    expect(await rotated.authenticate(`Bearer ${r.token}`, later(1))).toMatchObject({ deviceId: DEV });
    const next = rotated.issueToken({ deviceId: DEV, protectedPersonId: PERSON, kind: 'IOS_PHONE' }, later(2));
    expect(hdr(next.token)).toMatchObject({ kid: 'k2027' });
    expect(await rotated.authenticate(`Bearer ${next.token}`, later(3))).toMatchObject({ deviceId: DEV });
    // Döndürme öncesi örnek (yalnız eski anahtar) kid'li yeni token'ı kabul etmez → Faz 1'de önce okuyucular güncellenir.
    expect(await status(legacySvc.authenticate(`Bearer ${next.token}`, later(3)))).toBe(401);
  });
});

describe('davet kodu', () => {
  it('6 hane, 15 dk; veritabanında düz metin yok', async () => {
    const inv = await svc.createInvite(PERSON, T0);
    expect(inv.code).toMatch(/^\d{6}$/);
    expect(inv.expiresAt).toBe(later(15).toISOString());
    const rows = await h.rows<{ code_hash: string }>('SELECT code_hash FROM profile.invite');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.code_hash).not.toContain(inv.code);
  });
  it('olmayan kişi 404', async () => {
    expect(await status(svc.createInvite('00000000-0000-0000-0000-0000000000ff', T0))).toBe(404);
    expect(await status(svc.createInvite('pp_demo', T0))).toBe(404);
  });
});

describe('POST /devices/enroll', () => {
  it('geçerli kod → cihaz kaydı + token (201); token doğrulanır', async () => {
    const { code } = await svc.createInvite(PERSON, T0);
    const r = await svc.enroll(enrollBody(code), '1.1.1.1', later(1));
    expect(r.created).toBe(true);
    expect(r.body).toMatchObject({ deviceId: DEV, protectedPersonId: PERSON });
    expect(new Date(r.body.refreshAfter) < new Date(r.body.expiresAt)).toBe(true);
    const [row] = await h.rows<Record<string, unknown>>(
      'SELECT kind, model, os_version, app_version, enrolled_at, protected_person_id::text AS pp FROM device.device',
    );
    expect(row).toMatchObject({ kind: 'IOS_PHONE', model: 'iPhone17,1', os_version: '26.1', pp: PERSON });
    expect(row!.enrolled_at).toBeTruthy();
    expect(await svc.authenticate(`Bearer ${r.body.token}`, later(2))).toEqual({
      deviceId: DEV,
      protectedPersonId: PERSON,
      kind: 'IOS_PHONE',
      enrolledAtMs: later(1).getTime(),
    });
  });

  it('boşluklu kod (kopyala-yapıştır) kırpılır ve kabul edilir; şema da kabul eder', async () => {
    const { code } = await svc.createInvite(PERSON, T0);
    const body = enrollBody(` ${code}\n`);
    expect(new OpenApiBody('enrollDevice').transform(body)).toBe(body);
    expect((await svc.enroll(body, '1.1.1.1', later(1))).created).toBe(true);
  });

  it('yanlış kod 400 (kabul)', async () => {
    await svc.createInvite(PERSON, T0);
    expect(await status(svc.enroll(enrollBody('000000'), 'ip', later(1)))).toBe(400);
    expect(await status(svc.enroll(enrollBody('12ab56'), 'ip', later(1)))).toBe(400);
  });

  it('15 dk sonra kod geçersiz (400)', async () => {
    const { code } = await svc.createInvite(PERSON, T0);
    expect(await status(svc.enroll(enrollBody(code), 'ip', later(16)))).toBe(400);
  });

  it('tek kullanım: başka cihaz aynı kodla 400', async () => {
    const { code } = await svc.createInvite(PERSON, T0);
    await svc.enroll(enrollBody(code), 'ip', later(1));
    expect(await status(svc.enroll(enrollBody(code, { deviceId: DEV2 }), 'ip', later(2)))).toBe(400);
  });

  it('aynı cihaz aynı kodla yeniden dener (yanıt kayboldu) → 200 ve yeni token; ikinci cihaz satırı yok', async () => {
    const { code } = await svc.createInvite(PERSON, T0);
    await svc.enroll(enrollBody(code), 'ip', later(1));
    const again = await svc.enroll(enrollBody(code), 'ip', later(2));
    expect(again.created).toBe(false);
    expect(again.body.deviceId).toBe(DEV);
    expect(await h.rows('SELECT 1 FROM device.device')).toHaveLength(1);
  });

  it('kaldırılmış cihaz yeni davetle yeniden eşleşir (201); iptal öncesi token 401 kalır', async () => {
    const a = await svc.createInvite(PERSON, T0);
    const old = (await svc.enroll(enrollBody(a.code), 'ip', later(1))).body.token;
    await svc.revoke(DEV, later(2));
    const b = await svc.createInvite(OTHER, later(3));
    const r = await svc.enroll(enrollBody(b.code), 'ip', later(4));
    expect(r.created).toBe(true);
    expect(r.body.protectedPersonId).toBe(OTHER);
    expect(await status(svc.authenticate(`Bearer ${old}`, later(5)))).toBe(401);
    expect(await svc.authenticate(`Bearer ${r.body.token}`, later(5))).toMatchObject({ protectedPersonId: OTHER });
    // aynı kişiye geri eşleşse de eski token dirilmez
    await svc.revoke(DEV, later(6));
    const c = await svc.createInvite(PERSON, later(7));
    const r2 = await svc.enroll(enrollBody(c.code), 'ip', later(8));
    const forged = signDeviceToken({ sub: DEV, pp: PERSON, kind: 'IOS_PHONE' }, SECRET, later(1)).token;
    expect(await status(svc.authenticate(`Bearer ${forged}`, later(9)))).toBe(401);
    expect(await status(svc.authenticate(`Bearer ${r2.body.token}`, later(9)))).toBe('ok');
  });

  it('etkin kayıtlı cihaz kimliği yeni davetle → 409', async () => {
    const a = await svc.createInvite(PERSON, T0);
    await svc.enroll(enrollBody(a.code), 'ip', later(1));
    const b = await svc.createInvite(OTHER, later(2));
    expect(await status(svc.enroll(enrollBody(b.code), 'ip', later(3)))).toBe(409);
  });

  it('geçersiz gövde 400: SIMULATOR türü, UUID olmayan deviceId', async () => {
    const { code } = await svc.createInvite(PERSON, T0);
    expect(await status(svc.enroll(enrollBody(code, { kind: 'SIMULATOR' }), 'ip', later(1)))).toBe(400);
    expect(await status(svc.enroll(enrollBody(code, { deviceId: 'dev-1' }), 'ip', later(1)))).toBe(400);
  });

  it(`aynı IP'den ${ENROLL_MAX_FAILURES} hatalı kod → 429 (doğru kod da bekler); başka IP etkilenmez`, async () => {
    const { code } = await svc.createInvite(PERSON, T0);
    for (let i = 0; i < ENROLL_MAX_FAILURES; i++) await status(svc.enroll(enrollBody('999999'), 'kotu', later(1)));
    expect(await status(svc.enroll(enrollBody(code), 'kotu', later(1)))).toBe(429);
    expect(await status(svc.enroll(enrollBody(code), 'iyi', later(1)))).toBe('ok');
  });
});

describe('T-103 (S-C-076 / 077 / 082) kod tahmini ve sınır yarışı', () => {
  it(`farklı IP'lerden toplam ${ENROLL_MAX_FAILURES_TOTAL} hatalı kod: kapanmaz, yavaşlar; amire bir kez uyarı`, async () => {
    const s = new EnrollmentService(
      h.db,
      h.redis as never,
      new ProtectionService(h.db, h.outbox),
      staticRules(loadRulePack()),
      SECRET,
      h.outbox,
    );
    const { code } = await s.createInvite(PERSON, T0);
    for (let i = 0; i < ENROLL_MAX_FAILURES_TOTAL; i++)
      expect(await status(s.enroll(enrollBody('999999'), `ip-${i}`, later(1)))).toBe(400);
    expect(await status(s.enroll(enrollBody(code), 'ip-3', later(1)))).toBe(429); // hatası olan IP bekler
    expect(await status(s.enroll(enrollBody('999999'), 'yeni-1', later(1)))).toBe(400); // sıradaki tek yer
    expect(await status(s.enroll(enrollBody(code), 'yeni-2', later(1)))).toBe(429); // yer dolu
    expect(await h.redis.ttl('enroll:slow')).toBeLessThanOrEqual(ENROLL_SLOW_EVERY_SEC);
    await h.redis.del('enroll:slow'); // yer açıldı: ailenin yeni telefonu bağlanır
    expect(await status(s.enroll(enrollBody(code), 'yeni-2', later(1)))).toBe('ok');
    expect(
      await h.rows(`SELECT envelope->'payload'->>'code' AS code, envelope->'payload'->>'eventType' AS type
                    FROM event.outbox WHERE topic = 'supervisor.alert'`),
    ).toEqual([{ code: 'O-ENROLL-LIMIT', type: 'SYSTEM' }]);
  });

  it('sayaç süresiyle birlikte yazılır; süresiz kalmış anahtar okunurken süre alır (kalıcı kilit yok)', async () => {
    await status(svc.enroll(enrollBody('999999'), 'ip', later(1)));
    for (const k of ['enroll:fail:ip', 'enroll:fail:total']) {
      expect(await h.redis.get(k)).toBe('1');
      expect(await h.redis.ttl(k)).toBeGreaterThan(0);
    }
    await h.redis.set('enroll:fail:total', String(ENROLL_MAX_FAILURES_TOTAL));
    await h.redis.set('enroll:fail:ip', String(ENROLL_MAX_FAILURES));
    expect(await status(svc.enroll(enrollBody('999999'), 'ip', later(1)))).toBe(429);
    for (const k of ['enroll:fail:ip', 'enroll:fail:total']) expect(await h.redis.ttl(k)).toBeGreaterThan(0);
  });

  it('Redis yokken: doğru kod geçer, IP başına ve toplam sınır süreç içinde işler', async () => {
    const down = () => Promise.reject(new Error('ECONNREFUSED'));
    class Redis0 {
      set = () => this;
      incr = () => this;
      exec = down;
    }
    const s = new EnrollmentService(
      h.db,
      { get: down, set: down, ttl: down, expire: down, multi: () => new Redis0() } as never,
      new ProtectionService(h.db, h.outbox),
      staticRules(loadRulePack()),
      SECRET,
      h.outbox,
    );
    const { code } = await s.createInvite(PERSON, T0);
    for (let i = 0; i < ENROLL_MAX_FAILURES; i++)
      expect(await status(s.enroll(enrollBody('999999'), 'kotu', later(1)))).toBe(400);
    expect(await status(s.enroll(enrollBody(code), 'kotu', later(1)))).toBe(429);
    expect(await status(s.enroll(enrollBody(code), 'iyi', later(1)))).toBe('ok');
    for (let i = ENROLL_MAX_FAILURES; i < ENROLL_MAX_FAILURES_TOTAL; i++)
      expect(await status(s.enroll(enrollBody('999999'), `ip-${i}`, later(1)))).toBe(400);
    expect(await status(s.enroll(enrollBody('999999'), 'yeni-1', later(1)))).toBe(400);
    expect(await status(s.enroll(enrollBody('999999'), 'yeni-2', later(1)))).toBe(429);
  });

  /**
   * PGlite tek bağlantıdır: iki transaction zaten sırayla koşar, yarış sonucu kilidi sınamaz. Bu yüzden kilidin kendisi
   * doğrulanır — kişi satırı FOR NO KEY UPDATE ile, etkin cihazlar okunmadan ve cihaz yazılmadan önce kilitlenir.
   */
  it('S-C-082: kişi satırı kilidi etkin cihaz sorgusundan önce alınır (kayıt, devralma, eşlikçi saat)', async () => {
    const log: string[] = [];
    const db = drizzle(h.pg, { schema, logger: { logQuery: (q) => void log.push(q) } }) as unknown as Db;
    const protection = new ProtectionService(db, h.outbox);
    const s = new EnrollmentService(db, h.redis as never, protection, staticRules(loadRulePack()), SECRET);
    const ordered = async (run: () => Promise<unknown>) => {
      log.length = 0;
      await run();
      const lock = log.findIndex((q) => /"protected_person"/.test(q) && /for no key update/i.test(q));
      // Etkin cihaz sayımı: kişinin tüm etkin cihazları (kimlikle tek satır okumaları değil).
      const count = log.findIndex(
        (q) => /from "device"\."device"/.test(q) && /"last_seen_at"/.test(q) && !/for /i.test(q),
      );
      const write = log.findIndex((q) => /^(insert into|update) "device"\."device"/.test(q));
      expect(lock).toBeGreaterThanOrEqual(0);
      expect(count).toBeGreaterThan(lock);
      expect(write).toBeGreaterThan(lock);
    };
    const a = await s.createInvite(PERSON, T0);
    const b = await s.createInvite(PERSON, T0);
    await ordered(() => s.enroll(enrollBody(a.code), 'ip', later(1)));
    await ordered(() => s.enroll(enrollBody(b.code, { deviceId: DEV2 }), 'ip', later(2)));
    const companion = new CompanionService(db, h.redis as never, h.outbox, s, undefined, protection);
    const phone: DevicePrincipal = { deviceId: DEV2, protectedPersonId: PERSON, kind: 'IOS_PHONE' };
    await ordered(() => companion.enrollCompanion(phone, { deviceId: WATCH, kind: 'WEAROS_WATCH' }, later(3)));
  });

  it('aynı anda iki telefon kaydından yalnız biri etkin kalır', async () => {
    const a = await svc.createInvite(PERSON, T0);
    const b = await svc.createInvite(PERSON, T0);
    await Promise.all([
      status(svc.enroll(enrollBody(a.code), 'ip', later(1))),
      status(svc.enroll(enrollBody(b.code, { deviceId: DEV2 }), 'ip2', later(1))),
    ]);
    expect(await h.rows('SELECT 1 FROM device.device WHERE revoked_at IS NULL')).toHaveLength(1);
  });

  it('MemoryWindow: pencere biter, bellek sınırı aşılmaz', () => {
    const m = new MemoryWindow(3);
    expect([m.hit('a', 60, 0).count, m.hit('a', 60, 1).count, m.count('a', 2)]).toEqual([1, 2, 2]);
    expect(m.count('a', 61_000)).toBe(0);
    for (const k of ['b', 'c', 'd', 'e']) m.hit(k, 60, 70_000);
    expect(m.count('b', 70_001) + m.count('c', 70_001) + m.count('d', 70_001) + m.count('e', 70_001)).toBe(3);
  });
});

describe('T-103 (S-C-089) süresi dolmuş token', () => {
  const day = 24 * 60;
  let token: string;
  beforeEach(async () => {
    const { code } = await svc.createInvite(PERSON, T0);
    token = (await svc.enroll(enrollBody(code), 'ip', later(1))).body.token;
  });

  it('ek süre verilmezse 401; verilirse 90 gün boyunca tokenExpired; sonra ve iptalde 401', async () => {
    const h1 = `Bearer ${token}`;
    const grace = DEVICE_TOKEN_ALARM_GRACE_SEC;
    expect(await svc.authenticate(h1, later(364 * day), grace)).toEqual({
      deviceId: DEV,
      protectedPersonId: PERSON,
      kind: 'IOS_PHONE',
      enrolledAtMs: later(1).getTime(),
    });
    expect(await status(svc.authenticate(h1, later(366 * day)))).toBe(401);
    expect(await svc.authenticate(h1, later(366 * day), grace)).toMatchObject({ deviceId: DEV, tokenExpired: true });
    expect(await status(svc.authenticate(h1, later(456 * day), grace))).toBe(401);
    await svc.revoke(DEV, later(5));
    expect(await status(svc.authenticate(h1, later(366 * day), grace))).toBe(401);
  });

  it('POST /signals: alarm yazılır, rutin reddedilir, başlık yenileme ister, denetime tür yazılır; yalnız rutin 401', async () => {
    const iat = new Date(Date.now() - 370 * 86_400_000);
    await h.pg.query(`UPDATE device.device SET enrolled_at = $1`, [iat]);
    const old = signDeviceToken({ sub: DEV, pp: PERSON, kind: 'IOS_PHONE' }, SECRET, iat).token;
    const guard = new SignalAuthGuard(svc);
    let headers: Record<string, string> = {};
    const call = async (kinds: string[], person = PERSON) => {
      const req = {
        headers: { authorization: `Bearer ${old}` },
        body: kinds.map((kind) => sig(kind, { deviceId: DEV, protectedPersonId: person })),
      } as DeviceRequest;
      headers = {};
      const res = { setHeader: (k: string, v: string) => void (headers[k] = v) };
      await guard.canActivate({
        switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }),
      } as unknown as ExecutionContext);
      const ctl = new SignalController(h.signals, new CompanionService(h.db, h.redis as never, h.outbox, svc));
      const body = await ctl.post(req.body as unknown[], req, res);
      return { body, headers };
    };
    const r = await call(['HEARTBEAT', 'SOS']);
    expect(r.body).toMatchObject({ accepted: 1, rejected: [{ index: 0, reason: 'TOKEN_EXPIRED' }] });
    expect(r.headers).toEqual({ 'X-Device-Token': 'refresh-required' });
    expect(await h.rows('SELECT kind FROM signal.signal')).toEqual([{ kind: 'SOS' }]);
    expect(
      await h.rows(
        `SELECT actor_kind, data FROM audit.log WHERE action = 'signal.expired_token' AND entity_id = $1 ORDER BY id DESC LIMIT 1`,
        [DEV],
      ),
    ).toEqual([{ actor_kind: 'USER', data: { kinds: ['SOS'] } }]);
    // Yalnız rutin parti: "yenile" (P-ERR-TOKEN-EXPIRED + başlık), kaldırılmış cihazdaki "yeniden eşleştir"den ayrı.
    expect(await errorCode(call(['HEARTBEAT', 'LOCATION']))).toBe('401:P-ERR-TOKEN-EXPIRED');
    expect(headers).toEqual({ 'X-Device-Token': 'refresh-required' });
    expect(await status(call(['SOS'], OTHER))).toBe(403);
    await svc.revoke(DEV);
    for (const kinds of [['HEARTBEAT'], ['SOS']]) expect(await errorCode(call(kinds))).toBe('401:P-ERR-TOKEN-INVALID');
    expect(headers).toEqual({});
  });

  it('yenileme ucu ek süre içindeki token’ı yeniler; diğer cihaz uçları 401', async () => {
    const iat = new Date(Date.now() - 370 * 86_400_000);
    await h.pg.query(`UPDATE device.device SET enrolled_at = $1`, [iat]);
    const old = signDeviceToken({ sub: DEV, pp: PERSON, kind: 'IOS_PHONE' }, SECRET, iat).token;
    const req = { headers: { authorization: `Bearer ${old}` } } as DeviceRequest;
    const headers: Record<string, string> = {};
    const res = { setHeader: (k: string, v: string) => void (headers[k] = v) };
    const ctx = {
      switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }),
    } as unknown as ExecutionContext;
    expect(await errorCode(new DeviceTokenGuard(svc).canActivate(ctx))).toBe('401:P-ERR-TOKEN-EXPIRED');
    expect(headers).toEqual({ 'X-Device-Token': 'refresh-required' });
    expect(await new DeviceTokenRefreshGuard(svc).canActivate(ctx)).toBe(true);
    const fresh = new EnrollmentController(svc).token(DEV, req);
    expect(await svc.authenticate(`Bearer ${fresh.token}`)).toEqual({
      deviceId: DEV,
      protectedPersonId: PERSON,
      kind: 'IOS_PHONE',
      enrolledAtMs: iat.getTime(), // yenilenen token aynı eşleşmeye bağlı
    });
  });
});

describe('token doğrulama ve iptal', () => {
  let token: string;
  beforeEach(async () => {
    const { code } = await svc.createInvite(PERSON, T0);
    token = (await svc.enroll(enrollBody(code), 'ip', later(1))).body.token;
  });

  it('cihazı kaldır → 401 (kabul); ikinci kaldırma da 204 gibi sessiz, olmayan cihaz 404', async () => {
    await svc.revoke(DEV, later(5));
    expect(await status(svc.authenticate(`Bearer ${token}`, later(6)))).toBe(401);
    expect(await status(svc.revoke(DEV, later(7)))).toBe('ok');
    expect(await status(svc.revoke(DEV2, later(7)))).toBe(404);
  });

  it('başlık biçimi yanlış, cihaz kaydı yok, kişi uyuşmuyor → 401', async () => {
    expect(await status(svc.authenticate(token, later(2)))).toBe(401); // "Bearer " yok
    const ghost = signDeviceToken({ sub: DEV2, pp: PERSON, kind: 'IOS_PHONE' }, SECRET, later(2)).token;
    expect(await status(svc.authenticate(`Bearer ${ghost}`, later(2)))).toBe(401);
    const wrongPerson = signDeviceToken({ sub: DEV, pp: OTHER, kind: 'IOS_PHONE' }, SECRET, later(2)).token;
    expect(await status(svc.authenticate(`Bearer ${wrongPerson}`, later(2)))).toBe(401);
  });

  it('yenileme yeni ve daha geç biten token verir', async () => {
    const p = await svc.authenticate(`Bearer ${token}`, later(2));
    const r = svc.refresh(p, later(60 * 24));
    expect(r.token).not.toBe(token);
    expect(verifyDeviceToken(r.token, SECRET, later(60 * 24))!.exp).toBeGreaterThan(
      verifyDeviceToken(token, SECRET, later(2))!.exp,
    );
  });

  it('push token kaydı: APNS iOS için; kaldırınca silinir', async () => {
    const p = await svc.authenticate(`Bearer ${token}`, later(2));
    await svc.setPushToken(p, { provider: 'APNS', token: 'abc123', sandbox: true }, later(3));
    expect(await h.rows('SELECT push_provider, push_token, push_sandbox FROM device.device')).toEqual([
      { push_provider: 'APNS', push_token: 'abc123', push_sandbox: true },
    ]);
    expect(await status(svc.setPushToken(p, { provider: 'X', token: 'a' }))).toBe(400);
    expect(await status(svc.setPushToken({ ...p, kind: 'ANDROID_PHONE' }, { provider: 'APNS', token: 'a' }))).toBe(400);
    await svc.revoke(DEV, later(4));
    expect(await h.rows('SELECT push_token FROM device.device')).toEqual([{ push_token: null }]);
  });

  it('başka cihazın yolu 403', () => {
    const p: DevicePrincipal = { deviceId: DEV, protectedPersonId: PERSON, kind: 'IOS_PHONE' };
    expect(() => EnrollmentService.assertSelf(p, DEV2)).toThrow(expect.objectContaining({ status: 403 }));
    expect(() => EnrollmentService.assertSelf(p, DEV.toUpperCase())).not.toThrow();
  });
});

describe('GET /devices/{id}/config', () => {
  const phone: DevicePrincipal = { deviceId: DEV, protectedPersonId: PERSON, kind: 'IOS_PHONE' };

  it('uyku penceresi, kural eşikleri, rol metinleri (telefon P-*, saat W-*)', async () => {
    const { body } = await svc.config(phone);
    expect(body.sleepWindow).toEqual({ timezone: 'Europe/Istanbul', start: '22:00', end: '08:00' });
    expect(body.devicePrompt).toEqual({ fallWindowSec: 60, inactivityWindowSec: 120 });
    expect(body.inactivityThresholdMin).toBe(30);
    expect(body.charging).toEqual({ chargeDonePct: 80, chargeDoneMin: 20 }); // T-090: kural paketinden
    expect(Object.keys(body.messages).every((k) => k.startsWith('P-'))).toBe(true);
    expect(body.messages['P-SOS-HOLD']).toMatchObject({ action: expect.any(String) });
    const watch = (await svc.config({ ...phone, kind: 'WEAROS_WATCH' })).body;
    expect(Object.keys(watch.messages).every((k) => k.startsWith('W-'))).toBe(true);
    expect(watch.messages['W-FALL-1']).toBeDefined();
    expect(watch.messages['W-CHARGING']).toBeDefined();
    expect(watch.charging).toEqual({ chargeDonePct: 80, chargeDoneMin: 20 });
    // T-090 (S4.9): son TEST sinyali (aylık deneme hatırlatması)
    expect(body.lastTestAt).toBeNull();
    await h.pg.query(
      `INSERT INTO signal.signal (time, device_id, protected_person_id, kind, payload, idempotency_key) VALUES
         ('2026-10-01T09:00:00Z', $1, $2, 'TEST', '{"trigger":"OPERATOR"}', 'k-test-1'),
         ('2026-11-01T09:00:00Z', $1, $2, 'TEST', '{}', 'k-test-2'),
         ('2026-11-05T09:00:00Z', $1, $2, 'SOS', '{}', 'k-sos-1')`,
      [DEV, PERSON],
    );
    expect((await svc.config(phone)).body.lastTestAt).toBe('2026-11-01T09:00:00.000Z');
  });

  it('ETag kararlı; If-None-Match eşleşirse 304 (kabul); eşik değişince ETag değişir', async () => {
    const a = await svc.config(phone);
    const b = await svc.config(phone);
    expect(a.etag).toBe(b.etag);
    expect(etagMatches(a.etag, a.etag)).toBe(true);
    expect(etagMatches(`W/${a.etag}, "x"`, a.etag)).toBe(true);
    expect(etagMatches('"baska"', a.etag)).toBe(false);
    expect(etagMatches(undefined, a.etag)).toBe(false);
    await h.pg.exec(
      `INSERT INTO event.threshold (protected_person_id, sleep_start, sleep_end) VALUES ('${PERSON}', '23:00', '07:00')`,
    );
    const c = await svc.config(phone);
    expect(c.body.sleepWindow).toMatchObject({ start: '23:00', end: '07:00' });
    expect(c.etag).not.toBe(a.etag);
    // T-070: kişiye özel (öğrenilmiş / aile) hareketsizlik eşiği cihaza gider, kuralın 15–90 aralığına kırpılır.
    await h.pg.exec(`UPDATE event.threshold SET inactivity_min = 45 WHERE protected_person_id = '${PERSON}'`);
    const d = await svc.config(phone);
    expect(d.body.inactivityThresholdMin).toBe(45);
    expect(d.etag).not.toBe(c.etag);
    await h.pg.exec(`UPDATE event.threshold SET inactivity_min = 200 WHERE protected_person_id = '${PERSON}'`);
    expect((await svc.config(phone)).body.inactivityThresholdMin).toBe(90);
  });
});

describe('guard: POST /signals ve cihaz uçları', () => {
  const prev = { ...process.env };
  afterEach(() => {
    process.env = { ...prev };
  });
  const ctx = (headers: Record<string, string>) => {
    const req: { headers: Record<string, string>; device?: DevicePrincipal } = { headers };
    return {
      req,
      ctx: { switchToHttp: () => ({ getRequest: () => req }) } as unknown as ExecutionContext,
    };
  };
  let token: string;
  beforeEach(async () => {
    const { code } = await svc.createInvite(PERSON, new Date());
    token = (await svc.enroll(enrollBody(code), 'ip')).body.token;
  });

  it("simülatör açıkken token'sız sinyal geçer; kapalıyken 401", async () => {
    const g = new SignalAuthGuard(svc);
    process.env.SIMULATOR_ENABLED = 'true';
    expect(await g.canActivate(ctx({}).ctx)).toBe(true);
    process.env.SIMULATOR_ENABLED = 'false';
    expect(await status(g.canActivate(ctx({}).ctx))).toBe(401);
  });

  it('geçersiz token simülatör açık olsa da 401; geçerli token principal doldurur', async () => {
    process.env.SIMULATOR_ENABLED = 'true';
    const g = new SignalAuthGuard(svc);
    expect(await status(g.canActivate(ctx({ authorization: 'Bearer dev-token' }).ctx))).toBe(401);
    const ok = ctx({ authorization: `Bearer ${token}` });
    expect(await g.canActivate(ok.ctx)).toBe(true);
    expect(ok.req.device).toMatchObject({ deviceId: DEV, protectedPersonId: PERSON });
  });

  it("simülatör açıkken de kayıtlı veya kaldırılmış cihaz adına token'sız sinyal 401; tohum cihazı geçer", async () => {
    process.env.SIMULATOR_ENABLED = 'true';
    const g = new SignalAuthGuard(svc);
    const withBody = (deviceId: string) => {
      const c = ctx({});
      (c.req as { body?: unknown }).body = [{ deviceId, protectedPersonId: PERSON }];
      return c.ctx;
    };
    expect(await status(g.canActivate(withBody(DEV)))).toBe(401); // kayıtlı (enrolled_at dolu)
    await svc.revoke(DEV);
    expect(await status(g.canActivate(withBody(DEV)))).toBe(401); // kaldırılmış
    await h.pg.exec(
      `INSERT INTO device.device (id, protected_person_id, kind) VALUES ('${DEV2}', '${PERSON}', 'WEAROS_WATCH')`,
    );
    expect(await g.canActivate(withBody(DEV2))).toBe(true); // tohum/simülatör cihazı (packages/simulator)
    expect(await g.canActivate(withBody('sim-1'))).toBe(true); // kayıtsız
  });

  it("SIMULATOR_KNOWN_PERSONS_ONLY: token'sız sinyal kayıtsız kişi için 422; kayıtlı kişi geçer; kapalıyken eskisi gibi", async () => {
    process.env.SIMULATOR_ENABLED = 'true';
    const g = new SignalAuthGuard(svc);
    const withBody = (...persons: unknown[]) => {
      const c = ctx({});
      (c.req as { body?: unknown }).body = persons.map((protectedPersonId) => ({
        deviceId: 'sim-1',
        protectedPersonId,
      }));
      return c.ctx;
    };
    const ghost = '0f0f0f0f-0000-4000-8000-000000000000';
    try {
      process.env.SIMULATOR_KNOWN_PERSONS_ONLY = 'true';
      expect(await g.canActivate(withBody(PERSON))).toBe(true);
      expect(await status(g.canActivate(withBody(ghost)))).toBe(422);
      expect(await status(g.canActivate(withBody('pp_demo')))).toBe(422);
      expect(await status(g.canActivate(withBody(PERSON, ghost)))).toBe(422); // toplu istekte biri bile kayıtsızsa
      process.env.SIMULATOR_KNOWN_PERSONS_ONLY = 'false';
      expect(await g.canActivate(withBody('pp_demo'))).toBe(true); // varsayılan: belgelenmiş simülatör komutu
    } finally {
      delete process.env.SIMULATOR_KNOWN_PERSONS_ONLY;
    }
  });

  it("DeviceTokenGuard token'sız 401", async () => {
    expect(await status(new DeviceTokenGuard(svc).canActivate(ctx({}).ctx))).toBe(401);
  });

  it('token sahibi başka cihaz/kişi adına sinyal gönderemez (o sinyal reddedilir); kendi adına geçer', async () => {
    const p: DevicePrincipal = { deviceId: DEV, protectedPersonId: PERSON, kind: 'IOS_PHONE' };
    const companion = new CompanionService(h.db, h.redis as never, h.outbox, svc);
    const denied = async (pr: DevicePrincipal | undefined, b: unknown[]) =>
      Object.fromEntries(await companion.authorizeBatch(pr, b));
    expect(await denied(p, [{ deviceId: DEV, protectedPersonId: PERSON }])).toEqual({});
    // DEV2 bu kişinin etkin saati değil (kayıtsız) → köprülenemez
    expect(await denied(p, [{ deviceId: DEV2, protectedPersonId: PERSON }])).toEqual({ 0: 'DEVICE_NOT_BRIDGED' });
    expect(
      await denied(p, [
        { deviceId: DEV, protectedPersonId: PERSON },
        { deviceId: DEV, protectedPersonId: OTHER },
      ]),
    ).toEqual({ 1: 'PERSON_MISMATCH' });
    expect(await denied(undefined, [{ deviceId: 'x' }])).toEqual({}); // simülatör yolu
  });

  it('SIMULATOR_ENABLED boş değer tanımsız sayılır (.env.example)', () => {
    expect(simulatorEnabled({ SIMULATOR_ENABLED: '', NODE_ENV: 'development' })).toBe(true);
    expect(simulatorEnabled({ SIMULATOR_ENABLED: '', NODE_ENV: 'production' })).toBe(false);
    expect(simulatorEnabled({ SIMULATOR_ENABLED: 'false', NODE_ENV: 'development' })).toBe(false);
  });
});
