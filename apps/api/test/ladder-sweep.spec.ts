import type { KafkaEnvelope, Signal } from '@yanimda/contracts';
import { t } from '@yanimda/messages';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { bus } from '../src/common/bus';
import { FieldCipher } from '../src/common/field-cipher';
import { InMemoryTimers } from '../src/common/timers/memory-timers';
import { ChainService } from '../src/modules/chain/chain.service';
import { LadderService } from '../src/modules/chain/ladder.service';
import { loadProcedures } from '../src/modules/chain/procedures';
import type { EventService } from '../src/modules/event/event.service';
import { loadRulePack, staticRules } from '../src/modules/event/rules.loader';
import { AlertsService } from '../src/modules/metrics/alerts.service';
import { OncallService } from '../src/modules/metrics/oncall.service';
import { OpsStatusService } from '../src/modules/metrics/ops-status.service';
import { AssignmentService } from '../src/modules/queue/assignment.service';
import { HandoverService } from '../src/modules/queue/handover.service';
import { FakeProvider } from '../src/modules/telephony/fake-cpaas';
import { createHarness, type Harness, sig } from './support/harness';

/**
 * T-104 operatör güvenlik ağı (sistem-6, sistem-8, operasyon-1): hiçbir gerçek olay sessizce beklemez.
 *  - 112 süresi, geç ilk arama, acil teyidinden sonra 112'siz bekleme → kalıcı amir uyarısı; koşul bitince kapanır
 *  - üstlenilmeyen P1: 90 sn, sonra 60 sn'de bir; nöbetçi telefonu olay + kod başına bir
 *  - saatler kuyruğa ilk girişten (yükseltmede escalated_at); test olayında uyarı yok
 */
const pack = loadRulePack('TR');
const PERSON = '0190a0b0-0000-7000-8000-0000000000a1';
const cipher = new FieldCipher(`k1:${Buffer.alloc(32, 7).toString('base64')}`);
const HOME_SRC = {
  kind: 'SIMULATOR',
  role: 'WATCH',
  category: 'HOME_UNIT',
  tier: 'A',
  caps: { sos: true, fall: false, voice: true, location: false },
};

let h: Harness;
let events: EventService;
let chain: ChainService;
let ladder: LadderService;
let alerts: AlertsService;
beforeAll(async () => {
  h = await createHarness();
});
beforeEach(async () => {
  await h.reset();
  events = h.events(new InMemoryTimers());
  chain = new ChainService(h.db, events, loadProcedures('TR'), undefined, undefined, staticRules(pack));
  ladder = new LadderService(h.db, h.outbox, staticRules(pack));
  alerts = new AlertsService(h.db, h.outbox, staticRules(pack));
  await h.pg.query(`INSERT INTO profile.protected_person (id, display_name) VALUES ($1, 'Ayşe')`, [PERSON]);
});
afterAll(async () => {
  await h.close();
});

async function queued(kind = 'SOS', person = PERSON) {
  await bus.deliver<Signal>('signal.received', {
    payload: sig(kind, { protectedPersonId: person, deviceId: 'home-1', source: HOME_SRC }),
  } as unknown as KafkaEnvelope<Signal>);
  const ev = (await events.all()).find((e) => e.protectedPersonId === person)!;
  if (ev.state === 'DEVICE_PROMPT') {
    await h.pg.query(`UPDATE event.event SET device_prompt_until = now() - interval '1 hour' WHERE id = $1`, [ev.id]);
    await events.recoverOverdue(0);
  }
  return ev.id;
}
/** Olayın kuyruğa ilk giriş anı + s. */
async function clock(id: string) {
  const [r] = await h.rows<{ at: Date }>(
    `SELECT greatest(min(t.at), e.escalated_at) AS at FROM event.transition t JOIN event.event e ON e.id = t.event_id
     WHERE t.event_id = $1 AND t.to_state = 'OPERATOR_QUEUE' GROUP BY e.id`,
    [id],
  );
  const t0 = new Date(r!.at).getTime();
  return (s: number) => new Date(t0 + s * 1000);
}
const codes = async (open = false) => (await alerts.list({ open })).map((a) => a.code).sort();
const published = async () =>
  (
    await h.rows<{ e: { payload: { code: string } } }>(
      "SELECT envelope AS e FROM event.outbox WHERE topic = 'supervisor.alert' ORDER BY id",
    )
  ).map((r) => r.e.payload.code);

describe('O-112-DEADLINE', () => {
  it.each([
    ['SOS', 180],
    ['FALL', 300],
    ['INACTIVITY', 1200],
  ] as const)('%s: kuyrukta %i sn dolunca kalıcı uyarı; önce yok, tekrar yok', async (kind, sec) => {
    const id = await queued(kind);
    const at = await clock(id);
    await ladder.sweep(at(sec - 1));
    expect(await codes()).not.toContain('O-112-DEADLINE');
    await ladder.sweep(at(sec));
    await ladder.sweep(at(sec + 5));
    const [a, ...rest] = (await alerts.list({ open: true })).filter((x) => x.code === 'O-112-DEADLINE');
    expect(rest).toEqual([]);
    expect(a).toMatchObject({ eventId: id, eventType: kind, persistent: true, resolvedAt: null });
    expect((await published()).filter((c) => c === 'O-112-DEADLINE')).toHaveLength(1);
  });

  it('üstlenilmiş olayda da işler; "Gördüm" kapatmaz; kişiye ulaşılınca kapanır', async () => {
    const id = await queued('SOS');
    const at = await clock(id);
    await chain.claim(id, 'op-1', at(20));
    const step = (await chain.call(id, 1, 'op-1', at(30))).chain!.steps[0]!;
    await ladder.sweep(at(185));
    const [a] = await alerts.list({ open: true });
    expect(a).toMatchObject({ code: 'O-112-DEADLINE', operatorId: 'op-1' });
    await alerts.ack(a!.id, 'sup-1');
    expect(await codes(true)).toEqual(['O-112-DEADLINE']);
    expect((await alerts.list({ open: true }))[0]).toMatchObject({ ackedBy: 'sup-1', resolvedAt: null });
    await chain.stepResult(id, step.n, 'op-1', { result: 'REACHED', assessment: 'OK' }, at(190));
    await ladder.sweep(at(195));
    expect(await codes(true)).toEqual([]);
    expect((await alerts.list()).find((x) => x.code === 'O-112-DEADLINE')!.resolvedAt).toBe(at(195).toISOString());
  });

  it('değerlendirmesiz "ulaşıldı" süreyi durdurmaz, açık uyarıyı kapatmaz', async () => {
    const id = await queued('SOS');
    const at = await clock(id);
    await chain.claim(id, 'op-1', at(5));
    await chain.call(id, 1, 'op-1', at(10));
    await chain.stepResult(id, 1, 'op-1', { result: 'REACHED' }, at(30)); // hat kesildi, durum bilinmiyor
    expect((await events.get(id)).state).toBe('CONTACT_CHAIN');
    await ladder.sweep(at(180));
    expect(await codes(true)).toEqual(['O-112-DEADLINE']);
    await ladder.sweep(at(200));
    expect(await codes(true)).toEqual(['O-112-DEADLINE']);
  });

  it('yakına ulaşmak kişiye ulaşmak değildir: süre dolunca uyarı yine gelir', async () => {
    const id = await queued('SOS');
    const at = await clock(id);
    let v = await chain.claim(id, 'op-1', at(5));
    while (v.chain!.steps.find((s) => s.n === v.chain!.current)!.target !== 'CONTACT')
      v = await chain.stepResult(id, v.chain!.current!, 'op-1', { result: 'NO_ANSWER' }, at(10));
    await chain.stepResult(id, v.chain!.current!, 'op-1', { result: 'REACHED' }, at(60));
    await ladder.sweep(at(180));
    expect(await codes()).toContain('O-112-DEADLINE');
  });

  it('112 bildirilen olayda uyarı yok, açık olan kapanır; 112 adımı sürerken yeni uyarı çıkmaz', async () => {
    const id = await queued('SOS');
    const at = await clock(id);
    await chain.claim(id, 'op-1', at(5));
    const v = await chain.escalate112(id, 'op-1', { reason: 'test' }, at(100));
    const n = v.chain!.steps.find((s) => s.kind === 'CALL_112' && !s.result)!.n;
    await chain.call(id, n, 'op-1', at(150));
    await ladder.sweep(at(200)); // 112 ile konuşuyor
    expect(await codes()).toEqual([]);
    await ladder.sweep(at(280)); // 130 sn'dir sonuç yok
    expect(await codes(true)).toEqual(['O-EMERGENCY-NO-112']);
    await chain.stepResult(id, n, 'op-1', { result: 'REACHED' }, at(290));
    await ladder.sweep(at(295));
    expect(await codes(true)).toEqual([]);
  });

  it('kuyruğa geri dönüş saati sıfırlamaz (E1)', async () => {
    const id = await queued('SOS');
    const at = await clock(id);
    await events.operate(id, 'op-1', async () => undefined, { claim: true, now: at(10) });
    await events.unclaim(id, 'sup-1');
    await h.pg.query(
      `UPDATE event.transition SET at = $2 WHERE id = (SELECT id FROM event.transition WHERE event_id = $1
         AND to_state = 'OPERATOR_QUEUE' ORDER BY seq DESC LIMIT 1)`,
      [id, at(170)],
    );
    await ladder.sweep(at(181));
    expect(await codes()).toEqual(['O-112-DEADLINE', 'O-P1-UNCLAIMED']);
    await alerts.sweep(at(181));
    expect(await codes()).toContain('O-QUEUE-UNCLAIMED');
  });

  it('TEST → alarm yükseltmesinde süre escalated_at’ten başlar; test olayında hiç uyarı yok', async () => {
    const id = await queued('TEST');
    const old = new Date(Date.now() - 60 * 60_000);
    await h.pg.query(`UPDATE event.transition SET at = $2 WHERE event_id = $1`, [id, old]);
    await h.pg.query('UPDATE event.event SET escalated_at = $2 WHERE id = $1', [id, old]);
    await ladder.sweep(new Date());
    expect(await codes()).toEqual([]);
    await queued('SOS');
    const [{ up }] = await h.rows<{ up: Date }>('SELECT escalated_at AS up FROM event.event WHERE id = $1', [id]);
    const at = (s: number) => new Date(new Date(up).getTime() + s * 1000);
    await ladder.sweep(at(60));
    expect(await codes()).toEqual([]);
    await ladder.sweep(at(180));
    expect(await codes()).toContain('O-112-DEADLINE');
    const [k] = await h.rows<{ k: string }>(
      "SELECT dedupe_key AS k FROM event.supervisor_alert WHERE code = 'O-112-DEADLINE'",
    );
    expect(k!.k).toBe(`O-112-DEADLINE:${id}:${new Date(up).toISOString()}`);
  });
});

describe('O-FIRST-CALL-LATE', () => {
  it('üstlenilen P1’de 45 sn arama yok → uyarı; arama başlayınca kapanır', async () => {
    const id = await queued('SOS');
    const at = await clock(id);
    await chain.claim(id, 'op-1', new Date());
    const [{ c }] = await h.rows<{ c: Date }>(
      "SELECT at AS c FROM event.transition WHERE event_id = $1 AND to_state = 'OPERATOR_ASSIGNED'",
      [id],
    );
    const from = (s: number) => new Date(new Date(c).getTime() + s * 1000);
    await ladder.sweep(from(44));
    expect(await codes()).toEqual([]);
    await ladder.sweep(from(45));
    expect(await alerts.list({ open: true })).toMatchObject([
      { code: 'O-FIRST-CALL-LATE', eventId: id, operatorId: 'op-1', persistent: true },
    ]);
    await chain.call(id, 1, 'op-1', from(50));
    await ladder.sweep(from(55));
    expect(await codes(true)).toEqual([]);
    expect(at(0).getTime()).toBeLessThanOrEqual(from(0).getTime());
  });

  it('kabul bekleyen teklif üstlenme sayılmaz; gelen aramayla bağlanan operatörde uyarı yok', async () => {
    const id = await queued('SOS');
    await events.assignAuto(id, 'op-1', async (tx) => {
      await tx.execute(
        `INSERT INTO event.assignment (event_id, operator_id, offered_at, expires_at)
         VALUES ('${id}', 'op-1', now(), now() + interval '20 seconds')`,
      );
      return true;
    });
    const later = new Date(Date.now() + 50_000);
    await ladder.sweep(later);
    expect(await codes()).toEqual([]);
    await events.claim(id, 'op-1');
    await h.pg.query(
      `INSERT INTO telephony.inbound_call (id, provider, provider_call_id, event_id, status, operator_id, answered_at)
       VALUES (gen_random_uuid(), 'fake', 'CA1', $1, 'connected', 'op-1', now())`,
      [id],
    );
    await ladder.sweep(new Date(Date.now() + 60_000));
    expect(await codes()).toEqual([]);
  });

  it('P2 olayda ilk arama uyarısı yok', async () => {
    const id = await queued('INACTIVITY');
    await chain.claim(id, 'op-1');
    await ladder.sweep(new Date(Date.now() + 60_000));
    expect(await codes()).toEqual([]);
  });
});

describe('O-EMERGENCY-NO-112', () => {
  it('adım sonucu EMERGENCY, 60 sn 112 bildirimi yok → uyarı; 112 bildirilince kapanır', async () => {
    const id = await queued('SOS');
    const at = await clock(id);
    await chain.claim(id, 'op-1', at(5));
    await chain.call(id, 1, 'op-1', at(10));
    const v = await chain.stepResult(id, 1, 'op-1', { result: 'REACHED', assessment: 'EMERGENCY' }, at(30));
    await ladder.sweep(at(89));
    expect(await codes()).toEqual([]);
    await ladder.sweep(at(91));
    expect(await alerts.list({ open: true })).toMatchObject([{ code: 'O-EMERGENCY-NO-112', persistent: true }]);
    const n = v.chain!.steps.find((s) => s.kind === 'CALL_112')!.n;
    await chain.stepResult(id, n, 'op-1', { result: 'REACHED' }, at(100));
    await ladder.sweep(at(105));
    expect(await codes(true)).toEqual([]);
  });

  it('koşul kapanıp geri gelirse uyarı yeniden açılır ve yayınlanır', async () => {
    const id = await queued('SOS');
    const at = await clock(id);
    await ladder.sweep(at(180));
    await h.pg.query(`UPDATE event.supervisor_alert SET resolved_at = $1 WHERE code = 'O-112-DEADLINE'`, [at(181)]);
    await ladder.sweep(at(185));
    expect((await alerts.list({ open: true })).filter((a) => a.code === 'O-112-DEADLINE')).toHaveLength(1);
    expect((await published()).filter((c) => c === 'O-112-DEADLINE')).toHaveLength(2);
  });
});

describe('üstlenilmeyen P1: yineleme, aile, nöbetçi', () => {
  it('O-P1-UNCLAIMED 90 sn’de, sonra 60 sn’de bir; üstlenilince durur', async () => {
    const id = await queued('SOS');
    const at = await clock(id);
    const n = async () => (await published()).filter((c) => c === 'O-P1-UNCLAIMED').length;
    for (const [s, want] of [
      [89, 0],
      [90, 1],
      [149, 1],
      [150, 2],
      [155, 2],
      [210, 3],
    ] as const) {
      await ladder.sweep(at(s));
      expect([s, await n()]).toEqual([s, want]);
    }
    await events.claim(id, 'op-1');
    await ladder.sweep(at(300));
    expect(await n()).toBe(3);
  });

  it('180 sn üstlenilmeyen P1 → aileye bir kez F-NO-OPERATOR; kişiye ulaşıldıysa gitmez', async () => {
    const id = await queued('SOS');
    const at = await clock(id);
    await ladder.sweep(at(179));
    const reqs = async () =>
      (
        await h.rows<{ e: { payload: Record<string, unknown> } }>(
          "SELECT envelope AS e FROM event.outbox WHERE topic = 'notify.requested' ORDER BY id",
        )
      )
        .map((r) => r.e.payload)
        .filter((p) => p.code === 'F-NO-OPERATOR');
    expect(await reqs()).toEqual([]);
    await ladder.sweep(at(180));
    await ladder.sweep(at(400));
    expect(await reqs()).toEqual([
      expect.objectContaining({ audience: 'FAMILY', protectedPersonId: PERSON, eventId: id }),
    ]);
    expect(t('F-NO-OPERATOR', 'tr', { name: 'Ayşe' })).toContain("112'yi arayın");
  });

  const tts = (o: { fail?: number } = {}) => {
    const p = new FakeProvider({ stepMs: 1, talkMs: 1, transport: async () => undefined });
    const real = p.ttsCall.bind(p);
    let left = o.fail ?? 0;
    p.ttsCall = async (to, text) => {
      if (left-- > 0) throw new Error(`arama başarısız ${to}`);
      return real(to, text);
    };
    return p;
  };
  const audit = (id: string) =>
    h.rows<{ action: string; data: Record<string, unknown> }>(
      "SELECT action, data FROM audit.log WHERE entity_id = $1 AND action LIKE 'oncall.%' ORDER BY id",
      [id],
    );

  it('nöbetçi numarası olay + kod başına bir kez aranır (push’a bağlı değil); denetimde numara yok', async () => {
    const p = tts();
    const oncall = new OncallService(h.db, p, cipher);
    await oncall.setPhone('sup-1', '0532 000 00 01');
    const id = await queued('SOS');
    const at = await clock(id);
    await ladder.sweep(at(90));
    expect(await oncall.dial(at(91))).toBe(1);
    await ladder.sweep(at(150)); // ikinci O-P1-UNCLAIMED yeni arama değildir
    expect(await oncall.dial(at(151))).toBe(0);
    await ladder.sweep(at(180)); // O-112-DEADLINE: ayrı kod, ayrı arama
    expect(await oncall.dial(at(181))).toBe(1);
    expect(p.tts).toEqual([
      { to: '+905320000001', text: t('V-ONCALL') },
      { to: '+905320000001', text: t('V-ONCALL-112') },
    ]);
    const log = await audit(id);
    expect(log.map((a) => [a.action, a.data.code])).toEqual([
      ['oncall.called', 'O-P1-UNCLAIMED'],
      ['oncall.called', 'O-112-DEADLINE'],
    ]);
    expect(JSON.stringify(await h.rows("SELECT * FROM audit.log WHERE action LIKE '%oncall%'"))).not.toContain('532');
    const [row] = await h.rows<{ oncall_phone: string }>('SELECT oncall_phone FROM identity.operator');
    expect(row!.oncall_phone).toMatch(/^v1:k1:/);
  });

  it('45 gündür konsola girmeyen amir, giren amir varken aranmaz; başka kimse yoksa aranır', async () => {
    const p = tts();
    const oncall = new OncallService(h.db, p, cipher);
    await oncall.setPhone('sup-eski', '+905320000009');
    await oncall.setPhone('sup-1', '+905320000001');
    await h.rows(`UPDATE identity.operator SET last_seen_at = now() - interval '46 days'`);
    await alerts.sweepOperators();
    await oncall.dial();
    expect(p.tts.map((c) => c.to).sort()).toEqual(['+905320000001', '+905320000009']);
    p.tts.length = 0;
    await h.rows(`UPDATE identity.operator SET last_seen_at = now() WHERE subject = 'sup-1'`);
    const id = await queued('SOS');
    const at = await clock(id);
    await ladder.sweep(at(90));
    await oncall.dial(at(91));
    expect(p.tts.map((c) => c.to)).toEqual(['+905320000001']);
  });

  it('müsait operatör yokken okunan metin olaydan söz etmez', async () => {
    const p = tts();
    const oncall = new OncallService(h.db, p, cipher);
    await oncall.setPhone('sup-1', '+905320000001');
    await alerts.sweepOperators();
    await oncall.dial();
    expect(p.tts.map((c) => c.text)).toEqual([t('V-ONCALL-NO-OPERATOR')]);
    expect(t('V-ONCALL-NO-OPERATOR')).not.toMatch(/olay/i);
  });

  it('sağlayıcı hatasında 60 sn arayla en çok 3 deneme; sonra denetim', async () => {
    const p = tts({ fail: 1 });
    const oncall = new OncallService(h.db, p, cipher);
    await oncall.setPhone('sup-1', '+905320000001');
    const id = await queued('SOS');
    const at = await clock(id);
    await ladder.sweep(at(90));
    expect(await oncall.dial(at(91))).toBe(0);
    expect(await oncall.dial(at(100))).toBe(0); // bekleme süresi
    expect(await oncall.dial(at(152))).toBe(1);
    expect(p.tts).toHaveLength(1);

    const bad = new OncallService(h.db, tts({ fail: 9 }), cipher);
    await ladder.sweep(at(180));
    for (const s of [181, 242, 303, 364]) await bad.dial(at(s));
    expect((await audit(id)).map((a) => a.action)).toEqual(['oncall.called', 'oncall.failed']);
    expect(JSON.stringify(await audit(id))).not.toContain('532');
  });

  it('CPaaS ya da numara yoksa atlanır, denetime yazılır; geçersiz numara 400; null kaldırır', async () => {
    const id = await queued('SOS');
    const at = await clock(id);
    await ladder.sweep(at(90));
    await new OncallService(h.db, null, cipher).dial(at(91));
    const oncall = new OncallService(h.db, tts(), cipher);
    await ladder.sweep(at(180));
    await oncall.dial(at(181));
    expect((await audit(id)).map((a) => [a.action, a.data.reason])).toEqual([
      ['oncall.skipped', 'NO_CPAAS'],
      ['oncall.skipped', 'NO_PHONE'],
    ]);
    for (const bad of ['112', 'abc', '', 5, undefined])
      await expect(oncall.setPhone('sup-1', bad)).rejects.toMatchObject({ status: 400 });
    await oncall.setPhone('sup-1', '+905320000001');
    await oncall.setPhone('sup-1', null);
    expect(await h.rows('SELECT oncall_phone FROM identity.operator')).toEqual([{ oncall_phone: null }]);
  });
});

describe('otomatik atama açık: kabul edilmeyen teklif üstlenme değildir', () => {
  let assign: AssignmentService;
  beforeEach(async () => {
    await h.rows('DELETE FROM event.supervisor_flag');
    await h.rows("INSERT INTO event.supervisor_flag (key, enabled, changed_by) VALUES ('auto_assign', true, 'sup')");
    assign = new AssignmentService(h.db, events, { acceptSec: 20 }, undefined, h.outbox);
  });
  const online = (subject: string, now: Date, statusAt = new Date(now.getTime() - 600_000)) =>
    h.rows(
      `INSERT INTO identity.operator (subject, kind, status, status_at, last_seen_at)
       VALUES ($1, 'OPERATOR', 'AVAILABLE', $2, $3) ON CONFLICT (subject) DO UPDATE SET last_seen_at = EXCLUDED.last_seen_at`,
      [subject, statusAt, now],
    );
  /** Masada kimse yok, konsol sekmesi açık: `from`–`to` sn arası turlar ve taramalar (2 sn'de bir). */
  async function idle(at: (s: number) => Date, ops: string[], from: number, to: number) {
    for (let s = from; s <= to; s += 2) {
      for (const o of ops) await online(o, at(s), at(-600));
      await assign.run(at(s));
      await ladder.sweep(at(s));
      await alerts.sweep(at(s));
      await alerts.sweepOperators(at(s));
    }
  }
  const count = async (code: string) => (await published()).filter((c) => c === code).length;
  const family = async () =>
    (
      await h.rows<{ e: { payload: { code: string } } }>(
        "SELECT envelope AS e FROM event.outbox WHERE topic = 'notify.requested'",
      )
    ).filter((r) => r.e.payload.code === 'F-NO-OPERATOR').length;

  it.each([[['op-1']], [['op-1', 'op-2']]])(
    'kimse açmıyor (%j): 90 sn amir + nöbetçi, 60 sn’de bir yineleme, 180 sn aile',
    async (ops) => {
      const id = await queued('SOS');
      const at = await clock(id);
      await idle(at, ops, 0, 88);
      expect((await events.get(id)).state).toBe('OPERATOR_ASSIGNED'); // teklif dönüp duruyor
      expect(await count('O-P1-UNCLAIMED')).toBe(0);
      expect(await count('O-QUEUE-UNCLAIMED')).toBe(1); // teklif başına değil, kuyruk girişi başına
      await idle(at, ops, 90, 90);
      expect(await count('O-P1-UNCLAIMED')).toBe(1);
      expect(await h.rows("SELECT 1 FROM event.oncall_call WHERE code = 'O-P1-UNCLAIMED'")).toHaveLength(1);
      expect(await family()).toBe(0);
      await idle(at, ops, 92, 180);
      expect(await count('O-P1-UNCLAIMED')).toBe(2);
      expect(await family()).toBe(1);
      expect(await codes(true)).toContain('O-112-DEADLINE');
      expect((await new OpsStatusService(h.db).status(at(181))).waitingP1).toBe(1);
      // Sahipsiz olay uyarısı teklif bekleyen operatörün adına değil, herkese gider.
      expect((await alerts.list()).filter((a) => a.code === 'O-P1-UNCLAIMED').map((a) => a.operatorId)).toEqual([
        null,
        null,
      ]);
    },
  );

  it('teklif kabul edilince uyarılar durur', async () => {
    const id = await queued('SOS');
    const at = await clock(id);
    await idle(at, ['op-1'], 0, 90);
    await events.operate(id, 'op-1', async () => undefined, { now: at(95) });
    for (const s of [150, 180, 210]) await ladder.sweep(at(s));
    expect(await count('O-P1-UNCLAIMED')).toBe(1);
    expect(await family()).toBe(0);
  });

  it('iki teklifi art arda kaçıran son operatör müsait sayılmaz → O-NO-OPERATOR; durumunu seçince kapanır', async () => {
    const id = await queued('SOS');
    const at = await clock(id);
    const ops = async (s: number) => (await new OpsStatusService(h.db).status(at(s))).operatorsAvailable;
    await idle(at, ['op-1'], 0, 30); // bir kaçırma
    expect(await ops(30)).toBe(1);
    await idle(at, ['op-1'], 32, 50); // ikinci kaçırma ~42. sn
    expect(await ops(50)).toBe(0);
    expect(await count('O-NO-OPERATOR')).toBe(0);
    await idle(at, ['op-1'], 52, 80);
    expect(await count('O-NO-OPERATOR')).toBe(1);
    expect((await events.get(id)).operatorId).toBe('op-1'); // teklif yine de sürer
    await h.rows("UPDATE identity.operator SET status_at = $1 WHERE subject = 'op-1'", [at(81)]);
    await alerts.sweepOperators(at(82));
    expect(await ops(82)).toBe(1);
    expect(await codes(true)).not.toContain('O-NO-OPERATOR');
  });

  it('teklifi kabul eden ya da başka olayı kendisi üstlenen operatör yeniden müsait sayılır', async () => {
    const id = await queued('SOS');
    const at = await clock(id);
    const ops = async (s: number) => (await new OpsStatusService(h.db).status(at(s))).operatorsAvailable;
    await idle(at, ['op-1'], 0, 50);
    expect(await ops(50)).toBe(0);
    await events.operate(id, 'op-1', async () => undefined, { now: at(55) });
    expect(await ops(56)).toBe(1);
    await h.rows("UPDATE event.assignment SET outcome = 'MISSED' WHERE outcome = 'ACCEPTED'");
    expect(await ops(56)).toBe(0);
    await h.rows(
      `UPDATE event.transition SET actor_id = 'op-1', at = $2 WHERE id = (
         SELECT id FROM event.transition WHERE event_id = $1 ORDER BY seq DESC LIMIT 1)`,
      [id, at(57)],
    );
    expect(await ops(58)).toBe(1);
  });

  it('elden ele devirde ilk teklif süresi sahipsiz sayılmaz; kaçırılırsa hemen uyarı', async () => {
    const id = await queued('SOS');
    const at = await clock(id);
    await events.operate(id, 'op-1', async () => undefined, { claim: true, now: at(5) });
    await chain.call(id, 1, 'op-1', at(10));
    await online('op-2', at(100));
    await new HandoverService(h.db, events, { acceptSec: 20 }, h.outbox).handover(id, 'op-1', 'op-2', 'not', at(100));
    await ladder.sweep(at(110));
    expect(await count('O-P1-UNCLAIMED')).toBe(0);
    await ladder.sweep(at(120)); // teklif süresi doldu, tur henüz iade etmedi
    expect(await count('O-P1-UNCLAIMED')).toBe(1);
  });
});
