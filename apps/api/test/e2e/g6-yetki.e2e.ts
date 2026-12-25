import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { signFake } from '../../src/modules/billing/providers/fake';
import { DAY, MIN } from '../senaryo/g6-kurulum';
import type { TokenOpts } from '../support/fake-oidc';
import { sig } from '../support/harness';
import { type Stack, startStack, waitFor } from './infra';

/** g6: yetki sınırları ve ödeme bildirimi, gerçek HTTP ile (S-C-021…027, 036, 045, 052, 060…069). */
let st: Stack;
beforeAll(async () => {
  st = await startStack({ env: { RATE_LIMIT: 'off' } });
});
afterAll(async () => {
  await st?.close();
});

interface Res {
  status: number;
  code?: string;
  // Yanıt gövdesi uçtan uca değişir; testler alanı kendisi doğrular.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  body: any;
  headers: Headers;
}
const call = async (method: string, path: string, token?: string, body?: unknown, extra: object = {}): Promise<Res> => {
  const r = await fetch(`${st.api.base}${path}`, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...extra,
    },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });
  const text = await r.text();
  const json = text.startsWith('{') || text.startsWith('[') ? JSON.parse(text) : null;
  return { status: r.status, code: r.ok ? undefined : json?.code, body: json, headers: r.headers };
};
const brief = (r: Res) => `${r.status}${r.code ? `:${r.code}` : ''}`;
const family = (sub: string, over: TokenOpts = {}) =>
  st.oidc.token({ sub, realm: 'consumers', roles: ['FAMILY'], ...over });
const staff = (...roles: string[]) => st.oidc.token({ sub: `op-${roles.join('-')}`, roles });

interface Home {
  person: string;
  owner: string;
  member: string;
  subscription: string;
}
/** Yeni aile: kişi ve abonelik gerçek uçtan; üye satırı doğrudan yazılır. */
const home = async (): Promise<Home> => {
  const id = randomUUID().slice(0, 8);
  const plans = await call('GET', '/plans');
  const made = await call('POST', '/protected-persons', family(`sahip-${id}`), {
    displayName: 'Deneme Kişisi',
    consents: { kvkkNoticeVersion: plans.body.kvkkNoticeVersion ?? 'taslak-2026-11', explicitConsent: true },
  });
  expect(brief(made)).toBe('201');
  const person = made.body.id as string;
  await st.query(
    `INSERT INTO profile.family_member (id, protected_person_id, subject, role) VALUES ($1, $2, $3, 'MEMBER')`,
    [randomUUID(), person, `uye-${id}`],
  );
  const [s] = await st.query<{ id: string }>('SELECT id FROM profile.subscription WHERE protected_person_id = $1', [
    person,
  ]);
  return { person, owner: `sahip-${id}`, member: `uye-${id}`, subscription: s!.id };
};
/** Cihazı davet koduyla kaydeder; cihaz kimliği ve token'ı döner. */
const enroll = async (f: Home, kind = 'WEAROS_WATCH') => {
  const inv = await call('POST', `/protected-persons/${f.person}/invite`, family(f.owner));
  expect(brief(inv)).toBe('201');
  expect(inv.body.code).toMatch(/^\d{6}$/);
  const id = randomUUID();
  const r = await call('POST', '/devices/enroll', undefined, { inviteCode: inv.body.code, deviceId: id, kind });
  expect(r.status).toBeLessThan(300);
  return { id, token: r.body.token as string };
};
const post = (raw: string, headers: Record<string, string> = { 'x-fake-signature': signFake(raw) }) =>
  call('POST', '/webhooks/payments', undefined, raw, headers);
const evt = (o: object) => JSON.stringify({ id: randomUUID(), created: Date.now(), ...o });
const statusOf = async (f: Home) =>
  (await st.query<{ status: string }>('SELECT status FROM profile.subscription WHERE id = $1', [f.subscription]))[0]!
    .status;
const hookCount = async () =>
  (await st.query<{ n: number }>('SELECT count(*)::int AS n FROM profile.payment_webhook'))[0]!.n;
const eventsOf = (person: string) =>
  st.query<{ id: string; type: string; state: string; priority: number }>(
    'SELECT id, type, state, priority FROM event.event WHERE protected_person_id = $1 ORDER BY created_at',
    [person],
  );

describe('ödeme bildirimi (HTTP)', () => {
  it.each([2, 10, 50])('S-C-021 / S-C-022: aynı bildirim %i paralel istekle → tam 1 applied, 5xx yok', async (n) => {
    const f = await home();
    const raw = evt({ type: 'checkout.completed', subscriptionId: f.subscription });
    const out = await Promise.all(Array.from({ length: n }, () => post(raw)));
    expect(new Set(out.map((r) => r.status))).toEqual(new Set([200]));
    expect(out.filter((r) => r.body.outcome === 'applied')).toHaveLength(1);
    expect(out.filter((r) => r.body.duplicate && r.body.outcome === 'duplicate')).toHaveLength(n - 1);
    expect(await statusOf(f)).toBe('ACTIVE');
    expect((await post(raw)).body).toMatchObject({ duplicate: true, outcome: 'duplicate' }); // sonradan tekrar
  });

  it('S-C-026 / S-C-027: imzasız, yanlış imzalı ve bozuk gövdeler reddedilir; satır yazılmaz, abonelik değişmez', async () => {
    const f = await home();
    const before = await hookCount();
    const raw = evt({ type: 'checkout.completed', subscriptionId: f.subscription });
    expect(brief(await post(raw, {}))).toBe('400:A-ERR-SIGNATURE-MISSING');
    expect(brief(await post(raw, { 'x-fake-signature': 'ab'.repeat(32) }))).toBe('400:A-ERR-SIGNATURE');
    expect(brief(await post(raw, { 'x-fake-signature': 'hex-degil' }))).toBe('400:A-ERR-SIGNATURE');
    // İmza ham gövde üzerinden: içerik aynı, boşluk farklı.
    expect(brief(await post(`${raw} `, { 'x-fake-signature': signFake(raw) }))).toBe('400:A-ERR-SIGNATURE');
    expect(brief(await post('{"type":"checkout.completed"}'))).toBe('400:A-ERR-FIELD-REQUIRED');
    const big = evt({ type: 'checkout.completed', subscriptionId: f.subscription, dolgu: 'x'.repeat(150_000) });
    // Bozuk JSON ve büyük gövdenin durum kodu (400 / 413) g6-odeme-bildirimi.spec.ts'te: bu süreç `tsx` ile koşar ve
    // çatının HttpException'ı iki kopya yüklendiği için 500 yazar; derlenmiş sürümde (node dist) 400 / 413 döner.
    for (const body of ['merhaba', '', '[]', big])
      expect((await post(body)).status, `${body.slice(0, 10)} (${body.length})`).toBeGreaterThanOrEqual(400);
    expect(await hookCount()).toBe(before);
    expect(await statusOf(f)).toBe('TRIAL');
    expect((await post(evt({ type: 'checkout.completed', subscriptionId: '1 OR 1=1' }))).body.outcome).toBe(
      'unmatched',
    );
  });

  it('S-C-036: sahte ödeme ucu bilinmeyen referansla abonelik açmaz', async () => {
    const r = await call('POST', `/payments/fake/${randomUUID()}/pay`, undefined, {});
    expect(r.status).toBe(404);
  });
});

describe('koruma kapalıyken alarm (HTTP)', () => {
  const states = [
    { durum: 'SUSPENDED', set: `status = 'PAST_DUE', grace_until = now() - interval '1 day', suspended_at = now()` },
    { durum: 'CANCELED', set: `status = 'CANCELED', canceled_at = now()` },
    { durum: 'PAYMENT_PENDING', set: `status = 'PAST_DUE', grace_until = now() + interval '3 days'` },
  ];
  it.each(states)('S-C-045: $durum → cihaz token’ıyla SOS 202, olay kuyrukta, operatör üstlenir', async (s) => {
    const f = await home();
    const d = await enroll(f);
    await st.query(`UPDATE profile.subscription SET ${s.set} WHERE id = $1`, [f.subscription]);
    const r = await call('POST', '/signals', d.token, [sig('SOS', { protectedPersonId: f.person, deviceId: d.id })]);
    expect(r).toMatchObject({ status: 202, body: { accepted: 1 } });
    const ev = await waitFor(
      async () => (await eventsOf(f.person)).find((e) => e.state === 'OPERATOR_QUEUE'),
      10_000,
      'kuyrukta SOS',
    );
    expect(ev).toMatchObject({ type: 'SOS', priority: 1 });
    const queue = await call('GET', '/queue?limit=200', staff('OPERATOR'));
    expect(JSON.stringify(queue.body)).toContain(ev.id);
    const claimed = await call('POST', `/events/${ev.id}/claim`, staff('OPERATOR'));
    expect(claimed.status).toBeLessThan(300);
    expect(claimed.body.subscription).toEqual({
      status: s.durum,
      protectionActive: s.durum === 'PAYMENT_PENDING',
    });
  });
});

describe('aile yetkileri', () => {
  it.each([
    { rol: 'MEMBER', want: '403:F-ERR-SUB-OWNER-ONLY' },
    { rol: 'yabancı aile', want: '404' },
    { rol: 'OPERATOR', want: '403' },
    { rol: 'cihaz', want: '401' },
    { rol: 'kimliksiz', want: '401' },
  ])('S-C-052: iptali $rol deneyemez → $want; abonelik değişmez', async ({ rol, want }) => {
    const f = await home();
    const tokens: Record<string, () => Promise<string | undefined>> = {
      MEMBER: async () => family(f.member),
      'yabancı aile': async () => family('baska-aile'),
      OPERATOR: async () => staff('OPERATOR'),
      cihaz: async () => (await enroll(f)).token,
      kimliksiz: async () => undefined,
    };
    const r = await call('POST', `/protected-persons/${f.person}/subscription/cancel`, await tokens[rol]!());
    expect(brief(r).startsWith(want), brief(r)).toBe(true);
    const v = await call('GET', `/protected-persons/${f.person}/subscription`, family(f.owner));
    expect(v.body).toMatchObject({ effectiveStatus: 'TRIAL', cancelAt: null, protectionActive: true });
  });

  it('S-C-060: başka ailenin kişisi hiçbir okuma ucunda görünmez (404, içerik sızmaz)', async () => {
    const [a, b] = [await home(), await home()];
    const d = await enroll(b);
    const paths = [
      '',
      '/contacts',
      '/events',
      '/coverage',
      '/coverage/history',
      '/subscription',
      '/members',
      '/devices',
      '/charging-plan',
      '/setup-state',
      '/daily-summaries',
      '/check-plan',
      '/checks',
      '/status',
    ];
    for (const p of paths) {
      const url = `/protected-persons/${b.person}${p}`;
      const own = await call('GET', url, family(b.owner));
      expect(own.status, `sahip ${p}`).toBe(200); // uç gerçekten var
      const r = await call('GET', url, family(a.owner));
      expect(r.status, `yabancı ${p}`).toBe(404);
      expect(JSON.stringify(r.body), p).not.toMatch(new RegExp(`Deneme Kişisi|${d.id}|${b.owner}`));
      // Var olmayan kişiyle aynı yanıt: varlık ayırt edilemez.
      const none = await call('GET', `/protected-persons/${randomUUID()}${p}`, family(a.owner));
      expect(brief(r), p).toBe(brief(none));
    }
    expect((await call('GET', '/protected-persons', family(a.owner))).body.items).toHaveLength(1);
  });

  it.each([
    { uc: 'PATCH kişi', method: 'PATCH', path: '', body: { displayName: 'Değişti' } },
    {
      uc: 'PUT contacts',
      method: 'PUT',
      path: '/contacts',
      body: [{ role: 'CONTACT', priority: 1, displayName: 'Komşu', phone: '+905550000077' }],
    },
    { uc: 'PUT medical', method: 'PUT', path: '/medical', body: { conditions: ['deneme'] } },
    { uc: 'DELETE medical', method: 'DELETE', path: '/medical', body: undefined },
    { uc: 'POST members/invite', method: 'POST', path: '/members/invite', body: { relation: 'Oğlu' } },
    { uc: 'POST invite (cihaz)', method: 'POST', path: '/invite', body: undefined },
  ])('S-C-061 / S-C-063: MEMBER $uc → 403 F-MEMBER-OWNER-ONLY; hiçbir şey değişmez', async ({ method, path, body }) => {
    const f = await home();
    const r = await call(method, `/protected-persons/${f.person}${path}`, family(f.member), body);
    expect(brief(r)).toBe('403:F-MEMBER-OWNER-ONLY');
    const p = await call('GET', `/protected-persons/${f.person}`, family(f.owner));
    expect(p.body.displayName).toBe('Deneme Kişisi');
    expect(await st.query('SELECT 1 FROM profile.contact WHERE protected_person_id = $1', [f.person])).toHaveLength(0);
    expect(
      await st.query('SELECT 1 FROM profile.member_invite WHERE protected_person_id = $1', [f.person]),
    ).toHaveLength(0);
  });

  it('S-C-062: MEMBER son saati kaldıramaz; OWNER kaldırır, token 401, kapsama düşer, aileye bildirim', async () => {
    const f = await home();
    // Kişinin yerel saati öğlen olsun: gece penceresinde düzey NIGHT yazılır.
    const off = 12 - new Date().getUTCHours();
    await st.query('UPDATE profile.protected_person SET timezone = $2 WHERE id = $1', [
      f.person,
      `Etc/GMT${off > 0 ? '-' : '+'}${Math.abs(off)}`,
    ]);
    const d = await enroll(f);
    expect(brief(await call('DELETE', `/devices/${d.id}`, family(f.member)))).toBe('403:F-MEMBER-OWNER-ONLY');
    expect(brief(await call('DELETE', `/devices/${d.id}`, family('baska-aile')))).toBe('404:F-ERR-DEVICE-NOT-FOUND');
    expect((await call('GET', `/devices/${d.id}/config`, d.token)).status).toBe(200); // saat hâlâ bağlı
    expect((await call('DELETE', `/devices/${d.id}`, family(f.owner))).status).toBe(204);
    expect((await call('GET', `/devices/${d.id}/config`, d.token)).status).toBe(401);
    expect((await call('GET', `/protected-persons/${f.person}/coverage`, family(f.owner))).body.level).toBe('NONE');
    const codes = await st.query<{ code: string }>(
      `SELECT envelope->'payload'->>'code' AS code FROM event.outbox
       WHERE topic = 'notify.requested' AND envelope->'payload'->>'protectedPersonId' = $1`,
      [f.person],
    );
    expect(codes.map((c) => c.code)).toContain('F-DEVICE-REMOVED');
  });

  it('S-C-062: açık acil olay varken OWNER da kaldıramaz (409)', async () => {
    const f = await home();
    const d = await enroll(f);
    await call('POST', '/signals', d.token, [sig('SOS', { protectedPersonId: f.person, deviceId: d.id })]);
    await waitFor(async () => (await eventsOf(f.person)).length > 0, 10_000, 'SOS olayı');
    expect(brief(await call('DELETE', `/devices/${d.id}`, family(f.owner)))).toBe('409:F-ERR-DEVICE-OPEN-EVENT');
    expect((await call('GET', `/devices/${d.id}/config`, d.token)).status).toBe(200);
  });

  it('S-C-063: cihaz davet kodunu OWNER üretir: 6 hane, 15 dk', async () => {
    const f = await home();
    const r = await call('POST', `/protected-persons/${f.person}/invite`, family(f.owner));
    expect(r.status).toBe(201);
    expect(r.body.code).toMatch(/^\d{6}$/);
    expect(r.body.smsText).toContain(r.body.code);
    expect(Math.abs(new Date(r.body.expiresAt).getTime() - Date.now() - 15 * MIN)).toBeLessThan(MIN);
  });
});

describe('cihaz token’ı', () => {
  it('S-C-064: aynı kişinin başka cihazının yolunda → 403 P-ERR-OTHER-DEVICE; kendi yolunda çalışır', async () => {
    const f = await home();
    const [a, b] = [await enroll(f), await enroll(f, 'ANDROID_PHONE')];
    const push = { provider: 'FCM', token: 'g6-push-token-0123456789' };
    for (const [m, p, body] of [
      ['GET', 'config', undefined],
      ['PUT', 'push-token', push],
      ['POST', 'token', undefined],
    ] as const)
      expect(brief(await call(m, `/devices/${b.id}/${p}`, a.token, body)), p).toBe('403:P-ERR-OTHER-DEVICE');
    expect((await call('GET', `/devices/${b.id}/config`, b.token)).status).toBe(200); // B'nin token'ı yenilenmedi
    expect((await call('PUT', `/devices/${a.id}/push-token`, a.token, push)).status).toBe(204);
  });

  it.each([
    { karisim: 'yetkisiz + kendi SOS', own: true, status: 202 },
    { karisim: 'yalnız yetkisiz', own: false, status: 403 },
  ])('S-C-065: başka kişi adına SOS ($karisim) → $status; başkasına olay açılmaz', async ({ own, status }) => {
    const [a, b] = [await home(), await home()];
    const d = await enroll(a);
    const r = await call('POST', '/signals', d.token, [
      sig('SOS', { protectedPersonId: b.person, deviceId: d.id }),
      ...(own ? [sig('SOS', { protectedPersonId: a.person, deviceId: d.id })] : []),
    ]);
    expect(r.status).toBe(status);
    expect(r.body.rejected).toEqual([expect.objectContaining({ index: 0, reason: 'PERSON_MISMATCH' })]);
    if (own) {
      expect(r.body.accepted).toBe(1);
      const ev = await waitFor(async () => (await eventsOf(a.person))[0], 10_000, 'A kişisinin SOS olayı');
      expect(ev.type).toBe('SOS');
    }
    const rows = await st.query<{ p: string }>(
      'SELECT protected_person_id AS p FROM signal.signal WHERE protected_person_id = ANY($1)',
      [[a.person, b.person]],
    );
    expect(rows.map((x) => x.p)).toEqual(own ? [a.person] : []);
    expect(await eventsOf(b.person)).toEqual([]);
  });

  it.each([
    { uc: 'kişi', method: 'GET', path: '/protected-persons/:p', want: '401' },
    { uc: 'kuyruk', method: 'GET', path: '/queue', want: '401' },
    { uc: 'iptal', method: 'POST', path: '/protected-persons/:p/subscription/cancel', want: '401' },
    { uc: 'yönetim', method: 'GET', path: '/admin/audit', want: '401' },
    { uc: 'cihaz silme', method: 'DELETE', path: '/devices/:d', want: '403:A-ERR-FORBIDDEN' },
    {
      uc: 'şarj planı',
      method: 'PUT',
      path: '/protected-persons/:p/charging-plan',
      body: { window: '19:00-21:00' },
      want: '403:O-ERR-PLAN-FAMILY-ONLY',
    },
  ])('S-C-066: cihaz token’ı ile $uc → $want', async ({ method, path, body, want }) => {
    const f = await home();
    const d = await enroll(f);
    const r = await call(method, path.replace(':p', f.person).replace(':d', d.id), d.token, body);
    expect(brief(r).startsWith(want), brief(r)).toBe(true);
    expect((await call('GET', `/devices/${d.id}/config`, d.token)).status).toBe(200);
  });
});

describe('operasyon rolleri ve realm', () => {
  it.each([
    { rol: 'OPERATOR', audit: 403, unclaim: 403, sil: '403:O-ERR-DELETE-FAMILY-OR-SUPERVISOR' },
    { rol: 'SUPERVISOR', audit: 200, unclaim: 200, sil: '204' },
    { rol: 'ADMIN', audit: 200, unclaim: 403, sil: '204' },
    { rol: 'FAMILY', audit: 403, unclaim: 403, sil: '404:F-ERR-DEVICE-NOT-FOUND' },
  ])('S-C-067: $rol → denetim $audit, kuyruğa döndürme $unclaim, cihaz silme $sil', async (c) => {
    const token = c.rol === 'FAMILY' ? family('baska-aile') : staff(c.rol);
    expect((await call('GET', '/admin/audit', token)).status).toBe(c.audit);

    const f = await home();
    const d = await enroll(f);
    expect(brief(await call('DELETE', `/devices/${d.id}`, token))).toBe(c.sil);

    const g = await home();
    const e = await enroll(g);
    await call('POST', '/signals', e.token, [sig('SOS', { protectedPersonId: g.person, deviceId: e.id })]);
    const ev = await waitFor(
      async () => (await eventsOf(g.person)).find((x) => x.state === 'OPERATOR_QUEUE'),
      10_000,
      'kuyrukta SOS',
    );
    const op = st.oidc.token({ sub: 'op-tutan', roles: ['OPERATOR'] });
    expect((await call('POST', `/events/${ev.id}/claim`, op)).status).toBeLessThan(300);
    expect((await call('POST', `/events/${ev.id}/unclaim`, token, { reason: 'deneme' })).status).toBe(c.unclaim);
    const state = (await eventsOf(g.person))[0]!.state;
    if (c.unclaim === 200) expect(state).toBe('OPERATOR_QUEUE');
    else expect(state).not.toBe('OPERATOR_QUEUE'); // olay operatöründe kalır
  });

  it.each([
    { amr: ['pwd'], want: '401:A-ERR-LOGIN-REQUIRED' },
    { amr: [], want: '401:A-ERR-LOGIN-REQUIRED' },
    { amr: ['otp'], want: '200' },
    { amr: ['pwd', 'otp'], want: '200' },
  ])('S-C-068: operasyon girişi amr=$amr → $want', async ({ amr, want }) => {
    for (const roles of [['OPERATOR'], ['SUPERVISOR']])
      expect(brief(await call('GET', '/queue', st.oidc.token({ sub: 'op-amr', roles, amr })))).toBe(want);
  });

  it('S-C-069: tüketici token’ındaki ADMIN / SUPERVISOR sayılmaz; yalnız kendi kişisini görür', async () => {
    const [a, b] = [await home(), await home()];
    const t = family(a.owner, { roles: ['ADMIN', 'SUPERVISOR', 'OPERATOR', 'FAMILY'], amr: ['pwd', 'otp'] });
    for (const p of ['/admin/audit', '/admin/events', '/queue']) expect((await call('GET', p, t)).status, p).toBe(403);
    const list = await call('GET', '/protected-persons', t);
    expect(list.body.items.map((x: { id: string }) => x.id)).toEqual([a.person]);
    expect((await call('GET', `/protected-persons/${b.person}`, t)).status).toBe(404);
  });

  it('S-C-069: operasyon token’ındaki FAMILY sayılmaz: aile ucuna sahip gibi giremez', async () => {
    const f = await home();
    const t = st.oidc.token({ sub: f.owner, roles: ['FAMILY'] });
    expect((await call('GET', `/protected-persons/${f.person}`, t)).status).toBe(403);
    const both = st.oidc.token({ sub: f.owner, roles: ['FAMILY', 'OPERATOR'] });
    expect((await call('POST', `/protected-persons/${f.person}/subscription/cancel`, both)).status).toBe(403);
    expect((await call('GET', '/queue', both)).status).toBe(200);
    expect(await statusOf(f)).toBe('TRIAL');
  });
});

describe('uzun süre kapalı koruma', () => {
  it('S-C-047: bir yıl önce iptal edilmiş abonelikte SOS 202 ve olay açılır', async () => {
    const f = await home();
    const d = await enroll(f);
    expect((await call('POST', `/protected-persons/${f.person}/subscription/cancel`, family(f.owner))).status).toBe(
      200,
    );
    await st.query('UPDATE profile.subscription SET canceled_at = $2 WHERE id = $1', [
      f.subscription,
      new Date(Date.now() - 366 * DAY),
    ]);
    const r = await call('POST', '/signals', d.token, [sig('SOS', { protectedPersonId: f.person, deviceId: d.id })]);
    expect(r).toMatchObject({ status: 202, body: { accepted: 1 } });
    const ev = await waitFor(async () => (await eventsOf(f.person))[0], 10_000, 'iptalden sonra SOS');
    expect(ev).toMatchObject({ type: 'SOS', priority: 1 });
  });
});
