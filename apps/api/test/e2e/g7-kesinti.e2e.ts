import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { signFake } from '../../src/modules/billing/providers/fake';
import { sig } from '../support/harness';
import { hasRedisServer, type Stack, startStack, waitFor } from './infra';

/** g7: gerçek süreçlerle kesinti ve yeniden başlatma (S-C-108 … S-C-112, 114, 116, 121). */
const SN = 1000;
const bekle = (ms: number) => new Promise((r) => setTimeout(r, ms));
let st: Stack;

interface Yanit {
  status: number;
  // Gövde uçtan uca değişir.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  body: any;
  headers: Headers;
}
const istek = async (method: string, yol: string, govde?: unknown, basliklar: Record<string, string> = {}) => {
  const r = await fetch(`${st.api.base}${yol}`, {
    method,
    headers: { ...(govde === undefined ? {} : { 'content-type': 'application/json' }), ...basliklar },
    ...(govde === undefined ? {} : { body: typeof govde === 'string' ? govde : JSON.stringify(govde) }),
  });
  const metin = await r.text();
  return { status: r.status, body: /^[[{]/.test(metin) ? JSON.parse(metin) : metin, headers: r.headers } as Yanit;
};
const kayitGovdesi = async () => ({
  plan: 'STANDARD',
  country: 'TR',
  account: { firstName: 'Ayşe', lastName: 'Yılmaz', email: `g7-${randomUUID()}@example.com`, phone: '+905551112233' },
  protectedPerson: { displayName: 'Deneme Kişisi' },
  consents: { kvkkNoticeVersion: (await istek('GET', '/plans')).body.kvkkNoticeVersion, explicitConsent: true },
});
const kaydol = async () => {
  const r = await istek('POST', '/signup', await kayitGovdesi());
  expect(r.status).toBe(201);
  return r.body as { subscriptionId: string; signupToken: string; protectedPersonId: string; devCode: string };
};
const alarm = (kind: string, kisi: string) => sig(kind, { deviceId: `sim-${kisi}`, protectedPersonId: kisi });
const olaylar = (kisi: string) =>
  st.query<{ id: string; type: string; state: string; priority: number }>(
    `SELECT id, type, state, priority FROM event.event WHERE protected_person_id = $1 AND type IN ('SOS', 'FALL')`,
    [kisi],
  );
const kuyrukta = (kisi: string, ms: number) =>
  waitFor(async () => (await olaylar(kisi))[0]?.state === 'OPERATOR_QUEUE', ms, `${kisi} kuyruğa düşmedi`);
const sinyalSayisi = async (kisi: string) =>
  (
    await st.query<{ n: number }>('SELECT count(*)::int AS n FROM signal.signal WHERE protected_person_id = $1', [kisi])
  )[0]!.n;
const odeme = (id: string, subscriptionId: string) => {
  const ham = JSON.stringify({ id, type: 'checkout.completed', created: Date.now(), subscriptionId });
  return () => istek('POST', '/webhooks/payments', ham, { 'x-fake-signature': signFake(ham) });
};
const abone = async (id: string) =>
  (
    await st.query<{ status: string; past_due_since: Date | null; trial_ends_at: Date }>(
      'SELECT status, past_due_since, trial_ends_at FROM profile.subscription WHERE id = $1',
      [id],
    )
  )[0]!;
const denemeSonu = (id: string, sn: number) =>
  st.query(`UPDATE profile.subscription SET trial_ends_at = now() + make_interval(secs => $2) WHERE id = $1`, [id, sn]);
const uygulanan = async (olay: string) =>
  st.query<{ outcome: string }>('SELECT outcome FROM profile.payment_webhook WHERE provider_event_id = $1', [olay]);

describe.skipIf(!hasRedisServer())('kesinti ve yeniden başlatma', () => {
  const hazir: Awaited<ReturnType<typeof kaydol>>[] = [];
  beforeAll(async () => {
    // Düşme sorusu 6 sn; abonelik taraması 500 ms. Kayıt ve cihaz sırları bilerek tanımsız.
    st = await startStack({ timeScale: 0.1, env: { BILLING_SWEEP_MS: '500', SIGNUP_TOKEN_SECRET: '' } });
    // Sahte hesap sağlayıcısı bellektedir: yeniden başlayan süreçte kimlikler baştan verilir, kayıtlar önceden açılır.
    for (let i = 0; i < 4; i++) hazir.push(await kaydol());
  });
  afterAll(async () => {
    await st?.close();
  });

  describe('Redis kapalı', () => {
    let kayit: Awaited<ReturnType<typeof kaydol>>;
    beforeAll(async () => {
      kayit = await kaydol();
      await st.redis.stop();
    });
    afterAll(async () => {
      await st.redis.start();
    });

    it('S-C-108: SOS ve düşme 202, ikisi de operatöre ulaşır; ready 200 degraded', async () => {
      for (const [tur, kisi] of [
        ['SOS', 'g7-redis-sos'],
        ['FALL', 'g7-redis-dusme'],
      ] as const) {
        const parti = [alarm(tur, kisi)];
        expect((await istek('POST', '/signals', parti)).status).toBe(202);
        expect((await istek('POST', '/signals', parti)).body).toMatchObject({ accepted: 0, duplicates: 1 });
      }
      const r = await istek('GET', '/ready');
      expect([r.status, r.body.status, r.body.redis]).toEqual([200, 'degraded', 'down']);
      expect((await istek('GET', '/health')).status).toBe(200);
      await kuyrukta('g7-redis-sos', 10 * SN);
      await kuyrukta('g7-redis-dusme', 20 * SN);
      for (const k of ['g7-redis-sos', 'g7-redis-dusme']) expect(await olaylar(k)).toHaveLength(1);
    });
    // Karar H37: gerçek Redis kesintisinde ioredis'in verdiği hata da geçici sayılır. Durum, kod ve süre birlikte
    // doğrulanır: başka bir nedenle dönen 503 (veritabanı, genel ileti) ya da asılı kalan istek bu testi geçirmez.
    const kesik = async (gonder: () => Promise<Yanit>) => {
      const t0 = Date.now();
      const r = await gonder();
      expect([r.status, r.body.code, r.headers.get('retry-after')]).toEqual([503, 'A-ERR-UNAVAILABLE', '2']);
      expect(Date.now() - t0).toBeLessThan(5 * SN);
      const h = await istek('GET', '/ready');
      expect([h.body.redis, h.body.status]).toEqual(['down', 'degraded']); // neden Redis; veritabanı ayakta
    };
    it('S-C-109: kayıt 503 + Retry-After; hesap yarım kalmaz', async () => {
      const govde = await kayitGovdesi();
      const kisiler = () => st.query<{ n: number }>('SELECT count(*)::int AS n FROM profile.protected_person');
      const once = await kisiler();
      await kesik(() => istek('POST', '/signup', govde));
      expect(await kisiler()).toEqual(once);
    });
    it('S-C-109: telefon doğrulama 503 + Retry-After', async () => {
      await kesik(() =>
        istek(
          'POST',
          `/signup/${kayit.subscriptionId}/phone/verify`,
          { code: kayit.devCode },
          { 'x-signup-token': kayit.signupToken },
        ),
      );
    });
  });

  it('S-C-109: Redis dönünce kayıt ve telefon doğrulama yeniden çalışır', async () => {
    await waitFor(async () => (await istek('GET', '/ready')).body.status === 'ok', 20 * SN, 'ready ok olmadı');
    const k = await kaydol();
    const r = await istek(
      'POST',
      `/signup/${k.subscriptionId}/phone/verify`,
      { code: k.devCode },
      { 'x-signup-token': k.signupToken },
    );
    expect(r.status).toBe(200);
  });

  it('S-C-108: Redis dönünce ready ok; yeni düşmenin zamanlayıcısı çalışır', async () => {
    await waitFor(async () => (await istek('GET', '/ready')).body.status === 'ok', 20 * SN, 'ready ok olmadı');
    expect((await istek('POST', '/signals', [alarm('FALL', 'g7-redis-sonra')])).status).toBe(202);
    await kuyrukta('g7-redis-sonra', 20 * SN);
  });

  it.each([10, 60])(
    'S-C-110 / S-C-116: Postgres %i sn kapalı → 503; dönünce aynı parti ve bildirim bir kez',
    async (sn) => {
      const kisi = `g7-pg-${sn}`;
      const k = await kaydol();
      const olayId = randomUUID();
      const bildir = odeme(olayId, k.subscriptionId);
      const parti = [alarm('SOS', kisi)];
      await st.db.stop();
      try {
        const s = await istek('POST', '/signals', parti);
        expect([s.status, s.headers.get('retry-after')]).toEqual([503, '2']);
        expect((await istek('GET', '/ready')).status).toBe(503);
        expect((await istek('GET', '/health')).status).toBe(200);
        expect((await bildir()).status).toBeGreaterThanOrEqual(500);
        await bekle(sn * SN);
        expect((await istek('GET', '/health')).status).toBe(200);
      } finally {
        await st.db.start();
      }
      await waitFor(async () => (await istek('GET', '/ready')).status === 200, 30 * SN, 'ready dönmedi');
      expect((await istek('POST', '/signals', parti)).status).toBe(202);
      expect((await istek('POST', '/signals', parti)).body).toMatchObject({ accepted: 0, duplicates: 1 });
      await kuyrukta(kisi, 15 * SN);
      expect(await sinyalSayisi(kisi)).toBe(1);
      expect((await olaylar(kisi)).map((e) => [e.type, e.priority])).toEqual([['SOS', 1]]);
      expect((await bildir()).body.outcome).toBe('applied');
      expect((await bildir()).body.outcome).toBe('duplicate');
      expect(await uygulanan(olayId)).toEqual([{ outcome: 'applied' }]);
      expect((await abone(k.subscriptionId)).status).toBe('ACTIVE');
    },
  );

  it('S-C-121: deneme biter bitmez PAYMENT_PENDING; taramadan sonra PAST_DUE, tarih deneme sonu', async () => {
    const k = await kaydol();
    await denemeSonu(k.subscriptionId, 2);
    const son = (await abone(k.subscriptionId)).trial_ends_at;
    const durum = async () =>
      (await istek('GET', `/signup/${k.subscriptionId}/subscription`, undefined, { 'x-signup-token': k.signupToken }))
        .body;
    expect((await durum()).effectiveStatus).toBe('TRIAL');
    await bekle(Math.max(0, son.getTime() - Date.now()) + 50);
    expect((await durum()).effectiveStatus).toBe('PAYMENT_PENDING');
    await waitFor(async () => (await abone(k.subscriptionId)).status === 'PAST_DUE', 10 * SN, 'tarama çalışmadı');
    expect((await abone(k.subscriptionId)).past_due_since).toEqual(son);
  });

  // Kimlik sunucusu bir daha açılmaz; sonraki testler ona ihtiyaç duymaz.
  it('S-C-112 / S-C-114: Keycloak kapalıyken yeniden başlatma → operatör üstlenir, SOS alınır; sırsız kayıt token’ı 403', async () => {
    const operator = st.op('op-g7');
    expect((await istek('GET', '/queue', undefined, operator)).status).toBe(200); // anahtarlar kalıcı kopyaya yazılır
    const k = await kaydol();
    const oturum = () =>
      istek('GET', `/signup/${k.subscriptionId}/subscription`, undefined, { 'x-signup-token': k.signupToken });
    expect((await oturum()).status).toBe(200);
    await st.oidc.close();
    expect((await istek('GET', '/queue', undefined, operator)).status).toBe(200);
    await st.api.stop('SIGKILL');
    await st.api.start();
    const r = await oturum();
    expect([r.status, r.body.code]).toEqual([403, 'F-ERR-SIGNUP-SESSION']);
    expect((await istek('POST', '/signals', [alarm('SOS', 'g7-idp')])).status).toBe(202);
    await kuyrukta('g7-idp', 60 * SN);
    const [olay] = await olaylar('g7-idp');
    expect((await istek('POST', `/events/${olay!.id}/claim`, undefined, operator)).status).toBeLessThan(300);
  });

  it.each([5, 60])(
    'S-C-111: soru penceresinde ve bildirim işlenirken kill -9, %i sn sonra açılış → kayıp ve çift yok',
    async (sn) => {
      const kisi = `g7-kill-${sn}`;
      const [k, biten] = [hazir.pop()!, hazir.pop()!];
      await denemeSonu(biten.subscriptionId, 3); // deneme kesinti sırasında biter
      const parti = [alarm('FALL', kisi)];
      expect((await istek('POST', '/signals', parti)).status).toBe(202);
      await waitFor(async () => (await olaylar(kisi))[0]?.state === 'DEVICE_PROMPT', 5 * SN, 'soru başlamadı');
      const olayId = randomUUID();
      const bildir = odeme(olayId, k.subscriptionId);
      const ucusta = bildir().catch(() => null);
      await st.api.stop('SIGKILL');
      await ucusta;
      await bekle(sn * SN);
      expect((await olaylar(kisi))[0]!.state).toBe('DEVICE_PROMPT');
      await st.api.start();
      expect((await istek('POST', '/signals', parti)).body).toMatchObject({ accepted: 0, duplicates: 1 });
      await kuyrukta(kisi, 60 * SN);
      expect(await olaylar(kisi)).toHaveLength(1);
      expect(await sinyalSayisi(kisi)).toBe(1);
      expect((await bildir()).status).toBe(200);
      expect(await uygulanan(olayId)).toEqual([{ outcome: 'applied' }]);
      expect((await abone(k.subscriptionId)).status).toBe('ACTIVE');
      await waitFor(async () => (await abone(biten.subscriptionId)).status === 'PAST_DUE', 10 * SN, 'deneme taraması');
    },
  );
});
