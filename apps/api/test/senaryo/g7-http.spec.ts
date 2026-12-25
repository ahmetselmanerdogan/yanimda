import { randomUUID } from 'node:crypto';
import { connect } from 'node:net';

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { signFake } from '../../src/modules/billing/providers/fake';
import { cpaasSignature } from '../../src/modules/telephony/cpaas';
import { FAKE_CPAAS_TOKEN } from '../../src/modules/telephony/fake-cpaas';
import {
  cihaz,
  type Dunya,
  kisi,
  olaylar,
  ozet,
  SAHIP,
  sinyal,
  type Uygulama,
  uygulama,
  type Yanit,
} from './g7-kurulum';

/** g7: HTTP sınırları — içerik türü, gövde boyu, enjeksiyon, parti ve hız sınırı (S-C-099 … S-C-107). */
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

const FORM = { 'content-type': 'application/x-www-form-urlencoded' };
const JSON_TUR = { 'content-type': 'application/json' };
const satir = async (tablo: string) => (await u.h.rows(`SELECT 1 FROM ${tablo}`)).length;

describe('imzasız sağlayıcı bildirimleri', () => {
  const uclar = [
    ...['status', 'dial', 'agent', 'recording', 'announce', 'party'].map((k) => `/webhooks/cpaas/${k}?call=`),
    ...['sms', 'voice', 'voice-repeat'].map((k) => `/webhooks/notify/${k}?n=`),
  ];
  it.each(uclar)('S-C-099: %s imzasız form → 403, başka adresin imzası → 403, JSON → 415', async (yol) => {
    const adres = `${yol}${randomUUID()}`;
    const ham = 'CallStatus=completed&MessageStatus=delivered&Digits=1';
    const alanlar = Object.fromEntries(new URLSearchParams(ham));
    expect(ozet(await u.istek('POST', adres, { ham, basliklar: FORM }))).toBe('403:A-ERR-SIGNATURE');
    const yabanci = cpaasSignature(FAKE_CPAAS_TOKEN, 'http://baska/v1/webhooks', alanlar);
    expect(ozet(await u.istek('POST', adres, { ham, basliklar: { ...FORM, 'x-twilio-signature': yabanci } }))).toBe(
      '403:A-ERR-SIGNATURE',
    );
    expect(ozet(await u.istek('POST', adres, { govde: alanlar }))).toBe('415:A-ERR-CONTENT-TYPE');
  });
});

describe('içerik türü', () => {
  const turler: [string, string | undefined, string][] = [
    ['text/plain', 'text/plain', '{"a":1}'],
    ['urlencoded', 'application/x-www-form-urlencoded', 'a=1'],
    [
      'multipart',
      'multipart/form-data; boundary=x',
      '--x\r\nContent-Disposition: form-data; name="a"\r\n\r\n1\r\n--x--',
    ],
    ['XML', 'application/xml', '<a>1</a>'],
    ['türsüz', undefined, '{"a":1}'],
  ];
  it.each(turler)(
    'S-C-100: %s → kayıt, ödeme bildirimi ve sinyal uçlarında 415; hiçbir şey yazılmaz',
    async (_ad, tur, g) => {
      const kisiler = await satir('profile.protected_person');
      for (const yol of ['/signup', '/webhooks/payments', '/signals']) {
        // Blob: fetch gövdeye kendiliğinden tür eklemez.
        const r = await u.istek('POST', yol, {
          ham: new Blob([g]),
          basliklar: { ...(tur ? { 'content-type': tur } : {}), 'x-fake-signature': signFake(g) },
        });
        expect(ozet(r), yol).toBe('415:A-ERR-CONTENT-TYPE');
        expect(r.headers.get('content-type')).toMatch(/^application\/problem\+json/);
      }
      expect(await satir('profile.payment_webhook')).toBe(0);
      expect(await satir('signal.signal')).toBe(0);
      expect(await satir('profile.protected_person')).toBe(kisiler);
    },
  );
});

describe('gövde boyu', () => {
  /** Geçerli JSON'u boşlukla istenen boya tamamlar. */
  const doldur = (x: unknown, bayt: number) => {
    const s = JSON.stringify(x);
    return s + ' '.repeat(bayt - Buffer.byteLength(s));
  };
  const boylar: [string, number, number, number][] = [
    ['99 kB', 99 * 1024, 202, 200],
    ['tam 100 kB', 100 * 1024, 202, 200],
    ['101 kB', 101 * 1024, 413, 413],
    ['5 MB', 5 * 1024 * 1024, 413, 413],
  ];
  it.each(boylar)('S-C-101: %s → sinyal ve ödeme uçları; süreç ayakta', async (_ad, bayt, sinyalKodu, odemeKodu) => {
    const c = await cihaz(d, p);
    const s = await u.istek('POST', '/signals', {
      token: c.token,
      ham: doldur([sinyal('SOS', c.id, p)], bayt),
      basliklar: JSON_TUR,
    });
    expect(s.status).toBe(sinyalKodu);
    if (sinyalKodu === 413) {
      expect(s.headers.get('content-type')).toMatch(/^application\/problem\+json/);
      expect(JSON.stringify(s.body)).not.toMatch(/too large/i); // çatının İngilizce metni sızmaz
    }
    expect(await satir('signal.signal')).toBe(sinyalKodu === 202 ? 1 : 0);
    const ham = doldur({ id: randomUUID(), type: 'bilinmeyen', created: Date.now() }, bayt);
    const o = await u.istek('POST', '/webhooks/payments', {
      ham,
      basliklar: { ...JSON_TUR, 'x-fake-signature': signFake(ham) },
    });
    expect(o.status).toBe(odemeKodu);
    // Ardından küçük SOS yine kabul edilir.
    const sonra = await u.istek('POST', '/signals', { token: c.token, govde: [sinyal('SOS', c.id, p)] });
    expect(sonra.status).toBe(202);
  });
});

describe('enjeksiyon', () => {
  const sahip = () => u.aile('fam-sahip');
  it.each([
    ['SQL', '%27%20OR%201=1--'],
    ['SQL (noktalı virgül)', '1;DROP%20TABLE%20profile.protected_person'],
    ['yol geçişi', '..%2F..%2Fetc%2Fpasswd'],
    ['boş bayt', '%00'],
    ['UUID + ek', `${'0'.repeat(8)}-0000-0000-0000-${'0'.repeat(12)}%27`],
  ])('S-C-102: %s → kişi 404, cihaz 404, kayıt oturumu 403', async (_ad, girdi) => {
    expect(ozet(await u.istek('GET', `/protected-persons/${girdi}`, { token: sahip() }))).toBe(
      '404:F-ERR-PERSON-NOT-FOUND',
    );
    expect(ozet(await u.istek('DELETE', `/devices/${girdi}`, { token: sahip() }))).toBe('404:F-ERR-DEVICE-NOT-FOUND');
    expect(ozet(await u.istek('GET', `/signup/${girdi}/subscription`))).toBe('403:F-ERR-SIGNUP-SESSION');
    expect((await u.istek('GET', `/protected-persons/${p}`, { token: sahip() })).status).toBe(200);
  });
  it('S-C-102: büyük harfli UUID aynı kişi ve cihazı bulur; başka aile yine 404', async () => {
    const yol = `/protected-persons/${p.toUpperCase()}`;
    expect((await u.istek('GET', yol, { token: sahip() })).body.id).toBe(p);
    expect((await u.istek('GET', yol, { token: u.aile('fam-baska') })).status).toBe(404);
    const c = await cihaz(d, p);
    expect((await u.istek('DELETE', `/devices/${c.id.toUpperCase()}`, { token: sahip() })).status).toBe(204);
    expect(ozet(await u.istek('GET', `/devices/${c.id}/config`, { token: c.token }))).toBe('401:P-ERR-TOKEN-INVALID');
  });
  it('S-C-102: boş kimlik tek kişiyi değil kendi listesini döner; boş cihaz silme 404', async () => {
    await kisi(d, { kind: 'FAMILY', id: 'fam-baska' }, null);
    const r = await u.istek('GET', '/protected-persons/', { token: sahip() });
    expect(r.body.items.map((x: { id: string }) => x.id)).toEqual([p]);
    expect((await u.istek('DELETE', '/devices/', { token: sahip() })).status).toBe(404);
    expect(ozet(await u.istek('GET', '/signup/%20/subscription'))).toBe('403:F-ERR-SIGNUP-SESSION');
  });

  /** Ham soket: fetch satır sonu içeren başlığı göndermez. Yanıtın başlık bölümü döner. */
  const hamIstek = (baslik: Buffer | string) =>
    new Promise<string>((coz, red) => {
      const s = connect(Number(new URL(u.base).port), '127.0.0.1');
      let cevap = '';
      s.on('data', (x) => (cevap += x.toString('latin1')));
      s.on('end', () => coz(cevap.split('\r\n\r\n')[0]!));
      s.on('error', red);
      s.write(
        Buffer.concat([
          Buffer.from('GET /v1/plans HTTP/1.1\r\nHost: x\r\nConnection: close\r\nX-Request-Id: '),
          Buffer.from(baslik),
          Buffer.from('\r\n\r\n'),
        ]),
      );
    });
  const UUID = /^x-request-id: [0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/im;
  it.each([
    ['satır sonu + Set-Cookie', 'a\r\nSet-Cookie: x=1'],
    ['geçerli değer + satır sonu', 'abcdefgh\tSet-Cookie: x=1'],
    ['200 karakter', 'a'.repeat(200)],
    ['65 karakter', 'a'.repeat(65)],
    ['7 karakter', 'a'.repeat(7)],
    ['yüzde kodlu satır sonu', 'abcdefgh%0d%0aSet-Cookie:x=1'],
    ['betik', '<script>alert(1)</script>'],
    ['boş', ''],
  ])('S-C-104: X-Request-Id %s → yeni UUID, gelen değer yanıtta yok', async (_ad, deger) => {
    const b = await hamIstek(deger);
    expect(b).toMatch(/^HTTP\/1\.1 200/);
    expect(b).toMatch(UUID);
    expect(b).not.toMatch(/set-cookie|script|a{7}/i);
  });
  it.each([8, 64])('S-C-104: %i karakterlik geçerli değer korunur', async (n) => {
    expect(await hamIstek('k'.repeat(n))).toMatch(new RegExp(`^x-request-id: k{${n}}$`, 'im'));
  });
});

describe('sinyal partisi', () => {
  it.each([
    ['başta', 0],
    ['ortada', 1],
    ['sonda', 2],
  ])('S-C-103: SOS %s, yanında bozuk ve başka kişi adına sinyal → SOS yazılır, P1 olay açılır', async (_ad, yer) => {
    const c = await cihaz(d, p);
    const digeri = await kisi(d, { kind: 'FAMILY', id: 'fam-baska' }, null);
    const parti: unknown[] = [{ kind: 'SOS' }, sinyal('SOS', c.id, digeri)];
    parti.splice(yer, 0, sinyal('SOS', c.id, p));
    const r = await u.istek('POST', '/signals', { token: c.token, govde: parti });
    expect(r.status).toBe(202);
    expect(r.body).toMatchObject({ accepted: 1, duplicates: 0 });
    expect(r.body.rejected.map((x: { index: number }) => x.index)).toEqual([0, 1, 2].filter((i) => i !== yer));
    expect(r.body.rejected.map((x: { reason: string }) => x.reason)).toContain('PERSON_MISMATCH');
    await u.h.worker().drain();
    expect((await olaylar(u.h, p)).map((e) => [e.type, e.priority])).toEqual([['SOS', 1]]);
    expect(await olaylar(u.h, digeri)).toEqual([]);
  });
});

describe('hız sınırı', () => {
  it('S-C-105: 600 rutin istekten sonra altı alarm türü de 202; rutin istek 429 + Retry-After', async () => {
    const c = await cihaz(d, p);
    const gonder = (...k: string[]) =>
      u.istek('POST', '/signals', {
        token: c.token,
        govde: k.map((x) => sinyal(x, c.id, p, x === 'BATTERY' ? { value: 80 } : {})),
      });
    for (let i = 0; i < 12; i++) {
      const r = await Promise.all(Array.from({ length: 50 }, () => gonder('BATTERY')));
      expect(new Set(r.map((x) => x.status))).toEqual(new Set([202]));
    }
    for (const tur of ['SOS', 'FALL', 'INACTIVITY', 'CANCEL', 'OK', 'CALLBACK_REQUEST'])
      expect([tur, (await gonder(tur)).status]).toEqual([tur, 202]);
    expect((await gonder('BATTERY', 'SOS')).status).toBe(202); // karışık parti
    const r = await gonder('BATTERY');
    expect(ozet(r)).toBe('429:A-ERR-RATE-LIMIT');
    expect(Number(r.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(Number(r.headers.get('retry-after'))).toBeLessThanOrEqual(60);
  }, 60_000);

  describe.each([
    ['0', undefined],
    ['1', '203.0.113.7'],
  ])('sağlayıcı bildirimleri, TRUST_PROXY=%s', (hops, ip) => {
    let v: Uygulama;
    let kisiId: string;
    beforeAll(async () => {
      v = await uygulama({ TRUST_PROXY: hops });
    });
    beforeEach(async () => {
      kisiId = await kisi(await v.yenile());
    });
    afterAll(async () => {
      await v.kapat();
    });
    /** Bu dakikada aynı IP'den 1200 bildirim gelmiş sayılır (Redis sayacı doğrudan yazılır). */
    const dolu = () => v.h.redis.set(`rl:webhook:ip:${ip ?? '127.0.0.1'}`, '1200', 'EX', 60);
    const arama = async () => {
      const id = randomUUID();
      const olay = randomUUID();
      await v.h.pg.query(
        `INSERT INTO event.event (id, protected_person_id, type, priority, state) VALUES ($1, $2, 'SOS', 1, 'CONTACT_CHAIN')`,
        [olay, kisiId],
      );
      await v.h.pg.query(
        `INSERT INTO telephony.call (id, event_id, step_n, operator_id, provider, status) VALUES ($1, $2, 1, 'op-1', 'fake', 'ringing')`,
        [id, olay],
      );
      return id;
    };
    const bildir = (id: string, kaynak = ip, imza = true): Promise<Yanit> => {
      const alan = { CallStatus: 'busy', CallSid: 'CA1' };
      const yol = `/webhooks/cpaas/status?call=${id}`;
      return v.istek('POST', yol, {
        ham: new URLSearchParams(alan).toString(),
        ip: kaynak,
        basliklar: {
          ...FORM,
          ...(imza ? { 'x-twilio-signature': cpaasSignature(FAKE_CPAAS_TOKEN, `http://api/v1${yol}`, alan) } : {}),
        },
      });
    };
    const durum = async (id: string) =>
      (await v.h.rows<{ status: string }>('SELECT status FROM telephony.call WHERE id = $1', [id]))[0]!.status;

    it('S-C-106: sınırın altında imzalı durum bildirimi işlenir; sınır dolunca imzasız istek 429', async () => {
      const id = await arama();
      expect((await bildir(id)).status).toBe(200);
      expect(await durum(id)).toBe('busy');
      await dolu();
      expect(ozet(await bildir(id, ip, false))).toBe('429:A-ERR-RATE-LIMIT');
    });
    // Karar H36: sınır yalnız reddedilen (imzasız / bozuk imzalı) bildirimi sayar; arama sonucu operatöre hep ulaşır.
    it('S-C-106: 1201. geçerli imzalı arama durumu yine işlenir', async () => {
      const id = await arama();
      await dolu();
      expect((await bildir(id)).status).toBe(200);
      expect(await durum(id)).toBe('busy');
    });
    it('S-C-106: imzalı bildirim imzasızların sayacını doldurmaz; imzasız yağmur sınırda kesilir', async () => {
      const anahtar = `rl:webhook:ip:${ip ?? '127.0.0.1'}`;
      const id = await arama();
      for (let i = 0; i < 3; i++) expect((await bildir(id)).status).toBe(200);
      expect(await v.h.redis.get(anahtar)).toBeNull();
      await v.h.redis.set(anahtar, '1198', 'EX', 60);
      const sonuc: string[] = [];
      for (let i = 0; i < 4; i++) sonuc.push(ozet(await bildir(id, ip, false)));
      expect(sonuc).toEqual([
        '403:A-ERR-SIGNATURE',
        '403:A-ERR-SIGNATURE',
        '429:A-ERR-RATE-LIMIT',
        '429:A-ERR-RATE-LIMIT',
      ]);
    });
    if (ip)
      it('S-C-106: vekil arkasında başka sağlayıcının IP’si ayrı sayılır', async () => {
        const id = await arama();
        await dolu();
        expect((await bildir(id, '203.0.113.8')).status).toBe(200);
      });
  });

  const dene = (key: string) =>
    u.istek('POST', `/protected-persons/${p}/test-sos`, {
      token: u.aile(SAHIP.id!),
      basliklar: { 'idempotency-key': key },
    });
  it('S-C-107: aynı Idempotency-Key hep aynı test olayını döner; saatte 7. istek 429', async () => {
    const ilk = await dene('deneme-0001');
    expect(ilk.status).toBe(202);
    for (let i = 0; i < 5; i++) {
      const r = await dene('deneme-0001');
      expect([r.status, r.body.eventId]).toEqual([202, ilk.body.eventId]);
    }
    expect(ozet(await dene('deneme-0001'))).toBe('429:A-ERR-RATE-LIMIT');
    expect((await olaylar(u.h, p)).map((e) => e.type)).toEqual(['TEST']);
  });
  // Sonradan eklenen kural: açık olay varken 409, kısa süre önce deneme yapılmışsa 429.
  it('S-C-107: farklı anahtarla ikinci deneme açık olayda 409, kapandıktan hemen sonra 429; ikinci olay açılmaz', async () => {
    const { body } = await dene('deneme-0001');
    expect(ozet(await dene('deneme-0002'))).toBe('409:F-ERR-TEST-OPEN-EVENT');
    await u.h.pg.query("UPDATE event.event SET state = 'CLOSED', closed_at = now() WHERE id = $1", [body.eventId]);
    expect(ozet(await dene('deneme-0003'))).toBe('429:F-ERR-TEST-RECENT');
    expect(await olaylar(u.h, p)).toHaveLength(1);
  });
});
