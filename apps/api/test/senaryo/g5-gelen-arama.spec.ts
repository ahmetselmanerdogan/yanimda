import type { KafkaEnvelope, Signal } from '@yanimda/contracts';
import { t } from '@yanimda/messages';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { bus } from '../../src/common/bus';
import { FieldCipher } from '../../src/common/field-cipher';
import { InMemoryTimers } from '../../src/common/timers/memory-timers';
import { ChainService } from '../../src/modules/chain/chain.service';
import { loadProcedures } from '../../src/modules/chain/procedures';
import type { EventService } from '../../src/modules/event/event.service';
import { SupervisorService } from '../../src/modules/metrics/supervisor.service';
import { cpaasSignature } from '../../src/modules/telephony/cpaas';
import { FAKE_CPAAS_TOKEN, FakeProvider } from '../../src/modules/telephony/fake-cpaas';
import { InboundWebhookController } from '../../src/modules/telephony/inbound.controller';
import { InboundService } from '../../src/modules/telephony/inbound.service';
import { InboundCallbackService } from '../../src/modules/telephony/inbound-callback.service';
import { MemoryRecordingStore } from '../../src/modules/telephony/recording-store';
import { TelephonyService } from '../../src/modules/telephony/telephony.service';
import { WebPushService } from '../../src/modules/webpush/webpush.service';
import { createHarness, type Harness, sig } from '../support/harness';

/** S-B-109…116: gelen SOS aramaları (sahte CPaaS, yazılım telefonu açık). */
const ENV = {
  CPAAS_WEBHOOK_BASE: 'https://api.test',
  COUNTRY_CODE: 'TR',
  CPAAS_AGENT_NUMBER: '+902120000000',
  INBOUND_RING_SEC: '20',
  INBOUND_RETRY_SEC: '30',
};
const PERSON = 'pp-g5-gelen';
const ELDER = '+905550000005';
const DAUGHTER = '+905551110001';
const STRANGER = '+905559999999';
const SERVICE = '+908500000000';

let h: Harness;
let tel: TelephonyService;
let inbound: InboundService;
let sup: SupervisorService;
let chain: ChainService;
let events: EventService;
let callbacks: InboundCallbackService;
const cipher = new FieldCipher(`t1:${Buffer.alloc(32, 7).toString('base64')}`);

beforeAll(async () => {
  h = await createHarness();
});
beforeEach(async () => {
  await h.reset();
  const store = new MemoryRecordingStore();
  const fake = new FakeProvider({ stepMs: 1 });
  sup = new SupervisorService(h.db);
  tel = new TelephonyService(h.db, h.outbox, fake, store, ENV);
  events = h.events(new InMemoryTimers());
  chain = new ChainService(h.db, events, loadProcedures(), tel);
  inbound = new InboundService(h.db, h.outbox, tel, fake, store, ENV, undefined, events, chain, cipher);
  callbacks = new InboundCallbackService(h.db, tel, fake, store, ENV, cipher);
  await tel.setContacts(PERSON, [
    { role: 'ELDER', phone: ELDER },
    { role: 'CONTACT', phone: DAUGHTER },
  ]);
});
afterAll(async () => {
  await h.close();
});

const ago = (sec: number) => new Date(Date.now() - sec * 1000);
async function operator(sub: string, status: 'AVAILABLE' | 'BREAK' | 'OFFLINE', idleSec: number, seenAt = new Date()) {
  await sup.seen(sub, `Ad ${sub}`, 'OPERATOR', seenAt);
  await sup.setStatus(sub, status, 'amir', ago(idleSec));
}
let n = 0;
const ring = (from: string, sid = `CAg5${n++}`) =>
  inbound.webhook('call', undefined, { CallSid: sid, From: from, To: SERVICE, CallStatus: 'ringing' });
const target = (twiml: string) => /<Identity>([^<]+)<\/Identity>/.exec(twiml)?.[1] ?? null;
const idOf = (twiml: string) => /call=([0-9a-f-]{36})/.exec(twiml)?.[1] ?? '';
const rowOf = async (id: string) =>
  (await h.rows<Record<string, unknown>>('SELECT * FROM telephony.inbound_call WHERE id = $1', [id]))[0]!;
const eventsOf = () =>
  h.rows<Record<string, unknown>>(
    'SELECT id, type, state, priority, operator_id, notes FROM event.event WHERE protected_person_id = $1 ORDER BY created_at',
    [PERSON],
  );
const alertsOf = (code: string) =>
  h.rows<{ event_id: string }>('SELECT event_id FROM event.supervisor_alert WHERE code = $1', [code]);
const auditOf = (id: string) =>
  h.rows<{ action: string; data: Record<string, unknown> }>(
    "SELECT action, data FROM audit.log WHERE data->>'inboundId' = $1 OR entity_id = $1 ORDER BY id",
    [id],
  );
async function sosEvent(claimedBy?: string): Promise<string> {
  await bus.deliver<Signal>('signal.received', {
    payload: sig('SOS', { protectedPersonId: PERSON }),
  } as unknown as KafkaEnvelope<Signal>);
  const id = (await eventsOf())[0]!.id as string;
  if (claimedBy) await chain.claim(id, claimedBy);
  return id;
}
/** Operatörü süren bir giden aramayla meşgul eder. */
const busy = (eventId: string, op: string) =>
  h.rows(
    `INSERT INTO telephony.call (id, event_id, step_n, operator_id, provider, status)
     VALUES (gen_random_uuid(), $1, 1, $2, 'fake', 'in-progress')`,
    [eventId, op],
  );

describe('S-B-109 açık olayı olan kişi arar', () => {
  it.each([
    ['AVAILABLE', false, 'op_b'],
    ['BREAK', false, 'op_b'],
    ['OFFLINE', false, 'op_a'],
    ['AVAILABLE', true, 'op_a'],
  ] as const)('S-B-109: olayın operatörü %s, başka aramada=%s → %s çalar', async (status, inCall, first) => {
    await operator('op-a', 'AVAILABLE', 600);
    await operator('op-b', status, 60);
    const ev = await sosEvent('op-b');
    if (inCall) await busy(ev, 'op-b');
    const twiml = await ring(ELDER);
    expect(target(twiml)).toBe(first);
    expect(twiml).toContain(`<Parameter name="eventId" value="${ev}"/>`);
    // Kayıt anonsu bağlantıdan önce okunur.
    expect(twiml.indexOf(t('V-CALL-RECORDED'))).toBeGreaterThan(0);
    expect(twiml.indexOf(t('V-CALL-RECORDED'))).toBeLessThan(twiml.indexOf('<Dial'));
    expect(await eventsOf()).toHaveLength(1);
  });

  it.each([
    ['+905550000005'],
    ['05550000005'],
    ['905550000005'],
    ['0 555 000 00 05'],
    ['sip:05550000005@yanimda.sip.twilio.com'],
    ['sip:+905550000005@sip.operator.example;user=phone'],
  ])('S-B-109: arayan biçimi "%s" kişiyle eşleşir; numara satırda ve denetimde yok', async (from) => {
    await operator('op-b', 'AVAILABLE', 60);
    const ev = await sosEvent('op-b');
    const id = idOf(await ring(from));
    const row = await rowOf(id);
    expect(row).toMatchObject({ event_id: ev, protected_person_id: PERSON, caller_role: 'ELDER' });
    const audit = await auditOf(id);
    expect(audit.find((a) => a.action === 'telephony.inbound.received')!.data).toMatchObject({
      matched: true,
      event: true,
    });
    expect(JSON.stringify([row, audit])).not.toContain('5550000005');
  });

  it('S-B-109: operatör 20 sn açmazsa sıradaki müsait operatör çalar', async () => {
    await operator('op-a', 'AVAILABLE', 600);
    await operator('op-b', 'AVAILABLE', 60);
    await sosEvent('op-b');
    const first = await ring(ELDER);
    expect(first).toContain('timeout="20"');
    const next = await inbound.webhook('dial', idOf(first), { DialCallStatus: 'no-answer' });
    expect(target(next)).toBe('op_a');
  });
});

describe('S-B-110 kişiyle eşleşmeyen arayan', () => {
  it.each([
    ['kayıtsız', '+905550000000', null],
    ['gizli', 'anonymous', null],
    ['boş', '', null],
    ['yurt dışı', '+4915112345678', null],
    ['yakın, açık olay yok', DAUGHTER, PERSON],
  ])('S-B-110: %s → en uzun boştaki, cevapsızsa sıradaki; olay açılmaz', async (_n, from, person) => {
    await operator('op-a', 'AVAILABLE', 600);
    await operator('op-b', 'AVAILABLE', 1200);
    await operator('op-mola', 'BREAK', 9000);
    await operator('op-kopuk', 'AVAILABLE', 9000, ago(300));
    await sup.seen('sup-1', 'Amir', 'SUPERVISOR');
    const first = await ring(from);
    const id = idOf(first);
    expect(target(first)).toBe('op_b');
    expect(await rowOf(id)).toMatchObject({ event_id: null, protected_person_id: person, status: 'ringing' });
    expect(target(await inbound.webhook('dial', id, { DialCallStatus: 'no-answer' }))).toBe('op_a');
    // İkisi de denendi: 30 sn dolmadan aynı operatör yeniden çalmaz.
    expect(await inbound.webhook('dial', id, { DialCallStatus: 'busy' })).toContain('<Enqueue');
    expect(await eventsOf()).toEqual([]);
  });

  it.each([
    [29, false],
    [31, true],
  ])('S-B-110: denenen operatör %s sn sonra yeniden denenir mi → %s', async (sec, again) => {
    await operator('op-a', 'AVAILABLE', 600);
    const now = new Date();
    const id = idOf(await ring(STRANGER));
    await inbound.webhook('dial', id, { DialCallStatus: 'no-answer' }, now);
    const at = new Date(now.getTime() + sec * 1000);
    await sup.seen('op-a', null, 'OPERATOR', at);
    expect((await inbound.webhook('wait', id, {}, at)).includes('<Leave/>')).toBe(again);
  });
});

describe('S-B-111 müsait operatör yok', () => {
  it.each([
    [10, false],
    [120, true],
    [600, true],
  ])('S-B-111: %s sn bekleyen kayıtlı kişi, sonra operatör çıkar → <Leave/> ve ona <Dial>', async (sec, long) => {
    const first = await ring(ELDER);
    const id = idOf(first);
    expect(first).toContain('<Enqueue');
    expect(await rowOf(id)).toMatchObject({ status: 'queued' });
    const at = new Date(Date.now() + sec * 1000);
    const hold = await inbound.webhook('wait', id, {}, at);
    expect(hold.replaceAll('&apos;', "'")).toContain(t(long ? 'V-INBOUND-112' : 'V-INBOUND-WAIT'));
    expect(hold).toMatch(/<Pause length="\d+"\/>/);
    expect(hold).not.toContain('<Leave/>');
    await sup.seen('op-a', 'Ad', 'OPERATOR', at);
    await sup.setStatus('op-a', 'AVAILABLE', 'amir', at);
    expect(await inbound.webhook('wait', id, {}, at)).toContain('<Leave/>');
    const dial = await inbound.webhook('leave', id, { QueueResult: 'leave' }, at);
    expect(target(dial)).toBe('op_a');
    expect(await rowOf(id)).toMatchObject({ status: 'ringing', operator_id: 'op-a' });
  });

  it.each([[2], [5]])(
    'S-B-111: %s arama kuyrukta, tek operatör müsait olur → yalnız biri bağlanır, diğerleri bekler',
    async (count) => {
      const ids: string[] = [];
      for (let i = 0; i < count; i++) ids.push(idOf(await ring(`+90555999000${i}`)));
      const before = (await sup.dashboard(new Date(Date.now() + 5000))).inbound;
      expect(before).toMatchObject({ queued: count });
      expect(before.oldestQueuedSec).toBeGreaterThanOrEqual(5);
      await operator('op-a', 'AVAILABLE', 10);
      const out = await Promise.all(ids.map((id) => inbound.webhook('leave', id, { QueueResult: 'leave' })));
      expect(out.filter((x) => target(x) === 'op_a')).toHaveLength(1);
      expect(out.filter((x) => x.includes('<Enqueue'))).toHaveLength(count - 1);
      expect((await sup.dashboard()).inbound).toMatchObject({ queued: count - 1, ringing: 1 });
    },
  );
});

describe('S-B-112 arayan beklerken kapatır', () => {
  const hangUp = (sid: string, sec: number) =>
    inbound.webhook('status', undefined, { CallSid: sid, CallStatus: 'completed' }, new Date(Date.now() + sec * 1000));

  // T-102 (kurul): kayıtlı kişinin araması olay açar; kapatsa da SOS P1 kuyrukta kalır.
  it.each([[5], [40], [300]])('S-B-112: kayıtlı kişi, olay yok, %s sn → SOS P1 kuyrukta kalır, notlu', async (sec) => {
    const id = idOf(await ring(ELDER, 'CA4'));
    await hangUp('CA4', sec);
    expect(await rowOf(id)).toMatchObject({ status: 'abandoned', caller_enc: null });
    expect(await eventsOf()).toMatchObject([
      { type: 'SOS', priority: 1, state: 'OPERATOR_QUEUE', notes: [{ code: 'O-NOTE-INBOUND-LOST' }] },
    ]);
    expect((await events.queue())[0]).toMatchObject({ priority: 1 });
    expect((await auditOf(id)).map((a) => a.action)).toContain('telephony.inbound.abandoned');
  });

  it.each([[5], [40], [300]])('S-B-112: kayıtlı kişi, açık olay operatörde, %s sn → aynı olaya not', async (sec) => {
    const ev = await sosEvent('op-x');
    const id = idOf(await ring(ELDER, 'CA4'));
    await hangUp('CA4', sec);
    expect(await rowOf(id)).toMatchObject({ status: 'abandoned', event_id: ev });
    expect(await eventsOf()).toMatchObject([
      { id: ev, operator_id: 'op-x', priority: 1, notes: [{ code: 'O-NOTE-INBOUND-LOST' }] },
    ]);
  });

  it.each([[5], [40], [300]])('S-B-112: kayıtsız, %s sn → cevapsızlar listesinde, olay yok', async (sec) => {
    const id = idOf(await ring(STRANGER, 'CA4'));
    await hangUp('CA4', sec);
    expect(await rowOf(id)).toMatchObject({ status: 'abandoned' });
    const { items } = await callbacks.missed();
    expect(items).toMatchObject([{ id }]);
    expect(items[0]!.waitedSec).toBeGreaterThanOrEqual(sec - 1);
    expect(items[0]!.waitedSec).toBeLessThanOrEqual(sec + 5);
    expect(await h.rows('SELECT id FROM event.event')).toEqual([]);
  });
});

describe('S-B-114 yinelenen ve eşzamanlı aramalar', () => {
  it('S-B-114: aynı CallSid sırayla iki kez → tek satır, aynı operatör, tek olay', async () => {
    await operator('op-a', 'AVAILABLE', 600);
    await operator('op-b', 'AVAILABLE', 300);
    const x = await ring(ELDER, 'CA5');
    const y = await ring(ELDER, 'CA5');
    expect([idOf(y), target(y)]).toEqual([idOf(x), target(x)]);
    expect(await h.rows('SELECT id FROM telephony.inbound_call')).toHaveLength(1);
    expect(await eventsOf()).toHaveLength(1);
  });

  it('S-B-114: aynı CallSid aynı anda iki kez → tek satır, tek olay', async () => {
    await operator('op-a', 'AVAILABLE', 600);
    await operator('op-b', 'AVAILABLE', 300);
    const [x, y] = await Promise.all([ring(ELDER, 'CA5'), ring(ELDER, 'CA5')]);
    expect(idOf(y)).toBe(idOf(x));
    expect(await h.rows('SELECT id FROM telephony.inbound_call')).toHaveLength(1);
    expect(await eventsOf()).toHaveLength(1);
  });

  it('S-B-114: ilk teslim yönlendirirken gelen tekrar aynı operatörü çaldırmalı', async () => {
    await operator('op-a', 'AVAILABLE', 600);
    await operator('op-b', 'AVAILABLE', 300);
    const [x, y] = await Promise.all([ring(ELDER, 'CA5'), ring(ELDER, 'CA5')]);
    expect(target(y)).toBe(target(x));
    const [r] = await h.rows<{ attempts: unknown[] }>('SELECT attempts FROM telephony.inbound_call');
    expect(r!.attempts).toHaveLength(1);
  });

  it('S-B-114: operatör açmayınca sıradaki operatör yine çalar; aynı anda iki kez gelen sonuç denemeyi ezmez', async () => {
    await operator('op-a', 'AVAILABLE', 600);
    await operator('op-b', 'AVAILABLE', 300);
    const id = idOf(await ring(ELDER, 'CA6'))!;
    const dial = () => inbound.webhook('dial', id, { CallSid: 'CA6', DialCallStatus: 'no-answer' });
    const [x, y] = await Promise.all([dial(), dial()]);
    expect([target(x), target(y)]).toEqual(['op_b', 'op_b']);
    const [r] = await h.rows<{ attempts: { op: string; result: string }[] }>(
      'SELECT attempts FROM telephony.inbound_call',
    );
    expect(r!.attempts.map((a) => [a.op, a.result])).toEqual([
      ['op-a', 'no-answer'],
      ['op-b', 'ringing'],
    ]);
  });

  it.each([[2], [5], [20]])(
    'S-B-114: eşzamanlı %s arama, o kadar operatör → her biri farklı operatöre',
    async (count) => {
      for (let i = 0; i < count; i++) await operator(`op-${i}`, 'AVAILABLE', 600 + i);
      const out = await Promise.all(
        Array.from({ length: count }, (_, i) => ring(`+9055599900${String(i).padStart(2, '0')}`, `CAx${i}`)),
      );
      expect(new Set(out.map(target)).size).toBe(count);
      expect(out.every((x) => target(x))).toBe(true);
    },
  );

  it('S-B-114: 5 arama, 2 operatör → 2 çalar, 3 kuyrukta; kimse kaybolmaz', async () => {
    await operator('op-a', 'AVAILABLE', 600);
    await operator('op-b', 'AVAILABLE', 300);
    const out = await Promise.all(Array.from({ length: 5 }, (_, i) => ring(`+90555999001${i}`, `CAy${i}`)));
    expect(new Set(out.map(target).filter(Boolean))).toEqual(new Set(['op_a', 'op_b']));
    expect(out.filter((x) => x.includes('<Enqueue'))).toHaveLength(3);
    expect((await sup.dashboard()).inbound).toMatchObject({ queued: 3, ringing: 2 });
  });
});

describe('S-B-115 imza', () => {
  const send = (kind: string, q: string | undefined, body: Record<string, string>, signature?: string) => {
    const path = `/v1/webhooks/cpaas-inbound/${kind}${q ? `?call=${q}` : ''}`;
    return new InboundWebhookController(inbound, tel, callbacks)
      .webhook(kind, q as string, body, signature, { originalUrl: path }, { setHeader: () => undefined })
      .then(
        () => 200,
        (e: { status?: number }) => e.status,
      );
  };
  const body = { CallSid: 'CAimza', From: ELDER, To: SERVICE };
  const sign = (kind: string, b: Record<string, string>, q?: string, key = FAKE_CPAAS_TOKEN) =>
    cpaasSignature(key, `https://api.test/v1/webhooks/cpaas-inbound/${kind}${q ? `?call=${q}` : ''}`, b);

  it.each([
    ['yok', undefined, body],
    ['boş', '', body],
    ['yanlış anahtar', sign('call', body, undefined, 'baska-anahtar'), body],
    ['gövde değiştirilmiş', sign('call', body), { ...body, From: DAUGHTER }],
    ['alan eklenmiş', sign('call', body), { ...body, Ek: '1' }],
    ['başka yolun imzası', sign('status', body), body],
  ])('S-B-115: imza %s → 403; arama ve olay kaydı yok', async (_n, signature, b) => {
    expect(await send('call', undefined, b, signature)).toBe(403);
    expect(await h.rows('SELECT id FROM telephony.inbound_call')).toEqual([]);
    expect(await eventsOf()).toEqual([]);
  });

  it('S-B-115: bilinmeyen tür 404; dial türünde call uuid değil 404; doğru imza 200', async () => {
    expect(await send('xyz', undefined, body, sign('xyz', body))).toBe(404);
    expect(await send('dial', 'abc', {}, sign('dial', {}, 'abc'))).toBe(404);
    expect(await send('dial', undefined, {}, sign('dial', {}))).toBe(404);
    expect(await send('call', undefined, body, sign('call', body))).toBe(200);
    expect(await h.rows('SELECT id FROM telephony.inbound_call')).toHaveLength(1);
  });
});

describe('S-B-116 arama uzun süre kuyrukta', () => {
  // T-102 (kurul): 60 sn'yi aşan beklemede amire arama başına bir kalıcı uyarı ve acil web push.
  it.each([
    [30, 0],
    [59, 0],
    [61, 1],
    [120, 1],
    [300, 1],
  ])('S-B-116: %s sn bekleme → amir uyarısı %s, pano süreyi gösterir', async (sec, count) => {
    const sent: { urgent?: boolean; body: string }[] = [];
    const push = new WebPushService(h.db, {
      publicKey: 'k',
      send: async (_sub, payload) => void sent.push({ body: payload }),
    });
    push.subscribe(bus);
    await push.register('sup-1', ['SUPERVISOR'], { endpoint: 'https://push.test/1', keys: { p256dh: 'a', auth: 'b' } });
    const id = idOf(await ring(STRANGER));
    const t0 = ((await rowOf(id)).created_at as Date).getTime();
    // Sağlayıcı bekleme turunu yineler; uyarı turların sayısından bağımsız.
    for (const s of [sec - 10, sec, sec + 0.5]) await inbound.webhook('wait', id, {}, new Date(t0 + s * 1000));
    await h.worker().drain();
    expect(await alertsOf('O-INBOUND-WAITING')).toEqual(count ? [{ event_id: `inbound:${id}` }] : []);
    expect(sent.filter((p) => p.body.includes('O-INBOUND-WAITING'))).toHaveLength(count);
    const d = await sup.dashboard(new Date(t0 + sec * 1000));
    expect(d.inbound.queued).toBe(1);
    expect(Math.abs(d.inbound.oldestQueuedSec! - sec)).toBeLessThanOrEqual(1);
    expect(JSON.stringify([d.inbound, sent])).not.toContain('5559999999');
    push.onModuleDestroy();
  });
});
