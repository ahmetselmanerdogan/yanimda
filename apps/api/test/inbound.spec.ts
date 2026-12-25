import type { ExecutionContext } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
import type { KafkaEnvelope, Signal } from '@yanimda/contracts';
import { t } from '@yanimda/messages';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { bus } from '../src/common/bus';
import { FieldCipher } from '../src/common/field-cipher';
import { InMemoryTimers } from '../src/common/timers/memory-timers';
import { assignment } from '../src/db/schema';
import { ChainService } from '../src/modules/chain/chain.service';
import { loadProcedures } from '../src/modules/chain/procedures';
import type { EventService } from '../src/modules/event/event.service';
import { OidcGuard, ROLES_KEY } from '../src/modules/identity/oidc.guard';
import { oidcConfigFromEnv, OidcVerifier } from '../src/modules/identity/oidc-verifier';
import { SupervisorService } from '../src/modules/metrics/supervisor.service';
import { cpaasSignature } from '../src/modules/telephony/cpaas';
import { FAKE_CPAAS_TOKEN, FakeProvider } from '../src/modules/telephony/fake-cpaas';
import {
  InboundMissedController,
  InboundWebhookController,
  OperatorsController,
  TelephonyConfigController,
} from '../src/modules/telephony/inbound.controller';
import { InboundService } from '../src/modules/telephony/inbound.service';
import { InboundCallbackService } from '../src/modules/telephony/inbound-callback.service';
import { OpsController } from '../src/modules/telephony/ops.controller';
import { OpsService } from '../src/modules/telephony/ops.service';
import { MemoryRecordingStore } from '../src/modules/telephony/recording-store';
import { TelephonyService } from '../src/modules/telephony/telephony.service';
import { type FakeOidc, startFakeOidc } from './support/fake-oidc';
import { createHarness, type Harness, sig } from './support/harness';

/**
 * T-051 kalan (E-05): gelen SOS aramaları. Kabul:
 *  - olayı olan kişiden (rehberdeki saat/telefon numarası) gelen arama o olayı yürüten operatöre çalar
 *  - yoksa bağlı (90 sn içinde görülen) ve AVAILABLE operatörler, en uzun boşta kalan önce, sırayla
 *  - kimse yoksa kuyruk + bekleme anonsu (katalog V-INBOUND-WAIT); operatör müsait olunca kuyruktan ona bağlanır
 *  - operatör kendi durumunu seçer (`PUT /v1/operators/me/status`); molada olan çalmaz
 *  - arayan numara hiçbir kayıtta (satır, audit) yok; görüşme kaydı depoda
 */
const ENV = {
  CPAAS_WEBHOOK_BASE: 'https://api.test',
  COUNTRY_CODE: 'TR',
  CPAAS_AGENT_NUMBER: '+902120000000',
  INBOUND_RING_SEC: '20',
  INBOUND_RETRY_SEC: '30',
};
const PERSON = 'pp-inbound';
const WATCH = '+905550000005';
const STRANGER = '+905559999999';
const SERVICE = '+908500000000';

let h: Harness;
let fake: FakeProvider;
let store: MemoryRecordingStore;
let tel: TelephonyService;
let inbound: InboundService;
let sup: SupervisorService;
let chain: ChainService;
let events: EventService;
let callbacks: InboundCallbackService;
let ops: OpsService;
const cipher = new FieldCipher(`t1:${Buffer.alloc(32, 7).toString('base64')}`);
let idp: FakeOidc;

const make = (env: Record<string, string> = ENV) => {
  tel = new TelephonyService(h.db, h.outbox, fake, store, env);
  inbound = new InboundService(h.db, h.outbox, tel, fake, store, env, undefined, events, chain, cipher);
  callbacks = new InboundCallbackService(h.db, tel, fake, store, env, cipher);
  ops = new OpsService(h.db, events, inbound, env);
};

beforeAll(async () => {
  h = await createHarness();
  idp = await startFakeOidc();
});
beforeEach(async () => {
  await h.reset();
  store = new MemoryRecordingStore();
  fake = new FakeProvider({ stepMs: 1 });
  sup = new SupervisorService(h.db);
  tel = new TelephonyService(h.db, h.outbox, fake, store, ENV);
  events = h.events(new InMemoryTimers());
  chain = new ChainService(h.db, events, loadProcedures(), tel);
  make();
  await tel.setContacts(PERSON, [{ role: 'WATCH', phone: WATCH }]);
});
afterAll(async () => {
  await h.close();
  await idp.close();
});

const ago = (sec: number, from = new Date()) => new Date(from.getTime() - sec * 1000);

/** Operatör bağlı (WS "görüldü") ve durumu `status` (statusAt: boşta kalmaya başladığı an). */
async function operator(sub: string, status: 'AVAILABLE' | 'BREAK' | 'OFFLINE', statusAt: Date, seenAt = new Date()) {
  await sup.seen(sub, `Ad ${sub}`, 'OPERATOR', seenAt);
  await sup.setStatus(sub, status, 'amir', statusAt);
}

const ring = (from: string, sid = `CA${Math.random().toString(16).slice(2)}`) =>
  inbound.webhook('call', undefined, { CallSid: sid, From: from, To: SERVICE, CallStatus: 'ringing' });

/** TwiML'den çalan uç: yazılım telefonu kimliği ya da masa hattı. */
const target = (twiml: string) =>
  /<Identity>([^<]+)<\/Identity>/.exec(twiml)?.[1] ?? /<Number[^>]*>([^<]+)<\/Number>/.exec(twiml)?.[1] ?? null;
const idOf = (twiml: string) => /call=([0-9a-f-]{36})/.exec(twiml)?.[1] ?? '';
const rowOf = async (id: string) =>
  (await h.rows<Record<string, unknown>>('SELECT * FROM telephony.inbound_call WHERE id = $1', [id]))[0]!;

async function openEvent(claimedBy?: string): Promise<string> {
  await bus.deliver<Signal>('signal.received', {
    payload: sig('SOS', { protectedPersonId: PERSON }),
  } as unknown as KafkaEnvelope<Signal>);
  const [{ id }] = await h.rows<{ id: string }>('SELECT id FROM event.event WHERE protected_person_id = $1', [PERSON]);
  if (claimedBy) await chain.claim(id, claimedBy);
  return id;
}

describe('gelen SOS araması: yönlendirme', () => {
  it('kayıtsız numara: en uzun boşta kalan müsait operatör çalar, cevapsızsa sıradaki; molada, bağlı değil, amir ve aramada olan atlanır', async () => {
    const now = new Date();
    await operator('op-a', 'AVAILABLE', ago(600, now));
    await operator('op-b', 'AVAILABLE', ago(300, now));
    await operator('op-c', 'BREAK', ago(900, now));
    await operator('op-d', 'AVAILABLE', ago(1200, now), ago(300, now)); // 5 dk önce görüldü: bağlı değil
    await sup.seen('sup-1', 'Amir', 'SUPERVISOR', now);
    await operator('op-e', 'AVAILABLE', ago(1800, now));
    const ev = await openEvent();
    // op-e giden bir aramada (köprü sürüyor): çalmaz.
    await h.rows(
      `INSERT INTO telephony.call (id, event_id, step_n, operator_id, provider, status)
       VALUES (gen_random_uuid(), $1, 1, 'op-e', 'fake', 'in-progress')`,
      [ev],
    );

    const first = await ring(STRANGER);
    expect(first).toContain(t('V-CALL-RECORDED'));
    expect(target(first)).toBe('op_a');
    expect(first).toContain('timeout="20"');
    expect(first).toContain('record="record-from-answer-dual"');
    const id = idOf(first);
    expect(first).toContain(`<Parameter name="inboundId" value="${id}"/>`);
    expect(await rowOf(id)).toMatchObject({ status: 'ringing', operator_id: 'op-a', event_id: null });

    const second = await inbound.webhook('dial', id, { DialCallStatus: 'no-answer' });
    expect(target(second)).toBe('op_b');
    expect(second).not.toContain(t('V-CALL-RECORDED')); // anons yalnız başta

    const third = await inbound.webhook('dial', id, { DialCallStatus: 'busy' });
    expect(third).toContain('<Enqueue');
    const row = await rowOf(id);
    expect(row.status).toBe('queued');
    expect((row.attempts as { op: string; result: string }[]).map((a) => [a.op, a.result])).toEqual([
      ['op-a', 'no-answer'],
      ['op-b', 'busy'],
    ]);
  });

  it('olayı olan kişiden: olayı yürüten operatöre (molada olsa bile); cevapsızsa müsaitlere', async () => {
    const now = new Date();
    await operator('op-x', 'BREAK', ago(60, now));
    await operator('op-a', 'AVAILABLE', ago(600, now));
    const ev = await openEvent('op-x');

    const first = await ring(WATCH);
    const id = idOf(first);
    expect(target(first)).toBe('op_x');
    expect(first).toContain(`<Parameter name="eventId" value="${ev}"/>`);
    expect(await rowOf(id)).toMatchObject({ event_id: ev, protected_person_id: PERSON });

    const next = await inbound.webhook('dial', id, { DialCallStatus: 'no-answer' });
    expect(target(next)).toBe('op_a');
  });

  it('asılı giden arama (eski queued / en uzun süreyi aşan in-progress) operatörü meşgul göstermez', async () => {
    const now = new Date();
    await operator('op-a', 'AVAILABLE', ago(600, now));
    const ev = await openEvent();
    const insert = (status: string, updatedSecAgo: number, createdSecAgo: number) =>
      h.rows(
        `INSERT INTO telephony.call (id, event_id, step_n, operator_id, provider, status, created_at, updated_at)
         VALUES (gen_random_uuid(), $1, 1, 'op-a', 'fake', $2,
                 now() - make_interval(secs => $4), now() - make_interval(secs => $3))`,
        [ev, status, updatedSecAgo, createdSecAgo],
      );
    // Taze queued: meşgul → kuyruk.
    await insert('queued', 10, 10);
    expect(await ring(STRANGER)).toContain('<Enqueue');
    await h.rows('DELETE FROM telephony.call');
    await h.rows('DELETE FROM telephony.inbound_call');
    // 10 dk önce queued kalmış (arama öncesi çökme) ve 3 saatlik in-progress (webhook gelmedi): meşgul değil.
    await insert('queued', 600, 600);
    await insert('in-progress', 3000, 3 * 3600);
    expect(target(await ring(STRANGER))).toBe('op_a');
  });

  it('SIP trunk biçimindeki arayan (ulusal biçim, sip: URI) da eşleşir', async () => {
    await operator('op-x', 'AVAILABLE', ago(60));
    const ev = await openEvent('op-x');
    const twiml = await ring('sip:05550000005@yanimda.sip.twilio.com');
    expect(await rowOf(idOf(twiml))).toMatchObject({ event_id: ev });
  });

  it('kimse yoksa kuyruk + bekleme anonsu; operatör müsait olunca kuyruktan çıkarılıp ona bağlanır', async () => {
    const first = await ring(STRANGER);
    const id = idOf(first);
    expect(first).toContain('<Enqueue');
    expect(first).toContain(`waitUrl="https://api.test/v1/webhooks/cpaas-inbound/wait?call=${id}"`);
    expect(first).toContain(`action="https://api.test/v1/webhooks/cpaas-inbound/leave?call=${id}"`);
    expect((await rowOf(id)).queued_at).not.toBeNull();

    const hold = await inbound.webhook('wait', id, { QueuePosition: '1', QueueTime: '5' });
    expect(hold).toContain(t('V-INBOUND-WAIT'));
    expect(hold).toMatch(/<Pause length="\d+"\/>/);
    expect(hold).not.toContain('<Leave/>');

    // Operatör kendi durumunu "Müsait" yapar (konsol üst barı).
    await sup.seen('op-a', 'Ayşe', 'OPERATOR');
    await sup.setStatus('op-a', 'BREAK', 'amir');
    const ops = new OperatorsController(sup, inbound);
    expect(await inbound.webhook('wait', id, {})).not.toContain('<Leave/>');
    await ops.setMine({ status: 'AVAILABLE' }, req('op-a'));
    expect(await inbound.webhook('wait', id, {})).toContain('<Leave/>');

    const dial = await inbound.webhook('leave', id, { QueueResult: 'leave', QueueTime: '12' });
    expect(target(dial)).toBe('op_a');
  });

  it('cevapsız operatör INBOUND_RETRY_SEC sonra yeniden denenir', async () => {
    const now = new Date();
    await operator('op-a', 'AVAILABLE', ago(600, now));
    const id = idOf(await ring(STRANGER));
    expect(await inbound.webhook('dial', id, { DialCallStatus: 'no-answer' }, now)).toContain('<Enqueue');
    await sup.seen('op-a', null, 'OPERATOR', new Date(now.getTime() + 20_000));
    expect(await inbound.webhook('wait', id, {}, new Date(now.getTime() + 20_000))).not.toContain('<Leave/>');
    await sup.seen('op-a', null, 'OPERATOR', new Date(now.getTime() + 31_000));
    expect(await inbound.webhook('wait', id, {}, new Date(now.getTime() + 31_000))).toContain('<Leave/>');
  });

  it('cevaplandı: bağlı → bitti (süre), kayıt depoda ve sağlayıcıdan silinir; numara hiçbir kayıtta yok', async () => {
    await operator('op-a', 'AVAILABLE', ago(600));
    const id = idOf(await ring(STRANGER));
    await inbound.webhook('agent', id, { CallSid: 'CAchild', CallStatus: 'in-progress' });
    expect(await rowOf(id)).toMatchObject({ status: 'connected', operator_id: 'op-a' });
    expect((await rowOf(id)).answered_at).not.toBeNull();

    // Bağlıyken başka gelen arama op-a'yı çaldırmaz.
    expect(await ring(STRANGER)).toContain('<Enqueue');

    const end = await inbound.webhook('dial', id, { DialCallStatus: 'completed', DialCallDuration: '42' });
    expect(end).toContain('<Hangup/>');
    expect(await rowOf(id)).toMatchObject({ status: 'completed', duration_sec: 42 });

    fake.recordings.set('RE1', Buffer.from('FAKE-MP3'));
    await inbound.webhook('recording', id, { RecordingSid: 'RE1', RecordingStatus: 'completed' });
    expect(store.objects.has(`recordings/tr/inbound/${id}.mp3`)).toBe(true);
    expect(fake.deleted).toContain('RE1');
    expect(await rowOf(id)).toMatchObject({ recording_ref: `recordings/tr/inbound/${id}.mp3` });

    const audit = await h.rows<{ action: string }>(
      `SELECT action, data FROM audit.log WHERE data->>'inboundId' = $1 ORDER BY id`,
      [id],
    );
    expect(audit.map((a) => a.action)).toEqual(
      expect.arrayContaining([
        'telephony.inbound.received',
        'telephony.inbound.ringing',
        'telephony.inbound.answered',
        'telephony.inbound.ended',
        'telephony.recording.stored',
      ]),
    );
    const dump = JSON.stringify([audit, await h.rows('SELECT * FROM telephony.inbound_call')]);
    expect(dump).not.toContain('5559999999');
  });

  it('kuyrukta arayan kapatırsa abandoned (numara düzeyi durum geri çağrısı CallSid ile)', async () => {
    const id = idOf(await ring(STRANGER, 'CAgone'));
    await inbound.webhook('status', undefined, { CallSid: 'CAgone', CallStatus: 'completed', CallDuration: '30' });
    const row = await rowOf(id);
    expect(row.status).toBe('abandoned');
    expect(row.ended_at).not.toBeNull();
    // Kuyruktan sağlayıcının "hangup" sonucu da aynı yere varır; bitmiş aramada bekleme döngüsü kapatır.
    expect(await inbound.webhook('leave', id, { QueueResult: 'hangup' })).toContain('<Hangup/>');
    expect(await inbound.webhook('wait', id, {})).toContain('<Hangup/>');
  });

  it('aynı CallSid tekrar gelirse yeni kayıt açılmaz; eşzamanlı iki arama farklı operatörlere düşer', async () => {
    await operator('op-a', 'AVAILABLE', ago(600));
    await operator('op-b', 'AVAILABLE', ago(300));
    const [x, y] = await Promise.all([ring(STRANGER, 'CA1'), ring(STRANGER, 'CA2')]);
    expect(new Set([target(x), target(y)])).toEqual(new Set(['op_a', 'op_b']));
    const again = await ring(STRANGER, 'CA1');
    expect(idOf(again)).toBe(idOf(x));
    expect(await h.rows('SELECT id FROM telephony.inbound_call')).toHaveLength(2);
  });

  it('masa hattı modu (yazılım telefonu kapalı): masa hattı çalar; cevapsızsa kuyruk', async () => {
    make({ ...ENV, CPAAS_SOFTPHONE: 'off' });
    const twiml = await ring(STRANGER);
    expect(target(twiml)).toBe('+902120000000');
    expect(await inbound.webhook('dial', idOf(twiml), { DialCallStatus: 'no-answer' })).toContain('<Enqueue');
  });
});

const req = (sub: string, roles = ['OPERATOR']) => ({ headers: {}, user: { sub, roles } }) as never;
const status = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'ok';
  } catch (e) {
    return (e as { status?: number }).status ?? (e as Error).message;
  }
};

const code = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'ok';
  } catch (e) {
    return (e as { response?: { code?: string } }).response?.code ?? (e as Error).message;
  }
};

describe('operatörün kendi durumu (PUT /v1/operators/me/status)', () => {
  it('AVAILABLE ve BREAK seçilir (audit); OFFLINE ve geçersiz 400; GET kendi durumunu döner', async () => {
    const ops = new OperatorsController(sup, inbound);
    await operator('op-2', 'AVAILABLE', ago(60));
    expect(await ops.mine(req('op-1'))).toMatchObject({ subject: 'op-1', status: 'AVAILABLE' });
    expect(await ops.setMine({ status: 'BREAK' }, req('op-1'))).toMatchObject({ subject: 'op-1', status: 'BREAK' });
    expect(await ops.mine(req('op-1'))).toMatchObject({ status: 'BREAK' });
    expect(await status(ops.setMine({ status: 'OFFLINE' }, req('op-1')))).toBe(400);
    expect(await status(ops.setMine({ status: 'x' }, req('op-1')))).toBe(400);
    const audit = await h.rows<{ actor_id: string; data: { status: string } }>(
      `SELECT actor_id, data FROM audit.log WHERE action = 'operator.status' AND entity_id = 'op-1'`,
    );
    expect(audit).toEqual([expect.objectContaining({ actor_id: 'op-1', data: { status: 'BREAK' } })]);
  });

  it('iki operatörden biri molaya çıkar, sonuncusu 409 alır; aynı anda basarlarsa biri kalır; amir yine değiştirir', async () => {
    const ctl = new OperatorsController(sup, inbound);
    await operator('op-1', 'AVAILABLE', ago(60));
    await operator('op-2', 'AVAILABLE', ago(60));
    await operator('op-bagsiz', 'AVAILABLE', ago(60), ago(300)); // bağlı değil: sayılmaz
    await sup.seen('sup-1', 'Amir', 'SUPERVISOR'); // amir çağrı almaz: sayılmaz
    const both = await Promise.all([
      code(ctl.setMine({ status: 'BREAK', reason: 'MEAL' }, req('op-1'))),
      code(ctl.setMine({ status: 'BREAK', reason: 'MEAL' }, req('op-2'))),
    ]);
    expect(both.sort()).toEqual(['O-ERR-LAST-OPERATOR', 'ok']);
    const left = (await inbound.operatorStatus('op-1')).status === 'AVAILABLE' ? 'op-1' : 'op-2';
    expect(await status(ctl.setMine({ status: 'BREAK' }, req(left)))).toBe(409);
    expect(await code(ctl.setMine({ status: 'BREAK' }, req('sup-1', ['SUPERVISOR'])))).toBe('ok');
    await sup.setStatus(left, 'BREAK', 'sup-1');
    expect(await ctl.mine(req(left))).toMatchObject({ status: 'BREAK' });
    expect(await code(ctl.setMine({ status: 'BREAK' }, req(left)))).toBe('ok'); // zaten molada
  });

  it('yerine kalacak tek operatör tekliflere yanıt vermiyorsa molaya çıkılamaz', async () => {
    const ctl = new OperatorsController(sup, inbound);
    await operator('op-1', 'AVAILABLE', ago(600));
    await operator('op-2', 'AVAILABLE', ago(600));
    for (const s of [120, 60])
      await h.rows(
        `INSERT INTO event.assignment (event_id, operator_id, offered_at, expires_at, outcome, decided_at)
         VALUES (gen_random_uuid(), 'op-2', $1, $1, 'MISSED', $1)`,
        [ago(s)],
      );
    expect(await code(ctl.setMine({ status: 'BREAK' }, req('op-1')))).toBe('O-ERR-LAST-OPERATOR');
    expect(await code(ctl.setMine({ status: 'BREAK' }, req('op-2')))).toBe('ok'); // op-1 yanıt veriyor
  });

  it('notResponding: iki teklifi kaçıran müsait operatör; GET /operators/me ve pano kartı aynı; seçim yapınca kalkar', async () => {
    const ctl = new OperatorsController(sup, inbound);
    const seen = async (s: string) => {
      const card = (await sup.dashboard()).operators.find((o) => o.subject === s);
      return [(await ctl.mine(req(s))).notResponding, card?.notResponding];
    };
    const miss = (s: string, at: Date) =>
      h.rows(
        `INSERT INTO event.assignment (event_id, operator_id, offered_at, expires_at, outcome, decided_at)
         VALUES (gen_random_uuid(), $1, $2, $2, 'MISSED', $2)`,
        [s, at],
      );
    expect((await ctl.mine(req('op-yok'))).notResponding).toBe(false); // kayıt yok
    await operator('op-1', 'AVAILABLE', ago(600));
    await operator('op-2', 'AVAILABLE', ago(600));
    await operator('op-uzak', 'AVAILABLE', ago(600), ago(300)); // neden bağlantı, cevapsızlık değil
    for (const s of ['op-1', 'op-uzak']) await miss(s, ago(120));
    expect(await seen('op-1')).toEqual([false, false]);
    for (const s of ['op-1', 'op-uzak']) await miss(s, ago(60));
    expect(await seen('op-1')).toEqual([true, true]);
    expect(await seen('op-2')).toEqual([false, false]);
    expect(await seen('op-uzak')).toEqual([false, false]);
    await ctl.setMine({ status: 'AVAILABLE' }, req('op-1'));
    expect(await seen('op-1')).toEqual([false, false]);
  });

  it('mola nedeni yalnız denetimde; geçersiz neden 400; elinde açık acil olay varken 409', async () => {
    const ctl = new OperatorsController(sup, inbound);
    await operator('op-n', 'AVAILABLE', ago(60));
    await operator('op-2', 'AVAILABLE', ago(60));
    expect(await status(ctl.setMine({ status: 'BREAK', reason: 'uyku' }, req('op-n')))).toBe(400);
    await openEvent('op-n');
    // Amirin ucundaki kuralla aynı (openUrgentCount): 112 yolundaki ve "iyi" teyitli olay da elindedir.
    for (const s of ['CONTACT_CHAIN', 'CONFIRMED_OK', 'CONFIRMED_EMERGENCY', 'DISPATCH']) {
      await h.rows('UPDATE event.event SET state = $1', [s]);
      expect(await code(ctl.setMine({ status: 'BREAK' }, req('op-n')))).toBe('O-ERR-OPEN-URGENT');
    }
    await h.rows("UPDATE event.event SET state = 'CLOSED'");
    await ctl.setMine({ status: 'BREAK', reason: 'TRAINING' }, req('op-n'));
    const audit = await h.rows<{ data: unknown }>(
      "SELECT data FROM audit.log WHERE action = 'operator.status' AND actor_id = 'op-n' AND entity_id = 'op-n'",
    );
    expect(audit).toEqual([{ data: { status: 'BREAK', reason: 'TRAINING' } }]);
  });

  it('OidcGuard + OPERATOR/SUPERVISOR; FAMILY 403', async () => {
    for (const c of [OperatorsController, InboundMissedController, OpsController]) {
      expect(Reflect.getMetadata(GUARDS_METADATA, c)).toContain(OidcGuard);
      expect(Reflect.getMetadata(ROLES_KEY, c)).toEqual(['OPERATOR', 'SUPERVISOR']);
    }
    const g = new OidcGuard(new OidcVerifier(oidcConfigFromEnv(idp.env)), new Reflector());
    const ctx = (token: string) =>
      ({
        switchToHttp: () => ({ getRequest: () => ({ headers: { authorization: `Bearer ${token}` } }) }),
        getHandler: () => OperatorsController.prototype.setMine,
        getClass: () => OperatorsController,
      }) as unknown as ExecutionContext;
    expect(await status(g.canActivate(ctx(idp.token({ realm: 'consumers', roles: ['FAMILY'] }))))).toBe(403);
    expect(await g.canActivate(ctx(idp.token({ roles: ['OPERATOR'] })))).toBe(true);
  });
});

describe('gelen arama webhook denetleyicisi', () => {
  const call = (
    ctl: InboundWebhookController,
    kind: string,
    params: Record<string, string>,
    q: string | undefined,
    signature?: string,
  ) => {
    const path = `/v1/webhooks/cpaas-inbound/${kind}${q ? `?call=${q}` : ''}`;
    const sigv = signature ?? cpaasSignature(FAKE_CPAAS_TOKEN, `https://api.test${path}`, params);
    const headers: Record<string, string> = {};
    return ctl.webhook(
      kind,
      q as string,
      params,
      sigv,
      { originalUrl: path },
      { setHeader: (k, v) => (headers[k] = v) },
    );
  };

  it('imzalı istek TwiML döner; imza bozuksa 403; bilinmeyen tür 404; call gereken türde uuid yoksa 404', async () => {
    const ctl = new InboundWebhookController(inbound, tel);
    const ok = await call(ctl, 'call', { CallSid: 'CAz', From: STRANGER, To: SERVICE }, undefined);
    expect(ok).toContain('<Response>');
    expect(await status(call(ctl, 'call', { CallSid: 'CAz', From: STRANGER }, undefined, 'bozuk'))).toBe(403);
    expect(await status(call(ctl, 'nope', {}, undefined))).toBe(404);
    expect(await status(call(ctl, 'wait', {}, 'abc'))).toBe(404);
  });
});

describe('telefoni yapılandırması (GET /v1/telephony/config)', () => {
  it('masa hattı ulusal biçimde, 112 kural paketinden; numara yoksa null', () => {
    const ctl = new TelephonyConfigController(inbound);
    expect(ctl.config()).toEqual({
      softphone: true,
      inbound: true,
      deskLine: '0212 000 00 00',
      emergencyNumber: '112',
    });
    make({ CPAAS_WEBHOOK_BASE: 'https://api.test', CPAAS_SOFTPHONE: 'off' });
    expect(new TelephonyConfigController(inbound).config()).toMatchObject({ softphone: false, deskLine: null });
  });
});

const NEIGHBOR = '+905550000006';
const DAUGHTER = '+905550000007';
const KEY = '+905550000008';
const eventsOf = (person = PERSON) =>
  h.rows<{ id: string; type: string; state: string; priority: number; operator_id: string | null; notes: unknown[] }>(
    'SELECT id, type, state, priority, operator_id, notes FROM event.event WHERE protected_person_id = $1 ORDER BY created_at',
    [person],
  );
const contactsOf = (person = PERSON) =>
  tel.setContacts(person, [
    { role: 'WATCH', phone: WATCH },
    { role: 'NEIGHBOR', phone: NEIGHBOR },
    { role: 'CONTACT', phone: DAUGHTER },
    { role: 'CONTACT', phone: KEY, hasKey: true },
  ]);

describe('T-102: gelen arama olay açar', () => {
  it('kişinin kendisi arar, açık olay yok → SOS P1 kuyrukta, arama bağlı; açan operatör olayı üstlenir, zincir hazır', async () => {
    await operator('op-a', 'AVAILABLE', ago(600));
    const twiml = await ring(WATCH, 'CA-elder');
    const id = idOf(twiml);
    const [ev] = await eventsOf();
    expect(ev).toMatchObject({ type: 'SOS', state: 'OPERATOR_QUEUE', priority: 1 });
    expect(twiml).toContain(`<Parameter name="eventId" value="${ev!.id}"/>`);
    expect(twiml).toContain('<Parameter name="callerRole" value="ELDER"/>');
    expect(await rowOf(id)).toMatchObject({ event_id: ev!.id, caller_role: 'ELDER', caller_enc: null });

    // Aynı CallSid webhook tekrarı ikinci olay açmaz.
    await ring(WATCH, 'CA-elder');
    expect(await eventsOf()).toHaveLength(1);

    await inbound.webhook('agent', id, { CallStatus: 'in-progress' });
    expect((await eventsOf())[0]).toMatchObject({ state: 'OPERATOR_ASSIGNED', operator_id: 'op-a' });
    expect((await chain.get(ev!.id)).chain).not.toBeNull();
    // Kişiyle konuşuldu: "iyi" kapanış gerekçe istemez.
    await chain.close(ev!.id, 'op-a', { outcome: 'OK' });
    // Görüşme sürerken olay kapandı; hat kapanınca yeni olay açılmaz.
    await inbound.webhook('dial', id, { DialCallStatus: 'completed' });
    expect(await eventsOf()).toHaveLength(1);
  });

  it('arama düşse de olay kuyrukta kalır, not düşer; 24 saatlik numara tutulmaz, cevapsızlar listesinde yok', async () => {
    const id = idOf(await ring(WATCH, 'CA-drop'));
    await inbound.webhook('status', undefined, { CallSid: 'CA-drop', CallStatus: 'completed' });
    expect((await eventsOf())[0]).toMatchObject({
      state: 'OPERATOR_QUEUE',
      notes: [{ code: 'O-NOTE-INBOUND-LOST', at: expect.any(String) }],
    });
    expect(await rowOf(id)).toMatchObject({ status: 'abandoned', caller_enc: null });
    expect((await callbacks.missed()).items).toEqual([]);
  });

  it('bekleyen düşme sorusu varken kişi ararsa soru kesilir, olay SOS önceliğinde kuyruğa düşer', async () => {
    await bus.deliver<Signal>('signal.received', {
      payload: sig('FALL', { protectedPersonId: PERSON }),
    } as unknown as KafkaEnvelope<Signal>);
    await ring(WATCH);
    expect(await eventsOf()).toMatchObject([{ type: 'FALL', state: 'OPERATOR_QUEUE', priority: 1 }]);
  });

  it('teklif edilmiş ama kabul edilmemiş olay telefonu açan operatöre geçer; yürütülen olay el değiştirmez', async () => {
    await operator('op-a', 'AVAILABLE', ago(600));
    const id = idOf(await ring(WATCH));
    const [ev] = await eventsOf();
    await events.assignAuto(ev!.id, 'op-b', async (tx) => {
      await tx.insert(assignment).values({
        eventId: ev!.id,
        operatorId: 'op-b',
        offeredAt: new Date(),
        expiresAt: new Date(Date.now() + 20_000),
      });
      return true;
    });
    await inbound.webhook('agent', id, { CallStatus: 'in-progress' });
    expect((await eventsOf())[0]).toMatchObject({ operator_id: 'op-a' });
    expect((await h.rows('SELECT outcome FROM event.assignment'))[0]).toEqual({ outcome: 'SUPERSEDED' });
    expect(await inbound.takeEvent(ev!.id, 'op-b')).toBe(false);
    expect((await eventsOf())[0]).toMatchObject({ operator_id: 'op-a' });
  });

  it('olay açılamazsa arama yine çalar; bekleme turunda yeniden denenir', async () => {
    const spy = vi.spyOn(events, 'raiseInbound').mockRejectedValue(new Error('veritabanı'));
    const twiml = await ring(WATCH);
    expect(twiml).toContain('<Enqueue');
    expect(await eventsOf()).toEqual([]);
    spy.mockRestore();
    await inbound.webhook('wait', idOf(twiml), {});
    expect(await eventsOf()).toHaveLength(1);
    expect((await rowOf(idOf(twiml))).event_id).toBe((await eventsOf())[0]!.id);
  });

  it('operatördeki geri arama olayı: kişi arar, bağlanamaz → olay SOS olur', async () => {
    await bus.deliver<Signal>('signal.received', {
      payload: sig('CALLBACK_REQUEST', { protectedPersonId: PERSON }),
    } as unknown as KafkaEnvelope<Signal>);
    const [ev] = await eventsOf();
    await chain.claim(ev!.id, 'op-x');
    await ring(WATCH, 'CA-cb');
    expect((await eventsOf())[0]).toMatchObject({ type: 'CALLBACK' });
    await inbound.webhook('status', undefined, { CallSid: 'CA-cb', CallStatus: 'completed' });
    expect(await eventsOf()).toMatchObject([{ id: ev!.id, type: 'SOS', priority: 1, operator_id: 'op-x' }]);
  });

  it('saatin kendi hattı (cihaz sesli numarası) da kişinin kendisidir', async () => {
    const person = '00000000-0000-4000-8000-0000000000b1';
    await h.rows(
      "INSERT INTO profile.protected_person (id, display_name, timezone) VALUES ($1, 'A B', 'Europe/Istanbul')",
      [person],
    );
    await h.rows(
      `INSERT INTO device.device (id, protected_person_id, kind, model, voice_number)
       VALUES (gen_random_uuid(), $1, 'WATCH', 'test', '+905550000077')`,
      [person],
    );
    await ring('+905550000077');
    expect(await eventsOf(person)).toHaveLength(1);
  });

  it.each([
    ['yakın', DAUGHTER, 'CONTACT'],
    ['komşu', NEIGHBOR, 'NEIGHBOR'],
    ['anahtar sahibi', KEY, 'KEY_HOLDER'],
  ])(
    '%s araması açık olaya bağlanır ve önce olayın operatörüne çalar; açık olay yoksa olay açılmaz',
    async (_n, from, role) => {
      await contactsOf();
      await operator('op-x', 'BREAK', ago(60));
      await operator('op-a', 'AVAILABLE', ago(600));
      const none = await ring(from);
      expect(await rowOf(idOf(none))).toMatchObject({ event_id: null, caller_role: role, protected_person_id: PERSON });
      expect(await eventsOf()).toEqual([]);
      await h.rows('DELETE FROM telephony.inbound_call');

      const ev = await openEvent('op-x');
      const twiml = await ring(from, 'CA-near');
      expect(target(twiml)).toBe('op_x');
      expect(await rowOf(idOf(twiml))).toMatchObject({ event_id: ev, caller_role: role });
      await inbound.webhook('status', undefined, { CallSid: 'CA-near', CallStatus: 'completed' });
      expect((await eventsOf())[0]!.notes).toEqual([{ code: 'O-NOTE-CONTACT-LOST', at: expect.any(String) }]);
    },
  );

  it('eşinin yakını da olan kişi kendisi için arar: eşinin sıradan olayı çağrıyı yutmaz, P1 olayı varsa ona bağlanır', async () => {
    const SPOUSE = 'pp-spouse';
    await tel.setContacts(SPOUSE, [{ role: 'CONTACT', phone: WATCH }]);
    await events.raiseCallback(SPOUSE, 'c1', 'x');
    await ring(WATCH, 'CA-own');
    expect(await eventsOf()).toMatchObject([{ type: 'SOS' }]);
    await h.rows('DELETE FROM telephony.inbound_call');
    await h.rows("UPDATE event.event SET state = 'CLOSED'");
    await events.raiseRaw(SPOUSE, 'FALL', 'f1', 'x');
    const id = idOf(await ring(WATCH, 'CA-spouse'));
    expect(await rowOf(id)).toMatchObject({ protected_person_id: SPOUSE, caller_role: 'CONTACT' });
  });
});

describe('T-102: aynı numara iki korunan kişide (aynı ev hattı)', () => {
  const HOME = '+902121112233';
  const AYSE = '00000000-0000-4000-8000-0000000000c1';
  const ALI = '00000000-0000-4000-8000-0000000000c2';
  const EVENT_IDS = async () => [...(await eventsOf(AYSE)), ...(await eventsOf(ALI))].map((e) => e.id);
  beforeEach(async () => {
    for (const [id, name] of [
      [AYSE, 'Ayşe Ortak'],
      [ALI, 'Ali Ortak'],
    ])
      await h.rows(
        "INSERT INTO profile.protected_person (id, display_name, timezone) VALUES ($1, $2, 'Europe/Istanbul')",
        [id, name],
      );
    await tel.setContacts(AYSE, [{ role: 'ELDER', phone: HOME }]);
    // Eşler çoğu zaman birbirinin yakınıdır: aynı numara iki rolle de geçer.
    await tel.setContacts(ALI, [
      { role: 'ELDER', phone: HOME },
      { role: 'CONTACT', phone: HOME },
    ]);
  });

  it('olay keyfi kişiye açılmaz; operatör adayları görür, seçince olay doğru kişiye açılır', async () => {
    await operator('op-a', 'AVAILABLE', ago(600));
    const twiml = await ring(HOME);
    const id = idOf(twiml);
    expect(target(twiml)).toBe('op_a');
    expect(twiml).toContain('<Parameter name="candidates" value="2"/>');
    expect(await EVENT_IDS()).toEqual([]);
    expect(await rowOf(id)).toMatchObject({ protected_person_id: null, event_id: null, caller_role: null });
    await inbound.webhook('agent', id, { CallStatus: 'in-progress' });
    const found = await ops.search('op-a', { inboundId: id });
    expect(found.items.map((x) => x.name)).toEqual(['Ali Ortak', 'Ayşe Ortak']);
    const audit = JSON.stringify(await h.rows('SELECT data FROM audit.log WHERE entity_id = $1', [id]));
    expect(audit).toContain('"candidates":2');
    expect(audit).not.toMatch(/Ortak|2121112233/);

    const { eventId } = await ops.manual('op-a', { personId: ALI, type: 'SOS', reason: 'Ali Bey aradı' });
    expect(await EVENT_IDS()).toEqual([eventId]);
    expect(await rowOf(id)).toMatchObject({ protected_person_id: ALI, event_id: eventId, candidate_ids: null });
  });

  it('başkasının araması ya da araması olmayan operatör adayları göremez', async () => {
    await operator('op-a', 'AVAILABLE', ago(600));
    const id = idOf(await ring(HOME));
    expect(await code(ops.search('op-b', { inboundId: id }))).toBe('O-ERR-SEARCH-REASON');
    expect(await code(ops.search('op-b', { inboundId: id, reason: 'merak ettim' }))).toBe('O-ERR-SEARCH-QUERY');
    expect(await code(ops.search('op-a', { reason: 'merak ettim' }))).toBe('O-ERR-SEARCH-QUERY');
  });

  it('adaylardan birinin açık acil olayı varsa arama ona bağlanır; sıradan olayı yetmez', async () => {
    await events.raiseCallback(AYSE, 'c1', 'x');
    const plain = idOf(await ring(HOME));
    expect(await rowOf(plain)).toMatchObject({ event_id: null });
    expect(await eventsOf(AYSE)).toMatchObject([{ type: 'CALLBACK' }]);

    const { eventId } = await events.raiseRaw(ALI, 'FALL', 'f1', 'x');
    const id = idOf(await ring(HOME));
    expect(await rowOf(id)).toMatchObject({ protected_person_id: ALI, event_id: eventId, caller_role: null });
    expect(await eventsOf(ALI)).toHaveLength(1);
    expect(await eventsOf(AYSE)).toMatchObject([{ type: 'CALLBACK' }]);
    // Hangi eşin aradığı bilinmiyor: "kişiyle konuşuldu" sayılmaz.
    await h.rows('UPDATE telephony.inbound_call SET answered_at = now() WHERE id = $1', [id]);
    await chain.claim(eventId, 'op-a');
    expect(await code(chain.close(eventId, 'op-a', { outcome: 'OK' }))).toBe('O-ERR-CLOSE-REASON');
  });

  it('bağlanamadan kapanırsa amir uyarılır ve geri aranabilir; adaylar 24 saatte silinir', async () => {
    const id = idOf(await ring(HOME, 'CA-home'));
    await inbound.webhook('status', undefined, { CallSid: 'CA-home', CallStatus: 'completed' });
    const alerts = await h.rows("SELECT event_id FROM event.supervisor_alert WHERE code = 'O-INBOUND-AMBIGUOUS-LOST'");
    expect(alerts).toEqual([{ event_id: `inbound:${id}` }]);
    expect((await callbacks.missed()).items.map((x) => x.id)).toEqual([id]);
    vi.spyOn(fake, 'call').mockResolvedValue({ providerCallId: 'CAhome' });
    await callbacks.start(id, 'op-a');
    await callbacks.webhook('cb-status', id, { CallStatus: 'in-progress' });
    expect(await rowOf(id)).toMatchObject({ caller_enc: null });
    expect((await ops.search('op-a', { inboundId: id })).items).toHaveLength(2); // geri aramada da seçilir
    await inbound.sweepCallers(new Date(Date.now() + 25 * 3600_000));
    expect(await rowOf(id)).toMatchObject({ candidate_ids: null, caller_expires_at: null });
  });
});

describe('T-102: bekleme, vazgeçme, geri arama', () => {
  const waitingAlerts = () =>
    h.rows<{ event_id: string }>("SELECT event_id FROM event.supervisor_alert WHERE code = 'O-INBOUND-WAITING'");

  it('60 sn sonra her turda V-INBOUND-112; amire arama başına bir uyarı', async () => {
    const now = new Date();
    const id = idOf(await ring(STRANGER));
    const at = (s: number) => inbound.webhook('wait', id, {}, new Date(now.getTime() + s * 1000));
    expect(await at(50)).toContain(t('V-INBOUND-WAIT'));
    expect(await waitingAlerts()).toEqual([]);
    for (const s of [62, 80, 100]) {
      const twiml = await at(s);
      expect(twiml).toContain('kapatıp 112');
      expect(twiml).not.toContain(t('V-INBOUND-WAIT'));
      expect(twiml).not.toContain('<Dial');
    }
    expect(await waitingAlerts()).toEqual([{ event_id: `inbound:${id}` }]);
  });

  it('çaldırma süresi de bekleme sayılır: 60 sn geçtiyse yeni çaldırmadan önce bir kez 112 okunur, amir uyarılır', async () => {
    make({ ...ENV, INBOUND_RETRY_SEC: '300' });
    for (const [i, op] of ['op-a', 'op-b', 'op-c', 'op-d', 'op-e'].entries())
      await operator(op, 'AVAILABLE', ago(600 - i * 60));
    const first = await ring(STRANGER);
    const id = idOf(first);
    expect(target(first)).toBe('op_a');
    const t0 = (await rowOf(id)).created_at as Date;
    const miss = (s: number) =>
      inbound.webhook('dial', id, { DialCallStatus: 'no-answer' }, new Date(t0.getTime() + s * 1000));
    for (const [s, op] of [
      [20, 'op_b'],
      [40, 'op_c'],
    ] as const) {
      const twiml = await miss(s);
      expect(target(twiml)).toBe(op);
      expect(twiml).not.toContain('kapatıp 112');
    }
    expect(await waitingAlerts()).toEqual([]);
    const late = await miss(61);
    expect(late.indexOf('kapatıp 112')).toBeGreaterThan(0);
    expect(late.indexOf('kapatıp 112')).toBeLessThan(late.indexOf('<Dial'));
    expect(target(late)).toBe('op_d');
    expect(await waitingAlerts()).toEqual([{ event_id: `inbound:${id}` }]);
    // Arayan duydu: sonraki operatör gecikmeden çalar; amire ikinci uyarı yok.
    const next = await miss(81);
    expect(target(next)).toBe('op_e');
    expect(next).not.toContain('kapatıp 112');
    expect(await waitingAlerts()).toHaveLength(1);
  });

  it('kuyruğa geç giren aramada eşik aramanın başından ölçülür', async () => {
    await operator('op-a', 'AVAILABLE', ago(600));
    const id = idOf(await ring(STRANGER));
    const t0 = (await rowOf(id)).created_at as Date;
    const at = (s: number) => new Date(t0.getTime() + s * 1000);
    const queued = await inbound.webhook('dial', id, { DialCallStatus: 'no-answer' }, at(20));
    expect(queued).toContain('<Enqueue');
    await sup.setStatus('op-a', 'BREAK', 'amir');
    expect(await inbound.webhook('wait', id, {}, at(55))).toContain(t('V-INBOUND-WAIT'));
    expect(await inbound.webhook('wait', id, {}, at(61))).toContain('kapatıp 112');
    expect(await waitingAlerts()).toHaveLength(1);
  });

  const abandoned = async (from: string, sid: string) => {
    const id = idOf(await ring(from, sid));
    await inbound.webhook(
      'status',
      undefined,
      { CallSid: sid, CallStatus: 'completed' },
      new Date(Date.now() + 45_000),
    );
    return id;
  };

  it('eşleşmeyen vazgeçen listede; numara yalnız şifreli; geri arama numarayı döndürmez, görüşünce silinir', async () => {
    const id = await abandoned(STRANGER, 'CA-miss');
    const ctl = new InboundMissedController(callbacks);
    const list = await ctl.missed();
    expect(list.items).toEqual([{ id, at: expect.any(String), waitedSec: expect.any(Number) }]);
    expect(list.items[0]!.waitedSec).toBeGreaterThanOrEqual(44);
    const row = await rowOf(id);
    expect(row.caller_enc).toMatch(/^v1:/);
    expect(JSON.stringify([list, row])).not.toContain('5559999999');

    const call = vi.spyOn(fake, 'call').mockResolvedValue({ providerCallId: 'CAback' });
    expect(await ctl.callback(id, req('op-a'))).toBeUndefined();
    expect(call.mock.calls[0]![0]).toMatchObject({ to: STRANGER, agent: 'client:op_a' });
    expect(await code(ctl.callback(id, req('op-b')))).toBe('O-ERR-CALL-IN-PROGRESS');
    // Geri arayan operatöre bu sırada gelen arama çalmaz.
    await operator('op-a', 'AVAILABLE', ago(600));
    expect(await ring('+905558888888')).toContain('<Enqueue');

    expect(await callbacks.webhook('cb-announce', id, {})).toContain(t('V-CALL-RECORDED'));
    await callbacks.webhook('cb-status', id, { CallStatus: 'in-progress' });
    expect(await rowOf(id)).toMatchObject({ caller_enc: null, caller_expires_at: null });
    await callbacks.webhook('cb-dial', id, { DialCallStatus: 'completed' });
    fake.recordings.set('RE9', Buffer.from('FAKE-MP3'));
    await callbacks.webhook('cb-recording', id, { RecordingSid: 'RE9', RecordingStatus: 'completed' });
    expect(store.objects.has(`recordings/tr/inbound/${id}-callback.mp3`)).toBe(true);
    expect((await rowOf(id)).callback).toMatchObject({ by: 'op-a', sid: 'CAback', endedAt: expect.any(String) });
    expect((await ctl.missed()).items).toEqual([]);
    const audit = await h.rows('SELECT * FROM audit.log WHERE entity_id = $1', [id]);
    expect(JSON.stringify(audit)).toContain('telephony.inbound.callback');
    expect(JSON.stringify(audit)).not.toContain('5559999999');
  });

  it('açılmayan geri arama listede kalır ve yeniden denenir; sağlayıcı hatası 503; süresi dolan silinir, 409', async () => {
    const id = await abandoned(STRANGER, 'CA-again');
    const call = vi.spyOn(fake, 'call').mockResolvedValue({ providerCallId: 'CAb1' });
    await callbacks.start(id, 'op-a');
    await callbacks.webhook('cb-status', id, { CallStatus: 'no-answer' });
    expect((await callbacks.missed()).items).toHaveLength(1);
    call.mockRejectedValueOnce(new Error('HTTP 500'));
    expect(await code(callbacks.start(id, 'op-a'))).toBe('O-ERR-CALLBACK-FAILED');
    await callbacks.start(id, 'op-a');
    await callbacks.webhook('cb-agent', id, { CallStatus: 'no-answer' });

    const later = new Date(Date.now() + 25 * 3600_000);
    expect((await callbacks.missed(later)).items).toEqual([]);
    expect(await code(callbacks.start(id, 'op-a', later))).toBe('O-ERR-CALLBACK-EXPIRED');
    expect(await inbound.sweepCallers()).toBe(0);
    expect(await inbound.sweepCallers(later)).toBe(1);
    expect(await rowOf(id)).toMatchObject({ caller_enc: null });
    expect(await status(callbacks.start('00000000-0000-4000-8000-000000000000', 'op-a'))).toBe(404);
  });

  it('görüşülen arama geri aranmaz ve numarası tutulmaz; tanınmayan yurt dışı numara saklanmaz', async () => {
    await operator('op-a', 'AVAILABLE', ago(600));
    const id = idOf(await ring(STRANGER));
    expect((await rowOf(id)).caller_enc).not.toBeNull();
    await inbound.webhook('agent', id, { CallStatus: 'in-progress' });
    expect(await rowOf(id)).toMatchObject({ caller_enc: null });
    expect(await status(callbacks.start(id, 'op-b'))).toBe(404);
    expect((await rowOf(idOf(await ring('+2391234567')))).caller_enc).toBeNull();
    expect((await rowOf(idOf(await ring('anonymous')))).caller_enc).toBeNull();
  });

  it('webhook denetleyicisi geri arama türlerini imzayla kabul eder', async () => {
    const id = await abandoned(STRANGER, 'CA-hook');
    const ctl = new InboundWebhookController(inbound, tel, callbacks);
    const path = `/v1/webhooks/cpaas-inbound/cb-announce?call=${id}`;
    const send = (signature: string) =>
      ctl.webhook('cb-announce', id, {}, signature, { originalUrl: path }, { setHeader: () => undefined });
    expect(await send(cpaasSignature(FAKE_CPAAS_TOKEN, `https://api.test${path}`, {}))).toContain('<Say');
    expect(await status(send('bozuk'))).toBe(403);
  });
});

describe('T-102: kişi arama ve elle olay', () => {
  const add = async (n: number, name: string, phone?: string) => {
    const id = `00000000-0000-4000-8000-0000000001${String(n).padStart(2, '0')}`;
    await h.rows(
      "INSERT INTO profile.protected_person (id, display_name, timezone, district) VALUES ($1, $2, 'Europe/Istanbul', 'Kadıköy')",
      [id, name],
    );
    if (phone) await tel.setContacts(id, [{ role: 'ELDER', phone }]);
    return id;
  };
  const reason = 'komşusu aradı';

  it('ad: Türkçe harf farkı gözetmez, kelime başından eşler, en çok 5 sonuç; numara maskeli', async () => {
    for (let i = 0; i < 7; i++) await add(i, `Işıl Çağlar ${i}`);
    const omer = await add(20, 'Ömer İnce', '+905321234567');
    expect((await ops.search('op-1', { q: 'ISI', reason })).items).toHaveLength(5);
    expect((await ops.search('op-1', { q: 'caglar 6', reason })).items).toHaveLength(1);
    expect((await ops.search('op-1', { q: 'ince', reason })).items).toEqual([
      { personId: omer, name: 'Ömer İnce', district: 'Kadıköy', phoneMasked: '*** *** ** 67' },
    ]);
    expect((await ops.search('op-1', { q: 'mer', reason })).items).toEqual([]); // kelime ortası değil
    expect((await ops.search('op-1', { q: '%%%a', reason }).catch((e) => e.status)) as unknown).toBe(400);
    for (const q of ['4567', '0532 123 45 67', '+905321234567'])
      expect((await ops.search('op-1', { q, reason })).items.map((x) => x.personId)).toEqual([omer]);
    for (const q of ['me', '45', '45678'])
      expect(await code(ops.search('op-1', { q, reason }))).toBe('O-ERR-SEARCH-QUERY');
  });

  it('gerekçe: süren gelen araması olan operatörden istenmez, başkasınınkiyle geçilmez; denetimde arama metni yok', async () => {
    await add(30, 'Zehra Gizli', '+905321119988');
    await operator('op-s', 'AVAILABLE', ago(60));
    const inboundId = idOf(await ring(STRANGER));
    await inbound.webhook('agent', inboundId, { CallStatus: 'in-progress' });
    expect((await ops.search('op-s', { q: 'zehra', inboundId })).items).toHaveLength(1);
    expect(await code(ops.search('op-1', { q: 'zehra', inboundId }))).toBe('O-ERR-SEARCH-REASON');
    expect(await code(ops.search('op-s', { q: 'zehra' }))).toBe('O-ERR-SEARCH-REASON');
    await inbound.webhook('dial', inboundId, { DialCallStatus: 'completed' });
    expect(await code(ops.search('op-s', { q: 'zehra', inboundId }))).toBe('O-ERR-SEARCH-REASON');
    await ops.search('op-s', { q: '9988', reason: 'arayan 0532 111 99 88' });
    const audit = JSON.stringify(
      await h.rows("SELECT * FROM audit.log WHERE action = 'profile.search' AND actor_id = 'op-s'"),
    );
    expect(audit).toContain(inboundId);
    expect(audit.toLowerCase()).not.toMatch(/zehra|9988|99 88/);
  });

  it('elle olay: P1, çağırana atanmış, araması bağlı, denetimde; kişi yoksa 404, gerekçe kısa 400', async () => {
    const id = await add(40, 'Hasan Demir');
    await operator('op-m', 'AVAILABLE', ago(60));
    const inboundId = idOf(await ring(STRANGER));
    await inbound.webhook('agent', inboundId, { CallStatus: 'in-progress' });
    const { eventId } = await ops.manual('op-m', { personId: id, type: 'FALL', reason });
    expect(await eventsOf(id)).toMatchObject([
      { id: eventId, type: 'FALL', state: 'OPERATOR_ASSIGNED', priority: 1, operator_id: 'op-m' },
    ]);
    expect(await rowOf(inboundId)).toMatchObject({ event_id: eventId, protected_person_id: id, caller_enc: null });
    const [a] = await h.rows<{ data: unknown }>(
      "SELECT data FROM audit.log WHERE action = 'event.manual_created' AND entity_id = $1",
      [eventId],
    );
    expect(a!.data).toEqual({ type: 'FALL', created: true, assigned: true });
    // Aynı kişi için ikinci istek aynı olayı verir; başka operatörün olayı elinden alınmaz.
    expect(await ops.manual('op-2', { personId: id, type: 'SOS', reason })).toEqual({ eventId });
    expect((await eventsOf(id))[0]).toMatchObject({ operator_id: 'op-m' });
    expect(await status(ops.manual('op-m', { personId: PERSON, type: 'SOS', reason }))).toBe(404);
    expect(await code(ops.manual('op-m', { personId: id, type: 'SOS', reason: 'x' }))).toBe('O-ERR-MANUAL-REASON');
  });

  it('eşleşmemiş arayanla konuşmak kişiyle konuşmak değildir: elle açılan olay notsuz "iyi" kapanmaz', async () => {
    const id = await add(50, 'Fatma Kaya');
    await operator('op-m', 'AVAILABLE', ago(60));
    const inboundId = idOf(await ring(STRANGER));
    await inbound.webhook('agent', inboundId, { CallStatus: 'in-progress' });
    const { eventId } = await ops.manual('op-m', { personId: id, type: 'FALL', reason });
    expect(await rowOf(inboundId)).toMatchObject({ event_id: eventId, caller_role: null });
    for (const outcome of ['OK', 'FALSE_ALARM'])
      expect(await code(chain.close(eventId, 'op-m', { outcome }))).toBe('O-ERR-CLOSE-REASON');
    await chain.close(eventId, 'op-m', { outcome: 'OK', note: 'komşusu yanında' });
    const alerts = await h.rows("SELECT event_id FROM event.supervisor_alert WHERE code = 'O-CLOSE-UNVERIFIED'");
    expect(alerts).toEqual([{ event_id: eventId }]);
  });

  it('kendi adına arayan kişi başkası için olay açtırırsa araması o olayda "kişinin kendisi" sayılmaz', async () => {
    const other = await add(60, 'Veli Komşu');
    await operator('op-m', 'AVAILABLE', ago(60));
    vi.spyOn(events, 'raiseInbound').mockRejectedValue(new Error('veritabanı'));
    const inboundId = idOf(await ring(WATCH));
    await inbound.webhook('agent', inboundId, { CallStatus: 'in-progress' });
    const { eventId } = await ops.manual('op-m', { personId: other, type: 'SOS', reason });
    expect(await rowOf(inboundId)).toMatchObject({ event_id: eventId, caller_role: null, protected_person_id: other });
    expect(await code(chain.close(eventId, 'op-m', { outcome: 'OK' }))).toBe('O-ERR-CLOSE-REASON');
  });
});
