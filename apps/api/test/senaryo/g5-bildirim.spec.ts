import type { KafkaEnvelope, Signal } from '@yanimda/contracts';
import { t } from '@yanimda/messages';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { bus } from '../../src/common/bus';
import { InMemoryTimers } from '../../src/common/timers/memory-timers';
import { ChainService } from '../../src/modules/chain/chain.service';
import { loadProcedures } from '../../src/modules/chain/procedures';
import { RecordingPush } from '../../src/modules/device/push.port';
import type { EventService } from '../../src/modules/event/event.service';
import { SupervisorService } from '../../src/modules/metrics/supervisor.service';
import type { FcmMessage, FcmResult } from '../../src/modules/notify/fcm-client';
import { NotifyWebhookController } from '../../src/modules/notify/notify.controller';
import { NotifyService } from '../../src/modules/notify/notify.service';
import { AssignmentService } from '../../src/modules/queue/assignment.service';
import { cpaasSignature } from '../../src/modules/telephony/cpaas';
import { FAKE_CPAAS_TOKEN, FakeProvider } from '../../src/modules/telephony/fake-cpaas';
import { createHarness, type Harness, sig } from '../support/harness';

/** S-B-124…130: aile bildirimleri (push, SMS, ses), teslim ve sonuç. */
const PERSON = '0190b000-0000-7000-8000-0000000000aa';
const NAME = 'Fatma Kaya';
const OP = 'op-1';
const token = (n: number) => `fcm-token-${n}-`.padEnd(40, 'x');
const phone = (n: number) => `+9055500000${20 + n}`;

class FakeFcm {
  readonly sent: FcmMessage[] = [];
  next: FcmResult['status'] = 'ok';
  async send(m: FcmMessage): Promise<FcmResult> {
    this.sent.push(m);
    if (this.next === 'ok') return { status: 'ok', id: `m/${this.sent.length}` };
    return { status: this.next, reason: this.next === 'invalid-token' ? 'UNREGISTERED' : 'UNAVAILABLE' } as FcmResult;
  }
}

let h: Harness;
let timers: InMemoryTimers;
let events: EventService;
let chain: ChainService;
let fcm: FakeFcm;
let cpaas: FakeProvider;
let notify: NotifyService;
let auditFrom = 0;

beforeAll(async () => {
  h = await createHarness();
});
beforeEach(async () => {
  await h.reset();
  await h.pg.query("INSERT INTO profile.protected_person (id, display_name, city) VALUES ($1, $2, 'Konya')", [
    PERSON,
    NAME,
  ]);
  await h.pg.query(
    "INSERT INTO profile.family_member (id, protected_person_id, subject, role) VALUES (gen_random_uuid(), $1, 'fam-1', 'OWNER')",
    [PERSON],
  );
  timers = new InMemoryTimers();
  events = h.events(timers);
  chain = new ChainService(h.db, events, loadProcedures('TR'));
  fcm = new FakeFcm();
  cpaas = new FakeProvider({ stepMs: 1, talkMs: 1, transport: async () => undefined });
  start();
  auditFrom = Number((await h.rows<{ m: string }>('SELECT coalesce(max(id), 0) AS m FROM audit.log'))[0]!.m);
});
afterEach(async () => {
  await notify.settled();
  notify.onModuleDestroy();
  vi.unstubAllEnvs();
});
afterAll(async () => {
  await h.close();
});

function start(push: FakeFcm | null = fcm, sms: FakeProvider | null = cpaas) {
  notify?.onModuleDestroy();
  notify = new NotifyService(h.db, new RecordingPush(), push, sms, { NOTIFY_SWEEP_MS: '0' });
  notify.subscribe();
}
const pushTargets = async (n: number) => {
  for (let i = 0; i < n; i++)
    await h.pg.query(
      "INSERT INTO notify.push_target (id, subject, platform, token) VALUES (gen_random_uuid(), 'fam-1', 'FCM', $1)",
      [token(i)],
    );
};
const contacts = async (n: number, role = 'CONTACT') => {
  for (let i = 0; i < n; i++)
    await h.pg.query(
      `INSERT INTO profile.contact (id, protected_person_id, role, priority, phone_e164)
       VALUES (gen_random_uuid(), $1, $2, $3, $4)`,
      [PERSON, role, i + 1, phone(i)],
    );
};
interface Row {
  id: string;
  code: string;
  channel: string;
  recipient_kind: string;
  recipient_id: string;
  status: string;
  error: string | null;
  urgency: string;
  attempts: number;
  next_attempt_at: Date;
  fallback_of: string | null;
}
const rows = () =>
  h.rows<Row>("SELECT * FROM notify.notification WHERE audience = 'FAMILY' ORDER BY channel, created_at, id");
const alarm = async (kind: 'SOS' | 'FALL') => {
  await bus.deliver<Signal>('signal.received', {
    payload: sig(kind, { protectedPersonId: PERSON }),
  } as unknown as KafkaEnvelope<Signal>);
  const id = (await events.all())[0]!.id;
  if (kind === 'FALL') await timers.fire(id, 'prompt-expire');
  await flush();
  return id;
};
const flush = async () => {
  await h.worker().drain();
  await notify.settled();
};
const unreachable = async (id: string) =>
  (await h.rows<{ f: Date | null }>('SELECT family_unreachable_at AS f FROM event.event WHERE id = $1', [id]))[0]!.f;
const undeliverable = async () =>
  h.rows<{ entity_id: string; data: Record<string, unknown> }>(
    `SELECT entity_id, data FROM audit.log WHERE action = 'notify.undeliverable' AND id > ${auditFrom} ORDER BY id`,
  );
const req = (code: string, eventId?: string) => ({
  code,
  audience: 'FAMILY' as const,
  protectedPersonId: PERSON,
  dedupeKey: `k:${code}`,
  ...(eventId ? { eventId } : {}),
});

describe('S-B-124 SOS yayılımı', () => {
  it.each([0, 1, 5].flatMap((c) => [0, 1, 3].map((p) => [c, p] as const)))(
    'S-B-124: %s yakın, %s push hedefi → her hedefe push, her yakına SMS, yalnız 1. yakına ses',
    async (c, p) => {
      await contacts(c);
      await pushTargets(p);
      const id = await alarm('SOS');
      const r = await rows();
      const of = (ch: string) => r.filter((x) => x.channel === ch);
      expect([of('PUSH').length, of('SMS').length, of('VOICE').length]).toEqual([p, c, Math.min(c, 1)]);
      expect(r.every((x) => x.code === 'F-EVT-SOS' && x.urgency === 'URGENT' && x.status === 'sent')).toBe(true);
      expect(cpaas.sms.map((s) => s.to).sort()).toEqual(Array.from({ length: c }, (_, i) => phone(i)));
      expect(cpaas.tts.map((s) => s.to)).toEqual(c ? [phone(0)] : []);
      expect(fcm.sent.every((m) => m.priority === 'high' && m.body.includes(NAME))).toBe(true);
      // Satırda metin, ad ve numara yok.
      expect(JSON.stringify(r)).not.toMatch(/Fatma|\+90555/);
      expect((await events.get(id)).priority).toBe(1);
      expect((await unreachable(id)) === null).toBe(c + p > 0);
    },
  );
});

describe('S-B-125 push başarısız', () => {
  it.each([
    ['invalid-token', 'URGENT', 'F-EVT-SOS'],
    ['invalid-token', 'INFO', 'F-WATCH-OFF-4H'],
    ['unconfigured', 'URGENT', 'F-EVT-SOS'],
    ['unconfigured', 'INFO', 'F-WATCH-OFF-4H'],
  ] as const)('S-B-125: %s, %s → satır failed, 1. yakın SMS alır', async (error, urgency, code) => {
    await contacts(2);
    await pushTargets(1);
    if (error === 'unconfigured') start(null);
    else fcm.next = error;
    await notify.plan(req(code));
    await notify.settled();
    const r = await rows();
    expect(r.find((x) => x.channel === 'PUSH')).toMatchObject({ status: 'failed' });
    // Acilde SMS ve ses zaten paralel gider; bilgi bildiriminde yalnız 1. yakına yedek.
    expect(cpaas.sms.map((s) => s.to).sort()).toEqual(urgency === 'URGENT' ? [phone(0), phone(1)] : [phone(0)]);
    expect(cpaas.tts).toHaveLength(urgency === 'URGENT' ? 1 : 0);
    // Geçersiz token'ın hedefi silinir; yapılandırma eksikse hedef korunur.
    expect(await h.rows('SELECT 1 FROM notify.push_target')).toHaveLength(error === 'invalid-token' ? 0 : 1);
  });

  it.each([['F-WATCH-OFF-4H'], ['F-EVT-SOS']])(
    'S-B-125: %s geçici hata → 2, 4, 8, 16 sn sonra yeniden; 5. denemede failed',
    async (code) => {
      await contacts(1);
      await pushTargets(1);
      fcm.next = 'retry';
      const t0 = Date.now();
      await notify.plan(req(code));
      await notify.settled();
      const push = async () => (await rows()).find((x) => x.channel === 'PUSH')!;
      expect(fcm.sent).toHaveLength(1);
      let prev: number | null = null;
      for (const [i, gap] of [2, 4, 8, 16].entries()) {
        const next = (await push()).next_attempt_at.getTime();
        // Süre denemenin bittiği andan sayılır: deneme birkaç ms sürer.
        const wait = next - (prev ?? t0);
        expect(wait).toBeGreaterThanOrEqual(gap * 1000);
        expect(wait).toBeLessThan(gap * 1000 + 1900);
        await notify.drain(new Date(next - 1000));
        expect(fcm.sent).toHaveLength(i + 1);
        await notify.drain(new Date(next));
        expect(fcm.sent).toHaveLength(i + 2);
        prev = next;
      }
      expect(await push()).toMatchObject({ status: 'failed' });
      await notify.drain(new Date(prev! + 3600_000));
      expect(fcm.sent).toHaveLength(5);
      expect(cpaas.sms.map((s) => s.to)).toEqual([phone(0)]); // bir SMS: acilde paralel, bilgide yedek
    },
  );
});

describe('S-B-126 SMS teslim raporu', () => {
  const report = (id: string, body: Record<string, string>, signature?: string) => {
    vi.stubEnv('CPAAS_WEBHOOK_BASE', 'https://api.test');
    const path = `/v1/webhooks/notify/sms?n=${id}`;
    return new NotifyWebhookController(notify).sms(
      id,
      body,
      signature ?? cpaasSignature(FAKE_CPAAS_TOKEN, `https://api.test${path}`, body),
      { originalUrl: path },
      { setHeader: () => undefined },
    );
  };
  const sms = async () => (await rows()).filter((r) => r.channel === 'SMS');

  it.each([
    ['delivered', 'delivered', null],
    ['failed', 'failed', '30003'],
    ['undelivered', 'failed', '30003'],
    ['sent', 'sent', null],
    ['queued', 'sent', null],
  ])('S-B-126: MessageStatus=%s → satır %s; sonra gelen durum geri götürmez', async (st, status, error) => {
    await contacts(2);
    await pushTargets(1);
    await alarm('SOS');
    const [first, second] = await sms();
    await report(first!.id, { MessageStatus: st, ...(error ? { ErrorCode: error } : {}) });
    expect((await sms())[0]).toMatchObject({ status, error });
    expect((await sms())[1]).toMatchObject({ id: second!.id, status: 'sent' }); // 2. yakının SMS'i bağımsız
    await report(first!.id, { MessageStatus: 'sent' });
    expect((await sms())[0]).toMatchObject({ status });
  });

  it.each([['bozuk'], ['']])('S-B-126: imza "%s" → 403, satır değişmez', async (signature) => {
    await contacts(1);
    await alarm('SOS');
    const [row] = await sms();
    await expect(report(row!.id, { MessageStatus: 'undelivered' }, signature)).rejects.toMatchObject({ status: 403 });
    expect((await sms())[0]).toMatchObject({ status: 'sent', error: null });
  });

  // T-106 (kurul): hiçbir kanal teslim edilemediyse olay işaretlenir ve denetlenir.
  it('S-B-126: bütün kanallar başarısız → olay "aileye ulaşılamadı" işaretli, bir denetim; geç teslim kaldırır', async () => {
    await contacts(2);
    const id = await alarm('SOS');
    const voice = (await rows()).find((r) => r.channel === 'VOICE')!;
    await notify.voiceStatus(voice.id, { CallStatus: 'no-answer' });
    const [a, b] = await sms();
    await report(a!.id, { MessageStatus: 'undelivered', ErrorCode: '30003' });
    expect(await unreachable(id)).toBeNull(); // 2. yakının SMS'i hâlâ yolda
    await report(b!.id, { MessageStatus: 'undelivered', ErrorCode: '30005' });
    expect(await unreachable(id)).not.toBeNull();
    expect(await undeliverable()).toMatchObject([{ entity_id: id, data: { note: 'O-NOTE-FAMILY-UNREACHABLE' } }]);
    await notify.voiceKey(voice.id, 1, { Digits: '1' });
    expect(await unreachable(id)).toBeNull();
  });

  it('S-B-126: aileye ulaşılamadığı operatörün olay görünümünde olmalı', async () => {
    await contacts(1);
    const id = await alarm('SOS');
    await notify.voiceStatus((await rows()).find((r) => r.channel === 'VOICE')!.id, { CallStatus: 'no-answer' });
    await report((await sms())[0]!.id, { MessageStatus: 'undelivered', ErrorCode: '30003' });
    await chain.claim(id, OP);
    expect(JSON.stringify([await chain.get(id, OP), await events.queueItem(id)])).toMatch(
      /familyUnreachable|O-NOTE-FAMILY-UNREACHABLE/,
    );
  });
});

describe('S-B-127 haber verilecek kimse yok', () => {
  // T-106 E3 + T-105 (kurul): olay işaretlenir, kart "kayıtlı yakın yok" der.
  it.each([
    ['boş', null, { noContacts: true, neighborOnly: false }],
    ['yalnız ELDER', 'ELDER', { noContacts: true, neighborOnly: false }],
    ['yalnız NEIGHBOR', 'NEIGHBOR', { noContacts: false, neighborOnly: true }],
  ])('S-B-127: rehber %s → bildirim yok; olay işaretli ve denetimde; kart %j %j', async (_n, role, flags) => {
    if (role) await contacts(1, role);
    const id = await alarm('SOS');
    expect(await rows()).toEqual([]);
    expect(await unreachable(id)).not.toBeNull();
    expect(await undeliverable()).toMatchObject([
      { entity_id: id, data: { code: 'F-EVT-SOS', note: 'O-NOTE-FAMILY-UNREACHABLE' } },
    ]);
    const v = await chain.claim(id, OP);
    expect(v.personFlags).toMatchObject(flags);
    expect(v.event).toMatchObject({ state: 'OPERATOR_ASSIGNED', priority: 1 });
  });
});

describe('S-B-128 kapanış sonucu', () => {
  const closeAs = async (kind: 'SOS' | 'FALL', outcome: string) => {
    await contacts(2);
    await pushTargets(1);
    const id = await alarm(kind);
    const before = (await rows()).length;
    expect(cpaas.sms).toHaveLength(2);
    await chain.claim(id, OP);
    await chain.close(id, OP, { outcome, note: 'görüşme notu' });
    await flush();
    expect((await events.get(id)).state).toBe('CLOSED');
    return { before, after: await rows() };
  };
  const cases = (['SOS', 'FALL'] as const).flatMap((k) =>
    ['OK', 'FALSE_ALARM', 'UNREACHABLE', 'EMERGENCY'].map((o) => [k, o] as const),
  );

  it.each(cases)('S-B-128: %s, operatör %s kapattı → SMS ile uyarılan aile sonucu öğrenmeli', async (k, o) => {
    const { before, after } = await closeAs(k, o);
    expect(after.length).toBeGreaterThan(before);
    expect(cpaas.sms.length).toBeGreaterThan(2);
  });

  it.each(cases)('S-B-128: %s, %s kapanışı alarm bildirimini yinelemez', async (k, o) => {
    const { after } = await closeAs(k, o);
    expect(after.filter((r) => r.code === `F-EVT-${k}`)).toHaveLength(4);
  });

  const RESULT = {
    OK: ['F-EVT-RESOLVED', 'INFO', ['PUSH', 'SMS', 'SMS']],
    FALSE_ALARM: ['F-EVT-FALSE', 'INFO', ['PUSH', 'SMS', 'SMS']],
    UNREACHABLE: ['F-EVT-UNREACHABLE', 'URGENT', ['PUSH', 'SMS', 'SMS', 'VOICE']],
    EMERGENCY: ['F-EVT-EMERGENCY', 'URGENT', ['PUSH', 'SMS', 'SMS', 'VOICE']],
  } as const;
  it.each(Object.keys(RESULT) as (keyof typeof RESULT)[])('S-B-128: %s → kod, aciliyet, kanal; metin', async (o) => {
    const { after } = await closeAs('SOS', o);
    const [code, urgency, channels] = RESULT[o];
    const r = after.filter((x) => x.code !== 'F-EVT-SOS');
    expect(new Set(r.map((x) => `${x.code}:${x.urgency}:${x.status}`))).toEqual(new Set([`${code}:${urgency}:sent`]));
    expect(r.map((x) => x.channel)).toEqual(channels);
    expect(cpaas.sms.slice(2).map((s) => s.to)).toEqual([phone(0), phone(1)]);
    expect(cpaas.sms[2]!.body).toBe(t(code, 'tr', { name: NAME }, { channel: 'sms' }));
  });

  describe('hareketsizlik iyi kapandı (T-113)', () => {
    const inactive = async () => {
      await bus.deliver<Signal>('signal.received', {
        payload: sig('INACTIVITY', { protectedPersonId: PERSON }),
      } as unknown as KafkaEnvelope<Signal>);
      const id = (await events.all())[0]!.id;
      await timers.fire(id, 'silent-ask-expire');
      await flush();
      return id;
    };
    const closeGood = async (id: string, outcome = 'OK') => {
      await chain.claim(id, OP);
      await chain.close(id, OP, { outcome, note: 'görüşme notu' });
      await flush();
    };
    const codes = async () => (await rows()).map((r) => `${r.code}:${r.channel}:${r.urgency}`);

    it.each([
      ['OK', 'F-EVT-RESOLVED'],
      ['FALSE_ALARM', 'F-EVT-FALSE'],
    ])('S-B-128: aile "yanıt vermedi" haberini aldıysa %s kapanışı da sıradan bilgi olarak gider', async (o, code) => {
      await contacts(2);
      await pushTargets(1);
      const id = await inactive();
      expect(await codes()).toEqual(['F-EVT-INACTIVITY:PUSH:INFO']);
      await closeGood(id, o);
      expect(await codes()).toEqual(['F-EVT-INACTIVITY:PUSH:INFO', `${code}:PUSH:INFO`]);
      expect(cpaas.tts).toEqual([]);
    });

    it('S-B-128: haberi SMS ile alan yakın sonucu da SMS ile alır', async () => {
      await contacts(2);
      await closeGood(await inactive()); // uygulama yok: yedek SMS ilk yakına
      expect(cpaas.sms.map((s) => s.to)).toEqual([phone(0), phone(0)]);
      expect(cpaas.sms[1]!.body).toBe(t('F-EVT-RESOLVED', 'tr', { name: NAME }, { channel: 'sms' }));
    });

    it('S-B-128: aileye haber hiç gitmediyse (alıcı yoktu) iyi sonuç da gitmez', async () => {
      const id = await inactive();
      expect(await rows()).toEqual([]);
      await contacts(2);
      await pushTargets(1);
      await closeGood(id);
      expect(await rows()).toEqual([]);
    });

    it('S-B-128: haber gönderilemediyse iyi sonuç da gitmez', async () => {
      await contacts(1);
      const id = await inactive();
      await h.pg.exec("UPDATE notify.notification SET status = 'failed'");
      await closeGood(id);
      expect(await codes()).toEqual(['F-EVT-INACTIVITY:SMS:INFO']);
    });
  });

  it('S-B-128: 112 arandıysa kapanış yeni bildirim üretmez', async () => {
    await contacts(2);
    const id = await alarm('SOS');
    await chain.claim(id, OP);
    await chain.close(id, OP, { outcome: 'EMERGENCY', notified112: true });
    await flush();
    expect([...new Set((await rows()).map((r) => r.code))].sort()).toEqual(['F-EVT-112', 'F-EVT-SOS']);
  });

  it('S-B-128: yeniden teslim ve API’nin yeniden başlaması sonucu yinelemez', async () => {
    const { after } = await closeAs('SOS', 'OK');
    const sent = [fcm.sent.length, cpaas.sms.length];
    start();
    for (const { envelope } of await h.rows<{ envelope: never }>(
      "SELECT envelope FROM event.outbox WHERE topic = 'event.transitioned' ORDER BY id",
    ))
      await notify.onTransition(envelope);
    await flush();
    await notify.drain(new Date(Date.now() + 120_000));
    expect((await rows()).map((r) => r.id)).toEqual(after.map((r) => r.id));
    expect([fcm.sent.length, cpaas.sms.length]).toEqual(sent);
  });

  it('S-B-128: "durum iyi" gitmeden yeni alarm gelirse iyi haber gönderilmez', async () => {
    await contacts(1);
    const id = await alarm('SOS');
    await chain.claim(id, OP);
    await chain.close(id, OP, { outcome: 'OK', note: 'görüşme notu' });
    await bus.deliver<Signal>('signal.received', {
      payload: sig('SOS', { protectedPersonId: PERSON }),
    } as unknown as KafkaEnvelope<Signal>);
    expect(await events.all()).toHaveLength(2);
    await flush();
    const good = (await rows()).filter((r) => r.code === 'F-EVT-RESOLVED');
    expect(good.map((r) => [r.channel, r.status, r.error])).toEqual([['SMS', 'skipped', 'newer-alarm']]);
    expect(cpaas.sms.map((s) => s.body)).toEqual(
      Array(2).fill(t('F-EVT-SOS', 'tr', { name: NAME }, { channel: 'sms' })),
    );
  });

  it('S-B-128: alarmı kimse telefonla öğrenmediyse iyi haber bilgi yedeğiyle gider', async () => {
    const id = await alarm('SOS'); // rehber ve uygulama yok
    await contacts(2);
    await chain.claim(id, OP);
    await chain.close(id, OP, { outcome: 'OK', note: 'görüşme notu' });
    await flush();
    expect(cpaas.sms.map((s) => s.to)).toEqual([phone(0)]);
  });
});

describe('S-B-129 kuyruğa dönüş ve yeniden teslim', () => {
  const requeue: Record<string, (id: string) => Promise<unknown>> = {
    kilit: async (id) => {
      await chain.claim(id, OP);
      expect(await events.releaseExpiredLocks(new Date(Date.now() + 3600_000))).toBe(1);
    },
    'amir geri aldı': async (id) => {
      await chain.claim(id, OP);
      await events.unclaim(id, 'amir');
    },
    'otomatik atama cevapsız': async (id) => {
      const sup = new SupervisorService(h.db);
      await sup.setAutoAssign(true, 'amir');
      await sup.seen('op-a', 'A');
      const svc = new AssignmentService(h.db, events, { acceptSec: 20 });
      const now = Date.now();
      expect(await svc.run(new Date(now + 1000))).toMatchObject({ assigned: 1 });
      expect((await events.get(id)).operatorId).toBe('op-a');
      expect(await svc.run(new Date(now + 30_000))).toMatchObject({ missed: 1 });
      await sup.setAutoAssign(false, 'amir');
    },
    'outbox yeniden teslim, API yeniden başladı': async () => {
      start();
      for (const { envelope } of await h.rows<{ envelope: never }>(
        "SELECT envelope FROM event.outbox WHERE topic = 'event.transitioned' ORDER BY id",
      ))
        await notify.onTransition(envelope);
    },
  };
  it.each(Object.keys(requeue))('S-B-129: %s → aileye ikinci bildirim yok', async (reason) => {
    await contacts(2);
    await pushTargets(1);
    const id = await alarm('SOS');
    const before = (await rows()).map((r) => r.id);
    expect(before).toHaveLength(4);
    await requeue[reason]!(id);
    await flush();
    const queued = (await events.get(id)).transitions.filter((x) => x.to === 'OPERATOR_QUEUE');
    expect(queued).toHaveLength(reason.startsWith('outbox') ? 1 : 2);
    expect((await rows()).map((r) => r.id)).toEqual(before);
    expect([fcm.sent.length, cpaas.sms.length, cpaas.tts.length]).toEqual([1, 2, 1]);
  });
});

describe('S-B-130 bilgi bildirimi yedeği', () => {
  const code = 'F-112-ON-SCENE';
  it.each([
    ['yok', null, 1],
    ['5 sn', 5, 0],
    ['11 sn (geç)', 11, 1],
  ])('S-B-130: onay %s → 1. yakına SMS sayısı doğru', async (_n, ackAt, count) => {
    await contacts(2);
    await pushTargets(1);
    const t0 = new Date();
    const at = (s: number) => new Date(t0.getTime() + s * 1000);
    await notify.plan(req(code), t0);
    await notify.settled();
    const [push] = await rows();
    await expect(notify.ack('fam-2', push!.id)).rejects.toMatchObject({ status: 404 });
    await notify.drain(at(4));
    if (ackAt === 5) await notify.ack('fam-1', push!.id, at(5));
    await notify.drain(at(8));
    expect(cpaas.sms).toHaveLength(0); // 10 sn dolmadan SMS yok
    await notify.drain(at(10.5));
    if (ackAt === 11) await notify.ack('fam-1', push!.id, at(11));
    await notify.drain(at(12));
    await notify.drain(at(120));
    expect(cpaas.sms).toEqual(count ? [{ to: phone(0), body: expect.stringContaining(NAME) }] : []);
    const r = await rows();
    expect(r.find((x) => x.channel === 'PUSH')!.status).toBe(ackAt ? 'delivered' : 'sent');
    if (count) expect(r.find((x) => x.channel === 'SMS')!.fallback_of).toBe(push!.id);
  });

  it('S-B-130: push hedefi yok → SMS beklemeden; bilinmeyen bildirim onayı 404', async () => {
    await contacts(2);
    await notify.plan(req(code));
    await notify.settled();
    expect(cpaas.sms).toEqual([{ to: phone(0), body: t(code, 'tr', { name: NAME }) }]);
    await expect(notify.ack('fam-1', '0190b000-0000-7000-8000-0000000000ff')).rejects.toMatchObject({ status: 404 });
    await expect(notify.ack('fam-1', 'abc')).rejects.toMatchObject({ status: 404 });
  });
});
