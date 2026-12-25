import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';

import { bus } from '../../src/common/bus';
import { FAMILY_WS_PATH, FamilyGateway, type FamilyMessage } from '../../src/modules/family/family.gateway';
import { DbJwksStore } from '../../src/modules/identity/jwks-store';
import { oidcConfigFromEnv, OidcVerifier } from '../../src/modules/identity/oidc-verifier';
import { startFakeOidc, type TokenOpts } from '../support/fake-oidc';
import {
  cihaz,
  denetim,
  DK,
  type Dunya,
  GUN,
  kisi,
  olaylar,
  ozet,
  SAAT,
  SAHIP,
  sinyal,
  SN,
  sonuc,
  UYE,
  type Uygulama,
  uygulama,
} from './g7-kurulum';

/** g7: olay kartı yetkisi, aile üyeliği, kimlik token'ı, veri dışa aktarma, tıbbi rıza (S-C-070 … S-C-094, 114). */
let u: Uygulama;
let d: Dunya;
let p: string;
beforeAll(async () => {
  u = await uygulama();
});
beforeEach(async () => {
  d = await u.yenile();
  p = await kisi(d);
});
afterAll(async () => {
  await u.kapat();
});

const TIBBI = { conditions: ['Hipertansiyon'], medications: ['Metformin'], allergies: [], bloodType: 'A+' };
/** Kuyrukta bekleyen SOS olayı. */
const sos = async (kisiId = p) => {
  const c = await cihaz(d, kisiId);
  await d.signals.accept([sinyal('SOS', c.id, kisiId)]);
  await u.h.worker().drain();
  return (await olaylar(u.h, kisiId)).at(-1)!.id;
};
const uyeId = async (subject: string) =>
  (
    await u.h.rows<{ id: string }>(
      'SELECT id FROM profile.family_member WHERE protected_person_id = $1 AND subject = $2',
      [p, subject],
    )
  )[0]!.id;

describe('olaydaki kişi kartı', () => {
  it.each([
    ['başka OPERATOR', true, () => u.ekip('op-b')],
    ['SUPERVISOR', true, () => u.ekip('amir-1', 'SUPERVISOR')],
    ['üstlenilmemiş olay', false, () => u.ekip('op-a')],
  ])('S-C-070: %s → 409, kart dönmez, health.medical_viewed yazılmaz', async (_ad, ustlenildi, token) => {
    await d.profile.setMedical(SAHIP, p, TIBBI);
    const id = await sos();
    if (ustlenildi) await d.chain.claim(id, 'op-a');
    const r = await u.istek('GET', `/events/${id}/person`, { token: token() });
    expect(r.status).toBe(409);
    expect(JSON.stringify(r.body)).not.toMatch(/Hipertansiyon|Fatma/);
    expect(await denetim(u.h, id, 'health.medical_viewed')).toBe(0);
  });

  it('S-C-070: olayı yürüten operatör kartı açar ve denetime yazılır', async () => {
    await d.profile.setMedical(SAHIP, p, TIBBI);
    const id = await sos();
    await d.chain.claim(id, 'op-a');
    const r = await u.istek('GET', `/events/${id}/person`, { token: u.ekip('op-a') });
    expect(r.body.medical).toMatchObject({ conditions: ['Hipertansiyon'] });
    expect(await denetim(u.h, id, 'health.medical_viewed')).toBe(1);
  });

  it('S-C-094: rıza geri alınır: MEMBER 403, OWNER 204; sonraki olayın kartında medical null', async () => {
    await d.profile.setMedical(SAHIP, p, TIBBI);
    const sil = (sub: string) => u.istek('DELETE', `/protected-persons/${p}/medical`, { token: u.aile(sub) });
    expect(ozet(await sil('fam-uye'))).toBe('403:F-MEMBER-OWNER-ONLY');
    expect(await u.h.rows('SELECT 1 FROM health.medical_summary')).toHaveLength(1);
    expect(ozet(await sil('fam-baska'))).toBe('404:F-ERR-PERSON-NOT-FOUND');
    expect((await sil('fam-sahip')).status).toBe(204);
    expect(await u.h.rows('SELECT 1 FROM health.medical_summary')).toHaveLength(0);
    expect(await denetim(u.h, p, 'health.medical_deleted')).toBe(1);
    const id = await sos();
    await d.chain.claim(id, 'op-a');
    const r = await u.istek('GET', `/events/${id}/person`, { token: u.ekip('op-a') });
    expect(r.status).toBe(200);
    expect(r.body.medical).toBeNull();
  });
});

describe('aile üyeliği', () => {
  let server: Server;
  let gw: FamilyGateway;
  const sockets: WebSocket[] = [];
  beforeEach(async () => {
    server = createServer();
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    gw = new FamilyGateway(d.family, new OidcVerifier(oidcConfigFromEnv(u.idp.env)), undefined);
    gw.attach(server, bus);
  });
  afterEach(async () => {
    for (const s of sockets.splice(0)) s.terminate();
    await gw.close();
    await new Promise<void>((r) => server.close(() => r()));
  });
  const bagla = async (token: string) => {
    const ws = new WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}${FAMILY_WS_PATH}`);
    sockets.push(ws);
    const gelen: FamilyMessage[] = [];
    ws.on('message', (m) => gelen.push(JSON.parse(m.toString()) as FamilyMessage));
    ws.on('open', () => ws.send(JSON.stringify({ type: 'auth', token })));
    await bekle(() => gelen.some((m) => m.type === 'ready'));
    return gelen;
  };
  const bekle = async (kosul: () => boolean) => {
    const son = Date.now() + 5 * SN;
    while (!kosul()) {
      if (Date.now() > son) throw new Error('zaman aşımı');
      await new Promise((r) => setTimeout(r, 20));
    }
  };

  it.each([
    ['OWNER çıkarır', 'fam-sahip'],
    ['üye kendisi ayrılır', 'fam-uye'],
  ])('S-C-072: %s → 204; üye kişiyi 404 görür, açık bağlantısına yeni olay gitmez', async (_ad, cikaran) => {
    const uye = u.aile('fam-uye');
    const uyeye = await bagla(uye);
    const sahibe = await bagla(u.aile('fam-sahip'));
    expect((await u.istek('GET', `/protected-persons/${p}`, { token: uye })).status).toBe(200);
    const r = await u.istek('DELETE', `/protected-persons/${p}/members/${await uyeId('fam-uye')}`, {
      token: u.aile(cikaran),
    });
    expect(r.status).toBe(204);
    expect(ozet(await u.istek('GET', `/protected-persons/${p}`, { token: uye }))).toBe('404:F-ERR-PERSON-NOT-FOUND');
    await sos();
    await bekle(() => sahibe.some((m) => m.type === 'event')); // yayın gerçekten yapıldı
    await new Promise((r2) => setTimeout(r2, 200));
    expect(uyeye.filter((m) => m.type === 'event')).toEqual([]);
  });

  it.each([
    ['sahip kendini', () => u.aile('fam-sahip')],
    ['ADMIN sahibi', () => u.ekip('yon-1', 'ADMIN')],
  ])('S-C-073: %s silemez → 409 F-MEMBER-LAST-OWNER', async (_ad, token) => {
    const yol = `/protected-persons/${p}/members/${await uyeId('fam-sahip')}`;
    expect(ozet(await u.istek('DELETE', yol, { token: token() }))).toBe('409:F-MEMBER-LAST-OWNER');
    expect((await u.istek('GET', `/protected-persons/${p}`, { token: u.aile('fam-sahip') })).status).toBe(200);
  });

  const kabul = (sub: string, code: string) =>
    u.istek('POST', '/family/members/accept', { token: u.aile(sub), govde: { code } });

  it('S-C-079: 10 yanlış kod 400, 11. deneme doğru kodla bile 429; başka hesap aynı kodla girer', async () => {
    const { code } = await d.profile.createMemberInvite(SAHIP, p, {});
    for (let i = 0; i < 10; i++) expect(ozet(await kabul('yabanci', 'AAAAA-AAAAA'))).toBe('400:F-MEMBER-CODE-INVALID');
    const r = await kabul('yabanci', code);
    expect(ozet(r)).toBe('429:A-ERR-RATE-LIMIT');
    expect(Number(r.headers.get('retry-after'))).toBeGreaterThan(0);
    expect((await kabul('gelin', code)).status).toBeLessThan(300);
    expect(ozet(await kabul('damat', code))).toBe('400:F-MEMBER-CODE-USED');
  });

  it.each([
    ['71 sa 59 dk', 72 * SAAT - DK, 'ok'],
    ['72 sa', 72 * SAAT, '400:F-MEMBER-CODE-EXPIRED'],
    ['72 sa 1 dk', 72 * SAAT + DK, '400:F-MEMBER-CODE-EXPIRED'],
  ])('S-C-079: davet %s sonra (%i ms) → %s', async (_ad, ms, beklenen) => {
    const t0 = new Date();
    const { code } = await d.profile.createMemberInvite(SAHIP, p, {}, t0);
    expect(
      await sonuc(d.profile.acceptMemberInvite({ kind: 'FAMILY', id: 'gelin' }, { code }, new Date(t0.getTime() + ms))),
    ).toBe(beklenen);
  });

  it.each([
    ['küçük harf', (k: string) => k.toLowerCase()],
    ['tiresiz', (k: string) => k.replace('-', '')],
    ['boşluklu ve çok tireli', (k: string) => ` ${k.slice(0, 2)}-${k.slice(2).replace('-', ' ')} `],
    ['0 yerine O, 1 yerine I', (k: string) => k.replace(/0/g, 'O').replace(/1/g, 'I')],
    ['0 yerine o, 1 yerine l', (k: string) => k.replace(/0/g, 'o').replace(/1/g, 'l')],
  ])('S-C-079: kod %s yazılırsa da kabul edilir', async (_ad, yaz) => {
    // O / I / L dönüşümü sınansın diye içinde 0 ve 1 olan kod gelene dek davet üretilir.
    let code = '';
    for (let i = 0; i < 400 && !(code.includes('0') && code.includes('1')); i++) {
      await u.h.pg.exec('DELETE FROM profile.member_invite');
      code = (await d.profile.createMemberInvite(SAHIP, p, {})).code;
    }
    expect(code).toMatch(/0/);
    expect(code).toMatch(/1/);
    expect((await kabul('gelin', yaz(code))).body).toMatchObject({ protectedPersonId: p, role: 'MEMBER' });
  });

  it('S-C-080: 5. açık davet üretilir, 6. 409; kullanılan davet yer açar', async () => {
    const uret = () =>
      u.istek('POST', `/protected-persons/${p}/members/invite`, { token: u.aile('fam-sahip'), govde: {} });
    const davet = [];
    for (let i = 0; i < 5; i++) davet.push(await uret());
    expect(davet.every((r) => r.status === 201)).toBe(true);
    expect(ozet(await uret())).toBe('409:F-MEMBER-INVITE-LIMIT');
    expect((await kabul('gelin', davet[0]!.body.code)).status).toBeLessThan(300);
    expect((await uret()).status).toBe(201);
  });

  it('S-C-080: 10. üye girer, 11. 409 ve kod harcanmaz; dolu kişide yeni davet üretilmez', async () => {
    for (let i = 0; i < 7; i++)
      await u.h.pg.query(
        `INSERT INTO profile.family_member (id, protected_person_id, subject, role) VALUES (gen_random_uuid(), $1, $2, 'MEMBER')`,
        [p, `dolgu-${i}`],
      );
    const a = await d.profile.createMemberInvite(SAHIP, p, {});
    const b = await d.profile.createMemberInvite(SAHIP, p, {});
    expect((await kabul('onuncu', a.code)).status).toBeLessThan(300);
    expect(ozet(await kabul('onbirinci', b.code))).toBe('409:F-MEMBER-LIMIT');
    expect(await sonuc(d.profile.createMemberInvite(SAHIP, p, {}))).toBe('409:F-MEMBER-LIMIT');
    await d.profile.removeMember(SAHIP, p, await uyeId('dolgu-0'));
    expect((await kabul('onbirinci', b.code)).status).toBeLessThan(300);
  });
});

describe('kimlik token’ı', () => {
  const now = () => Math.floor(Date.now() / 1000);
  it.each<[string, number, () => TokenOpts]>([
    ['exp −31 sn', 401, () => ({ expInSec: -31 })],
    ['exp −30 sn', 401, () => ({ expInSec: -30 })],
    ['exp −27 sn', 200, () => ({ expInSec: -27 })],
    ['nbf +33 sn', 401, () => ({ extra: { nbf: now() + 33 } })],
    ['nbf +29 sn', 200, () => ({ extra: { nbf: now() + 29 } })],
    ['aud yanlış', 401, () => ({ aud: 'account' })],
    ['aud listesinde bizimki de var', 200, () => ({ aud: ['account', 'yanimda-api'] })],
    ['alg none', 401, () => ({ alg: 'none' })],
    ['alg HS256', 401, () => ({ alg: 'HS256' })],
  ])('S-C-074: %s → %i', async (_ad, status, o) => {
    const token = u.idp.token({ sub: 'fam-sahip', realm: 'consumers', roles: ['FAMILY'], ...o() });
    expect((await u.istek('GET', `/protected-persons/${p}`, { token })).status).toBe(status);
  });

  // HTTP testinde saniye kayabilir: tam sınır saat verilerek doğrulayıcıda sınanır.
  it.each([
    ['exp', -31, false],
    ['exp', -30, false],
    ['exp', -29, true],
    ['nbf', 31, false],
    ['nbf', 30, true],
  ])('S-C-074: tam sınır %s = şimdi %i sn → kabul %s', async (alan, sn, gecer) => {
    const t = now();
    const token = u.idp.token({ extra: alan === 'exp' ? { exp: t + sn } : { nbf: t + sn } });
    const v = new OidcVerifier(oidcConfigFromEnv(u.idp.env));
    const r = await v.verify(token, new Date(t * 1000)).then(
      () => true,
      () => false,
    );
    expect(r).toBe(gecer);
  });

  // Karar T-104: anahtarlar veritabanında da tutulur; soğuk başlangıç en çok 24 saatlik kopyayla açılır.
  it.each([
    ['10 dk içi', true, 9 * DK, false],
    ['10 dk üstü', true, 11 * DK, false],
    ['API yeniden başladı', true, 11 * DK, true],
    ['API yeniden başladı, kopya 23 sa 59 dk', true, 24 * SAAT - DK, true],
    ['API yeniden başladı, kopya 25 saatlik', false, 25 * SAAT, true],
  ])('S-C-114: Keycloak kapalı, %s → operatör token’ı kabul: %s', async (_ad, gecer, sonra, yeniSurec) => {
    const idp = await startFakeOidc();
    const store = new DbJwksStore(u.h.db);
    const kur = () => new OidcVerifier(oidcConfigFromEnv(idp.env), undefined, { store });
    const token = idp.token({ sub: 'op-1', expInSec: 2 * (GUN / SN) });
    const v = kur();
    const t0 = Date.now();
    await v.verify(token, new Date(t0));
    await idp.close();
    const r = await (yeniSurec ? kur() : v).verify(token, new Date(t0 + sonra)).then(
      (x) => x.sub,
      () => null,
    );
    expect(r).toBe(gecer ? 'op-1' : null);
  });
});

describe('veri dışa aktarma', () => {
  const YOL = '/family/data-export';
  it.each([
    ['OWNER', SAHIP.id!],
    ['MEMBER', UYE.id!],
  ])('S-C-091: %s kendi erişimi kadar indirir; tıbbi içerik ve tam numara yok, denetim yazılır', async (rol, sub) => {
    await d.profile.setMedical(SAHIP, p, TIBBI);
    await d.profile.setContacts(SAHIP, p, [{ role: 'CONTACT', displayName: 'Mehmet', phone: '+905559876543' }]);
    const digeri = await kisi(d, { kind: 'FAMILY', id: 'fam-baska' }, null);
    const r = await u.istek('GET', YOL, { token: u.aile(sub) });
    expect(r.status).toBe(200);
    expect(r.headers.get('content-disposition')).toMatch(/^attachment; filename="yanimda-data-export\.json"$/);
    expect(r.body.format).toBe('yanimda.data-export.v1');
    expect(
      r.body.persons.map((x: { profile: { id: string; myRole: string } }) => [x.profile.id, x.profile.myRole]),
    ).toEqual([[p, rol]]);
    expect(r.body.withheld).toEqual(expect.arrayContaining(['MEDICAL_CONTENT', 'CONTACT_PHONE_FULL']));
    const metin = JSON.stringify(r.body);
    for (const gizli of ['Hipertansiyon', 'Metformin', '5559876543', digeri]) expect(metin).not.toContain(gizli);
    const kayit = await u.h.rows<{ data: unknown }>(
      `SELECT data FROM audit.log WHERE action = 'privacy.data_exported' AND data->'persons'->>0 = $1`,
      [p],
    );
    expect(kayit).toHaveLength(1);
    expect(JSON.stringify(kayit)).not.toMatch(/Fatma|Mehmet/);
  });

  it('S-C-092: operatör, amir ve ADMIN 403; token yok 401', async () => {
    expect((await u.istek('GET', YOL, { token: u.ekip('op-1') })).status).toBe(403);
    expect((await u.istek('GET', YOL, { token: u.ekip('amir-1', 'SUPERVISOR') })).status).toBe(403);
    expect(ozet(await u.istek('GET', YOL, { token: u.ekip('yon-1', 'ADMIN') }))).toBe('403:F-ERR-FAMILY-ONLY');
    expect((await u.istek('GET', YOL)).status).toBe(401);
    const onceki = process.env.ADMIN_TOKEN;
    const anahtar = randomUUID();
    process.env.ADMIN_TOKEN = anahtar;
    try {
      expect(ozet(await u.istek('GET', YOL, { basliklar: { 'x-admin-token': anahtar } }))).toBe(
        '403:F-ERR-FAMILY-ONLY',
      );
    } finally {
      if (onceki === undefined) delete process.env.ADMIN_TOKEN;
      else process.env.ADMIN_TOKEN = onceki;
    }
  });

  it('S-C-092: aynı hesap saatte 6. indirmede 429; başka hesap etkilenmez', async () => {
    for (let i = 0; i < 5; i++) expect((await u.istek('GET', YOL, { token: u.aile('fam-sahip') })).status).toBe(200);
    const r = await u.istek('GET', YOL, { token: u.aile('fam-sahip') });
    expect(ozet(r)).toBe('429:A-ERR-RATE-LIMIT');
    expect(Number(r.headers.get('retry-after'))).toBeGreaterThan(0);
    expect((await u.istek('GET', YOL, { token: u.aile('fam-uye') })).status).toBe(200);
  });
});
