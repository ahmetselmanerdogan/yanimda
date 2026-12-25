import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';

import { bus } from '../../src/common/bus';
import { configureHttpSecurity } from '../../src/common/http-security';
import { configureServerTimeouts } from '../../src/common/http-server';
import { ProblemFilter } from '../../src/common/problem.filter';
import { ChainController } from '../../src/modules/chain/chain.controller';
import { ChainService } from '../../src/modules/chain/chain.service';
import { DispatchService } from '../../src/modules/chain/dispatch.service';
import { EventService } from '../../src/modules/event/event.service';
import { oidcConfigFromEnv, OidcVerifier } from '../../src/modules/identity/oidc-verifier';
import { HandoverService } from '../../src/modules/queue/handover.service';
import { QueueController } from '../../src/modules/queue/queue.controller';
import { QUEUE_WS_PATH, QueueGateway, type QueueMessage } from '../../src/modules/queue/queue.gateway';
import { type FakeOidc, startFakeOidc } from '../support/fake-oidc';
import { createHarness, type Harness } from '../support/harness';
import { ac, denetim, kur, type Kurulum, kuyrukta, uyarilar } from './g3-kurulum';

/**
 * Kuyruk ve olay uçları gerçek HTTP üzerinden: gerçek denetleyiciler, OidcGuard, gövde doğrulama ve hata süzgeci.
 * Servisler her testte yeniden kurulur; denetleyiciler o anki servise vekille ulaşır.
 */
let h: Harness;
let idp: FakeOidc;
let k: Kurulum;
let dispatch: DispatchService;
let base: string;
let close: () => Promise<void>;
let server: import('node:http').Server;

const vekil = <T extends object>(al: () => T): T =>
  new Proxy({} as T, {
    get: (_t, p) => {
      if (p === 'then' || typeof p === 'symbol' || /^(onModule|onApplication|before)/.test(p)) return undefined;
      const s = al() as Record<string, unknown> | undefined;
      const v = s?.[p]; // uygulama kurulurken servis henüz yok
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(s) : v;
    },
  });

beforeAll(async () => {
  h = await createHarness();
  idp = await startFakeOidc();
  @Module({
    controllers: [QueueController, ChainController],
    providers: [
      { provide: OidcVerifier, useValue: new OidcVerifier(oidcConfigFromEnv(idp.env)) },
      { provide: EventService, useValue: vekil(() => k?.events) },
      { provide: HandoverService, useValue: vekil(() => k?.handover) },
      { provide: ChainService, useValue: vekil(() => k?.chain) },
      { provide: DispatchService, useValue: vekil(() => dispatch) },
    ],
  })
  class Uygulama {}
  const app = await NestFactory.create(Uygulama, { logger: false, rawBody: true, abortOnError: false });
  configureHttpSecurity(app, {});
  app.setGlobalPrefix('v1');
  app.useGlobalFilters(new ProblemFilter());
  configureServerTimeouts(app.getHttpServer(), {}); // main.ts ile aynı: 5 sn boşta kapanan bağlantı ECONNRESET verir (S-B-001)
  await app.listen(0, '127.0.0.1');
  server = app.getHttpServer();
  base = `${await app.getUrl()}/v1`.replace('[::1]', '127.0.0.1');
  close = () => app.close();
});
beforeEach(async () => {
  await h.reset();
  k = kur(h);
  dispatch = new DispatchService(h.db, h.outbox, k.timers);
});
afterAll(async () => {
  await close();
  await idp.close();
  await h.close();
});

const op = (sub: string, roles = ['OPERATOR']) => idp.token({ sub, roles });
async function istek(method: string, yol: string, token?: string, govde?: unknown) {
  const r = await fetch(`${base}${yol}`, {
    method,
    headers: {
      connection: 'close', // boşta kalan bağlantıyı sunucu kapatınca sonraki istek düşmesin
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(govde !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(govde !== undefined ? { body: JSON.stringify(govde) } : {}),
  });
  const metin = await r.text();
  return { status: r.status, body: (metin ? JSON.parse(metin) : null) as never };
}
type Kuyruk = { items: { eventId: string; type: string; priority: number }[]; total: number; limit: number };
const kuyruk = async (q = '') => (await istek('GET', `/queue${q}`, op('op-1'))).body as Kuyruk;
const kod = (b: unknown) => (b as { code?: string }).code;

describe('kuyruk sırası ve sayfalama', () => {
  it.each([
    ['P1 en son gelir', ['CALLBACK_REQUEST', 'INACTIVITY', 'SOS']],
    ['P1 ilk gelir', ['SOS', 'INACTIVITY', 'CALLBACK_REQUEST']],
  ])('S-B-001: %s → P1 başta', async (_ad, turler) => {
    for (const [i, t] of turler.entries()) await kuyrukta(k, t, `pp-${i}`);
    expect((await kuyruk()).items.map((i) => i.priority)).toEqual([1, 2, 4]);
  });

  it('S-B-001: aynı öncelikte 1 sn arayla iki SOS → eski önce; geri verilen eski olay da başa döner', async () => {
    const a = await kuyrukta(k, 'SOS', 'pp-a');
    const b = await kuyrukta(k, 'SOS', 'pp-b');
    await h.rows("UPDATE event.event SET escalated_at = escalated_at - interval '1 second' WHERE id = $1", [a]);
    expect((await kuyruk()).items.map((i) => i.eventId)).toEqual([a, b]);
    await k.chain.claim(a, 'op-1');
    await k.events.unclaim(a, 'amir');
    expect((await kuyruk()).items.map((i) => i.eventId)).toEqual([a, b]);
  });

  it.each([3, 50, 200])(
    'S-B-001: %i karışık olay → öncelik hiç bozulmaz, hepsi listede',
    async (n) => {
      const turler = ['CALLBACK_REQUEST', 'SOS', 'INACTIVITY'];
      for (let i = 0; i < n; i++) await ac(h, turler[i % 3]!, `pp-${i}`);
      await h.rows(
        `UPDATE event.event SET device_prompt_until = now() - interval '1 hour' WHERE state = 'DEVICE_PROMPT'`,
      );
      await k.events.recoverOverdue(0);
      const { items, total } = await kuyruk('?limit=200');
      expect(total).toBe(n);
      expect(new Set(items.map((i) => i.eventId)).size).toBe(n);
      const p = items.map((i) => i.priority);
      expect(p).toEqual([...p].sort((a, b) => a - b));
      expect(p.filter((x) => x === 1)).toHaveLength(Math.floor((n + 1) / 3));
    },
    60_000,
  );

  it('S-B-001: 50’lik sayfalar arasında P1 ikinci sayfaya kalmaz', async () => {
    for (let i = 0; i < 6; i++) await ac(h, i < 4 ? 'CALLBACK_REQUEST' : 'SOS', `pp-${i}`);
    const ilk = await kuyruk('?limit=2');
    const son = await kuyruk('?limit=4&offset=2');
    expect(ilk.items.map((i) => i.type)).toEqual(['SOS', 'SOS']);
    expect(son.items.map((i) => i.type)).toEqual(Array(4).fill('CALLBACK'));
  });

  it.each([
    ['limit=0', 400],
    ['limit=1', 200],
    ['limit=200', 200],
    ['limit=201', 400],
    ['limit=abc', 400],
    ['limit=1.5', 400],
    ['limit=', 200],
    ['offset=-1', 400],
    ['offset=0', 200],
    ['offset=100000', 200],
    ['offset=100001', 400],
  ])('S-B-002: %s → %i', async (q, status) => {
    await kuyrukta(k, 'SOS', 'pp-1');
    const r = await istek('GET', `/queue?${q}`, op('op-1'));
    expect(r.status).toBe(status);
    if (status === 400) expect(kod(r.body)).toBe('A-ERR-FIELD-RANGE');
    else if (q !== 'offset=100000') expect((r.body as Kuyruk).items).toHaveLength(1);
    else expect((r.body as Kuyruk).items).toEqual([]);
  });

  it('S-B-002: listenin ötesindeki sayfa boş ama toplam doğru (bekleyen iş yok sanılmasın)', async () => {
    await kuyrukta(k, 'SOS', 'pp-1');
    await kuyrukta(k, 'SOS', 'pp-2');
    expect(await kuyruk('?limit=50&offset=50')).toMatchObject({ items: [], total: 2 });
  });
});

describe('yetki', () => {
  const UCLAR: [string, string, unknown?][] = [
    ['GET', '/queue'],
    ['GET', '/events/:id'],
    ['GET', '/events/:id/person'],
    ['POST', '/events/:id/claim'],
    ['POST', '/events/:id/heartbeat'],
    ['POST', '/events/:id/chain/steps/1/result', { result: 'NO_ANSWER' }],
    ['POST', '/events/:id/close', { outcome: 'OK' }],
  ];
  const tokenlar: [string, () => string | undefined, number][] = [
    ['token yok', () => undefined, 401],
    ['FAMILY', () => idp.token({ sub: 'fam', realm: 'consumers', roles: ['FAMILY'] }), 403],
    ['ADMIN', () => op('adm', ['ADMIN']), 403],
    ['süresi dolmuş', () => idp.token({ sub: 'op-1', expInSec: -1000 }), 401],
    ['yabancı anahtar', () => idp.token({ sub: 'op-1', foreignKey: true }), 401],
    ['imzasız (alg none)', () => idp.token({ sub: 'op-1', alg: 'none' }), 401],
  ];
  it.each(tokenlar)('S-B-003: %s → her uçta red, olay değişmez', async (_ad, token, status) => {
    const id = await kuyrukta(k, 'SOS', 'pp-gizli');
    for (const [m, yol, govde] of UCLAR) {
      const r = await istek(m, yol.replace(':id', id), token(), govde);
      expect([m, yol, r.status]).toEqual([m, yol, status]);
      expect(JSON.stringify(r.body)).not.toContain('pp-gizli');
    }
    expect(await k.events.get(id)).toMatchObject({ state: 'OPERATOR_QUEUE' });
  });

  it.each(['OPERATOR', 'SUPERVISOR'])('S-B-003: %s kuyruğu görür ve üstlenir', async (rol) => {
    const id = await kuyrukta(k, 'SOS', 'pp-1');
    const t = op('kisi', [rol]);
    expect((await istek('GET', '/queue', t)).status).toBe(200);
    expect((await istek('POST', `/events/${id}/claim`, t)).status).toBe(200);
    expect((await k.events.get(id)).operatorId).toBe('kisi');
  });

  it.each([
    ['geçerli ama yok', '018f0000-0000-7000-8000-000000000000'],
    ['uuid değil', 'abc'],
    ['SQL özel karakterli', encodeURIComponent("' OR 1=1;--")],
    ['yüzde ve ters bölü', encodeURIComponent('%\\_')],
    ['çok uzun', 'a'.repeat(500)],
    ['yalnız boşluk', '%20'],
  ])('S-B-016: %s kimlikle üstlenme → 404, kuyruktaki olaya dokunulmaz', async (_ad, id) => {
    const gercek = await kuyrukta(k, 'SOS', 'pp-1');
    const r = await istek('POST', `/events/${id}/claim`, op('op-1'));
    expect([r.status, kod(r.body)]).toEqual([404, 'O-ERR-EVENT-NOT-FOUND']);
    expect((await k.events.get(gercek)).operatorId ?? null).toBeNull();
  });

  it('S-B-016: boş kimlik → 404', async () => {
    expect((await istek('POST', '/events//claim', op('op-1'))).status).toBe(404);
  });

  it('S-B-018: sahibi olmayan operatör hiçbir uçla işlem yapamaz (409); adım, kilit ve durum değişmez', async () => {
    const id = await kuyrukta(k, 'SOS', 'pp-1');
    await k.chain.claim(id, 'op-1');
    const once = await k.chain.get(id);
    const uclar: [string, string, unknown?][] = [
      ['POST', 'chain/steps/1/result', { result: 'NO_ANSWER' }],
      ['POST', 'chain/steps/1/call'],
      ['POST', 'chain/steps/1/script-read'],
      ['POST', 'chain/steps/1/reveal-number', { reason: 'CALL_FAILED' }],
      ['POST', 'escalate-112', { reason: 'SPOKE_REQUESTED' }],
      ['POST', 'close', { outcome: 'FALSE_ALARM', note: 'x' }],
      ['POST', 'heartbeat'],
      ['GET', 'person'],
      ['GET', 'script?kind=dispatch112'],
      ['POST', 'handover', { toOperatorId: null, note: 'x' }],
    ];
    for (const [m, yol, govde] of uclar) {
      const r = await istek(m, `/events/${id}/${yol}`, op('op-2'), govde);
      expect([yol, r.status, kod(r.body)]).toEqual([yol, 409, 'O-ERR-NOT-YOURS']);
    }
    const sonra = await k.chain.get(id);
    expect(sonra).toMatchObject({
      event: { state: 'OPERATOR_ASSIGNED', operatorId: 'op-1', lockUntil: once.event.lockUntil },
    });
    expect(sonra.chain).toEqual(once.chain);
    expect(await denetim(h, 'health.medical_viewed', id)).toEqual([]);
  });

  it.each([['SUPERVISOR'], ['OPERATOR,SUPERVISOR']])(
    'S-B-020: %s olayı üstlenir ve sonuca kadar yürütür',
    async (r) => {
      const id = await kuyrukta(k, 'SOS', 'pp-1');
      const t = op('amir-1', r.split(','));
      expect((await istek('POST', `/events/${id}/claim`, t)).status).toBe(200);
      const adim = await istek('POST', `/events/${id}/chain/steps/1/result`, t, {
        result: 'REACHED',
        assessment: 'OK',
      });
      expect(adim.status).toBe(200);
      expect(adim.body).toMatchObject({ event: { state: 'CONFIRMED_OK', operatorId: 'amir-1' } });
      expect((await istek('POST', `/events/${id}/close`, t, { outcome: 'OK' })).status).toBe(204);
      expect(await k.events.get(id)).toMatchObject({ state: 'CLOSED', confirmedOutcome: 'OK' });
    },
  );

  it.each([
    ['OPERATOR', 403],
    ['ADMIN', 403],
    ['SUPERVISOR', 200],
  ])('S-B-022: %s unclaim → %i', async (rol, status) => {
    const id = await kuyrukta(k, 'SOS', 'pp-1');
    await k.chain.claim(id, 'op-1');
    const r = await istek('POST', `/events/${id}/unclaim`, op(rol === 'OPERATOR' ? 'op-1' : 'baska', [rol]), {});
    expect(r.status).toBe(status);
    expect((await k.events.get(id)).state).toBe(status === 200 ? 'OPERATOR_QUEUE' : 'OPERATOR_ASSIGNED');
  });

  it('S-B-022: operatör kendi olayını gerekçeyle hemen kuyruğa bırakır (devir ucu), denetlenir, başkası alır', async () => {
    const id = await kuyrukta(k, 'SOS', 'pp-1');
    await k.chain.claim(id, 'op-1');
    expect((await istek('POST', `/events/${id}/handover`, op('op-1'), { toOperatorId: null })).status).toBe(400);
    const r = await istek('POST', `/events/${id}/handover`, op('op-1'), { toOperatorId: null, note: 'fenalaştım' });
    expect(r.status).toBe(204);
    expect((await k.events.get(id)).state).toBe('OPERATOR_QUEUE');
    expect(await denetim(h, 'event.handover', id)).toMatchObject([{ actor_id: 'op-1' }]);
    expect((await istek('POST', `/events/${id}/claim`, op('op-2'))).status).toBe(200);
  });

  it.each([
    ['gerekçe yok', {}, 200],
    ['500 karakter', { reason: 'g'.repeat(500) }, 200],
    ['501 karakter', { reason: 'g'.repeat(501) }, 400],
  ])('S-B-021: amir geri alır, %s → %i', async (_ad, govde, status) => {
    const id = await kuyrukta(k, 'SOS', 'pp-1');
    await k.chain.claim(id, 'op-1');
    const r = await istek('POST', `/events/${id}/unclaim`, op('amir', ['SUPERVISOR']), govde);
    expect(r.status).toBe(status);
    const ev = await k.events.get(id);
    expect(ev.state).toBe(status === 200 ? 'OPERATOR_QUEUE' : 'OPERATOR_ASSIGNED');
    if (status === 200)
      expect(ev.transitions.at(-1)).toMatchObject({
        actorId: 'amir',
        note: (govde as { reason?: string }).reason ?? 'amir geri aldı',
      });
  });
});

describe('canlı kuyruk (WebSocket)', () => {
  let gw: QueueGateway;
  const soketler: WebSocket[] = [];
  beforeEach(() => {
    gw = new QueueGateway(k.events, new OidcVerifier(oidcConfigFromEnv(idp.env)));
    gw.attach(server, bus);
  });
  afterEach(async () => {
    for (const s of soketler.splice(0)) s.terminate();
    await gw.close();
  });

  function istemci(token: string) {
    const ws = new WebSocket(`${base.replace('http', 'ws').replace(/\/v1$/, '')}${QUEUE_WS_PATH}`);
    soketler.push(ws);
    const gelen: { m: QueueMessage; at: number }[] = [];
    ws.on('message', (d) => gelen.push({ m: JSON.parse(d.toString()) as QueueMessage, at: Date.now() }));
    ws.on('open', () => ws.send(JSON.stringify({ type: 'auth', token })));
    const kapandi = new Promise<number>((r) => ws.on('close', (c) => r(c)));
    const bekle = async (pred: (m: QueueMessage) => boolean, ms = 5000) => {
      const son = Date.now() + ms;
      while (Date.now() < son) {
        const x = gelen.find((g) => pred(g.m));
        if (x) return x;
        await new Promise((r) => setTimeout(r, 5));
      }
      throw new Error(`mesaj gelmedi (${gelen.map((g) => g.m.type).join(',')})`);
    };
    return { ws, gelen, bekle, kapandi };
  }
  const kimlikli = (id: string) => (m: QueueMessage) =>
    m.type === 'upsert' && (m.item as { eventId: string }).eventId === id;

  it.each([1, 10])('S-B-004: yeni SOS %i istemcinin hepsine 1 sn içinde düşer', async (n) => {
    const cs = Array.from({ length: n }, (_, i) => istemci(op(`op-${i}`)));
    for (const c of cs) await c.bekle((m) => m.type === 'snapshot');
    const t0 = Date.now();
    const id = await kuyrukta(k, 'SOS', 'pp-1');
    await h.worker().drain();
    for (const c of cs) {
      const x = await c.bekle(kimlikli(id));
      expect(x.at - t0).toBeLessThan(1000);
      expect(x.m).toMatchObject({ item: { type: 'SOS', priority: 1, state: 'OPERATOR_QUEUE' } });
    }
  });

  it.each(['OPERATOR_QUEUE', 'OPERATOR_ASSIGNED'])(
    'S-B-080: %s olayına yeni alarm → konsola `alarm` alanlı upsert; tekrar sayısı satırda',
    async (durum) => {
      const id = await kuyrukta(k, 'SOS', 'pp-1');
      if (durum === 'OPERATOR_ASSIGNED') await k.chain.claim(id, 'op-1');
      await h.worker().drain();
      const c = istemci(op('op-1'));
      await c.bekle((m) => m.type === 'snapshot');
      await ac(h, 'FALL', 'pp-1');
      await h.worker().drain();
      const { m } = await c.bekle((x) => kimlikli(id)(x) && 'alarm' in x);
      expect(m).toMatchObject({ alarm: 'FALL', item: { state: durum, repeatCount: 1 } });
    },
  );

  it('S-B-080: zaten P1 olan olayda kişi yardım istedi → `alarm: HELP_ASKED` upsert', async () => {
    const id = await kuyrukta(k, 'SOS', 'pp-1');
    await k.chain.claim(id, 'op-1');
    await h.worker().drain();
    const c = istemci(op('op-1'));
    await c.bekle((m) => m.type === 'snapshot');
    k.events.useScreener({
      prepare: async () => null,
      dial: async () => undefined,
      finish: async () => true,
      abort: async () => undefined,
      hangup: async () => undefined,
    });
    await k.events.resolveScreening(id, { status: 'HELP', input: 'DTMF' });
    await h.worker().drain();
    expect((await c.bekle((x) => kimlikli(id)(x) && 'alarm' in x)).m).toMatchObject({ alarm: 'HELP_ASKED' });
  });

  it('S-B-004: aynı anda 50 olay: her biri ekrana düşer, hiçbiri kaybolmaz', async () => {
    const c = istemci(op('op-1'));
    await c.bekle((m) => m.type === 'snapshot');
    const ids = await Promise.all(Array.from({ length: 50 }, (_, i) => kuyrukta(k, 'SOS', `pp-y${i}`)));
    await h.worker().drain();
    for (const id of ids) await c.bekle(kimlikli(id));
    expect(new Set(ids).size).toBe(50);
  }, 30_000);

  it.each(['1 sn', '60 sn', '10 dk'])(
    'S-B-005: %s kopukluktan sonra yeni bağlantı güncel tam listeyi alır (aradaki yayına bağlı değil)',
    async (sure) => {
      const kapanan = await kuyrukta(k, 'SOS', 'pp-kapanan');
      const a = istemci(op('op-1'));
      await a.bekle((m) => m.type === 'snapshot');
      a.ws.close();
      await a.kapandi;
      // Kopukken: biri kapandı, yenisi geldi; yayınları kaçırıldı.
      await k.chain.claim(kapanan, 'op-2');
      await k.chain.close(kapanan, 'op-2', { outcome: 'FALSE_ALARM', note: 'yakını doğruladı' });
      const yeni = await kuyrukta(k, 'SOS', 'pp-yeni');
      await h.worker().drain();
      const geri = { '1 sn': 1, '60 sn': 60, '10 dk': 600 }[sure]!;
      await h.rows(`UPDATE event.event SET escalated_at = escalated_at - make_interval(secs => $1)`, [geri]);
      const b = istemci(op('op-1')); // aynı kişi, yeni bağlantı
      const { m } = await b.bekle((x) => x.type === 'snapshot');
      expect((m as { items: { eventId: string }[] }).items.map((i) => i.eventId)).toEqual([yeni]);
    },
  );

  it('S-B-005: süresi dolmuş token ile yeniden bağlanma → 4401, liste verilmez', async () => {
    await kuyrukta(k, 'SOS', 'pp-1');
    const c = istemci(idp.token({ sub: 'op-1', expInSec: -1000 }));
    expect(await c.kapandi).toBe(4401);
    expect(c.gelen).toEqual([]);
  });

  it('S-B-005: bağlantı sürerken token süresi dolunca 4401; yenilenen token bağlantıyı sürdürür', async () => {
    const c = istemci(idp.token({ sub: 'op-1', expInSec: 1 }));
    expect(await c.kapandi).toBe(4401);
    const d = istemci(idp.token({ sub: 'op-1', expInSec: 2 }));
    await d.bekle((m) => m.type === 'snapshot');
    d.ws.send(JSON.stringify({ type: 'auth', token: op('op-1') }));
    await new Promise((r) => setTimeout(r, 2500));
    expect(d.ws.readyState).toBe(WebSocket.OPEN);
    expect(await uyarilar(h)).toEqual([]);
  }, 10_000);
});
