import type { ExecutionContext } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
import type { KafkaEnvelope, Signal } from '@yanimda/contracts';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { bus } from '../src/common/bus';
import { InMemoryTimers } from '../src/common/timers/memory-timers';
import { ChainService } from '../src/modules/chain/chain.service';
import { loadProcedures } from '../src/modules/chain/procedures';
import type { EventService } from '../src/modules/event/event.service';
import { OidcGuard, ROLES_KEY } from '../src/modules/identity/oidc.guard';
import { oidcConfigFromEnv, OidcVerifier } from '../src/modules/identity/oidc-verifier';
import { SupervisorService } from '../src/modules/metrics/supervisor.service';
import { AssignmentService } from '../src/modules/queue/assignment.service';
import { HandoverService } from '../src/modules/queue/handover.service';
import { QueueController } from '../src/modules/queue/queue.controller';
import { startFakeOidc } from './support/fake-oidc';
import { createHarness, type Harness, sig } from './support/harness';

/**
 * Otomatik atama (1 milyon kişi değerlendirmesi, 2026-11-13): tek ortak kuyruk her olayı her operatöre gösteriyordu;
 * yüzlerce operatörde "kim alacak" belirsiz kalır. Amir bayrağı (`auto_assign`) açıkken kuyruktaki olay öncelik ve
 * yaş sırasıyla, en uzun süredir boşta kalan uygun operatöre atanır; operatör ACCEPT_SEC içinde olayı açmazsa olay
 * kuyruğa döner, amire uyarı gider; başka müsait operatör varsa operatör molaya alınır (T-104).
 */
let h: Harness;
let events: EventService;
const T0 = new Date('2026-11-13T10:00:00Z');
const at = (sec: number) => new Date(T0.getTime() + sec * 1000);
let svc: (now?: Date) => AssignmentService;

beforeAll(async () => {
  h = await createHarness();
});
beforeEach(async () => {
  await h.reset();
  await h.rows('DELETE FROM event.supervisor_flag');
  events = h.events(new InMemoryTimers());
  svc = () => new AssignmentService(h.db, events, { acceptSec: 20 });
});
afterAll(async () => {
  await h.close();
});

const enable = (on = true) =>
  h.rows(
    "INSERT INTO event.supervisor_flag (key, enabled, changed_by) VALUES ('auto_assign', $1, 'sup') ON CONFLICT (key) DO UPDATE SET enabled = EXCLUDED.enabled",
    [on],
  );
/** Konsolu bağlı operatör: `idleSec` önce durum değiştirdi (en uzun boşta kalan önce atanır). */
const operator = (subject: string, o: { status?: string; seenSecAgo?: number; idleSec?: number; kind?: string } = {}) =>
  h.rows(
    `INSERT INTO identity.operator (subject, display_name, kind, status, status_at, last_seen_at)
     VALUES ($1, $1, $2, $3, $4, $5)`,
    [subject, o.kind ?? 'OPERATOR', o.status ?? 'AVAILABLE', at(-(o.idleSec ?? 600)), at(-(o.seenSecAgo ?? 5))],
  );
const raise = async (kind: string, person: string) => {
  await bus.deliver<Signal>('signal.received', {
    payload: sig(kind, { protectedPersonId: person, occurredAt: T0.toISOString() }),
  } as unknown as KafkaEnvelope<Signal>);
  const all = await events.all();
  return all.find((e) => e.protectedPersonId === person)!.id;
};
const status = async (subject: string) =>
  (
    await h.rows<{ status: string; status_by: string | null }>(
      'SELECT status, status_by FROM identity.operator WHERE subject = $1',
      [subject],
    )
  )[0];
const alerts = async () =>
  (
    await h.rows<{ envelope: { payload: { code: string; eventId: string; operatorId?: string } } }>(
      "SELECT envelope FROM event.outbox WHERE topic = 'supervisor.alert' ORDER BY id",
    )
  ).map((r) => r.envelope.payload);

describe('otomatik atama', () => {
  it('amir bayrağı: PUT ile açılır (denetim); pano bayrağı ve son 24 saatin kabul / cevapsız sayılarını gösterir', async () => {
    const sup = new SupervisorService(h.db);
    await expect(sup.setAutoAssign('evet', 'sup-1')).rejects.toMatchObject({ status: 400 });
    expect(await sup.setAutoAssign(true, 'sup-1')).toMatchObject({ enabled: true, changedBy: 'sup-1' });
    expect(await svc().enabled()).toBe(true);
    await operator('op-1', { idleSec: 3000 });
    await operator('op-2', { idleSec: 100 });
    const a = await raise('SOS', 'pp-1');
    await raise('SOS', 'pp-2');
    await svc().run(at(1));
    await events.claim(a, 'op-1');
    await svc().run(at(30)); // op-2 cevapsız: olay kuyruğa döner, boşta operatör yok
    const d = await sup.dashboard(at(31));
    expect(d.autoAssign).toMatchObject({ enabled: true, last24h: { offered: 2, accepted: 1, missed: 1 } });
    const [audit] = await h.rows<{ data: Record<string, unknown> }>(
      "SELECT data FROM audit.log WHERE action = 'supervisor.auto_assign' ORDER BY at DESC LIMIT 1",
    );
    expect(audit!.data).toEqual({ enabled: true });
  });

  it('bayrak kapalıyken hiçbir olay atanmaz', async () => {
    await operator('op-1');
    const id = await raise('SOS', 'pp-1');
    expect(await svc().run(at(1))).toEqual({ assigned: 0, missed: 0 });
    expect(await events.get(id)).toMatchObject({ state: 'OPERATOR_QUEUE' });
  });

  it('önce öncelik: P1 SOS, daha eski P4 TEST’ten önce tek operatöre atanır; denetim ve geçiş SYSTEM', async () => {
    await enable();
    await operator('op-1');
    const test = await raise('TEST', 'pp-test');
    const sos = await raise('SOS', 'pp-sos');
    expect(await svc().run(at(1))).toEqual({ assigned: 1, missed: 0 });

    const ev = await events.get(sos);
    expect(ev).toMatchObject({ state: 'OPERATOR_ASSIGNED', operatorId: 'op-1' });
    expect(ev.transitions.at(-1)).toMatchObject({
      to: 'OPERATOR_ASSIGNED',
      actorKind: 'SYSTEM',
      note: 'otomatik atama',
    });
    expect(await events.get(test)).toMatchObject({ state: 'OPERATOR_QUEUE' });
    const [audit] = await h.rows<{ actor_id: string; data: Record<string, unknown> }>(
      "SELECT actor_id, data FROM audit.log WHERE action = 'event.auto_assigned' AND entity_id = $1",
      [sos],
    );
    expect(audit).toMatchObject({ data: { operatorId: 'op-1' } });
  });

  it('uygun operatör: müsait, bağlı, operatör (amir değil), elinde olay yok; en uzun boşta kalan önce', async () => {
    await enable();
    await operator('op-break', { status: 'BREAK', idleSec: 5000 });
    await operator('op-offline', { status: 'OFFLINE', idleSec: 5000 });
    await operator('op-stale', { seenSecAgo: 600, idleSec: 5000 });
    await operator('sup-1', { kind: 'SUPERVISOR', idleSec: 5000 });
    await operator('op-busy', { idleSec: 4000 });
    await operator('op-fresh', { idleSec: 60 });
    await operator('op-idle', { idleSec: 3000 });
    const busy = await raise('TEST', 'pp-busy');
    await events.claim(busy, 'op-busy');

    const a = await raise('SOS', 'pp-a');
    const b = await raise('SOS', 'pp-b');
    expect(await svc().run(at(1))).toEqual({ assigned: 2, missed: 0 });
    expect((await events.get(a)).operatorId).toBe('op-idle'); // daha eski olay, en uzun boşta kalan operatör
    expect((await events.get(b)).operatorId).toBe('op-fresh');
  });

  it('operatör başına tek olay: 1 operatör, 3 olay → 1 atanır; ikinci tur yeni atama yapmaz', async () => {
    await enable();
    await operator('op-1');
    for (const p of ['pp-1', 'pp-2', 'pp-3']) await raise('SOS', p);
    expect(await svc().run(at(1))).toEqual({ assigned: 1, missed: 0 });
    expect(await svc().run(at(2))).toEqual({ assigned: 0, missed: 0 });
    expect((await events.all()).filter((e) => e.state === 'OPERATOR_QUEUE')).toHaveLength(2);
  });

  it('kabul: operatör "Kabul et" (üstlen) derse süre dolduğunda olay onda kalır', async () => {
    await enable();
    await operator('op-1');
    const id = await raise('SOS', 'pp-1');
    await svc().run(at(1));
    // Konsol geri sayımı: kuyruk satırı kabul son anını taşır.
    expect((await events.queueItem(id))?.offerUntil).toBe(at(21).toISOString());
    // Amir panosu da teklifi "Üstlenildi"den ayırır (emülatör koşusu 2026-11-14 bulgusu).
    const sup = new SupervisorService(h.db);
    const openOf = async () => (await sup.dashboard(at(2))).operators.find((o) => o.subject === 'op-1')!.open;
    expect(await openOf()).toMatchObject([
      { eventId: id, state: 'OPERATOR_ASSIGNED', offerUntil: at(21).toISOString() },
    ]);
    await events.claim(id, 'op-1'); // operatör "Kabul et"
    expect((await events.queueItem(id))?.offerUntil).toBeNull();
    expect(await openOf()).toMatchObject([{ eventId: id, offerUntil: null }]);
    const updated = await h.rows<{ envelope: { payload: { reason?: string } } }>(
      "SELECT envelope FROM event.outbox WHERE topic = 'event.updated'",
    );
    expect(updated.map((r) => r.envelope.payload.reason)).toContain('ASSIGNMENT_ACCEPTED');
    expect(await svc().run(at(30))).toEqual({ assigned: 0, missed: 0 });
    expect(await events.get(id)).toMatchObject({ state: 'OPERATOR_ASSIGNED', operatorId: 'op-1' });
    expect((await status('op-1')).status).toBe('AVAILABLE');
  });

  it('okuma kabul değildir: konsol kişi kartını, 112 metnini okur ve kalp atışı gönderir; teklif yine süre dolunca iade', async () => {
    // CI bulgusu: konsol olayı açınca kişi kartını okuyor; okuma `operate` üzerinden kabul sayılıyordu (kabul 0 sn).
    await enable();
    await operator('op-1');
    const id = await raise('SOS', 'pp-1');
    await svc().run(at(1));
    const chain = new ChainService(h.db, events, loadProcedures('TR'));
    await chain.personCard(id, 'op-1', at(2));
    await chain.heartbeat(id, 'op-1', at(3));
    await chain.dispatchScript(id, 'op-1', 'dispatch112', at(4)).catch(() => undefined);
    expect((await events.queueItem(id))?.offerUntil).toBe(at(21).toISOString());
    expect(await svc().run(at(22))).toMatchObject({ missed: 1 });
    expect((await status('op-1')).status).toBe('AVAILABLE'); // tek operatör: hizmet kendini kapatmaz (T-104)
  });

  it('"Kabul et" (üstlen) teklifi kabul eder ve zinciri kurar', async () => {
    await enable();
    await operator('op-1');
    const id = await raise('SOS', 'pp-1');
    await svc().run(at(1));
    const chain = new ChainService(h.db, events, loadProcedures('TR'));
    const view = await chain.claim(id, 'op-1', at(2)); // "Kabul et"
    expect(view.chain!.current).toBeGreaterThan(0);
    expect((await events.queueItem(id))?.offerUntil).toBeNull();
  });

  it('cevapsız atama: süre dolunca olay kuyruğa döner, operatör molaya alınır, amire O-ASSIGN-MISSED; sonra başkasına', async () => {
    await enable();
    await operator('op-1', { idleSec: 3000 });
    const id = await raise('SOS', 'pp-1');
    await svc().run(at(1));
    expect((await events.get(id)).operatorId).toBe('op-1');

    await operator('op-2', { idleSec: 100 });
    expect(await svc().run(at(19))).toEqual({ assigned: 0, missed: 0 }); // süre dolmadı
    expect(await svc().run(at(22))).toEqual({ assigned: 1, missed: 1 });

    const ev = await events.get(id);
    expect(ev).toMatchObject({ state: 'OPERATOR_ASSIGNED', operatorId: 'op-2' });
    expect(ev.transitions.map((t) => [t.to, t.note])).toContainEqual(['OPERATOR_QUEUE', 'atama cevapsız']);
    expect(await status('op-1')).toEqual({ status: 'BREAK', status_by: 'system' });
    expect(await alerts()).toContainEqual(
      expect.objectContaining({ code: 'O-ASSIGN-MISSED', eventId: id, operatorId: 'op-1' }),
    );
  });

  it('cevapsız atama sırasında operatör olayı başkasına bırakmışsa (amir geri aldı) yanlış iade yapılmaz', async () => {
    await enable();
    await operator('op-1');
    const id = await raise('SOS', 'pp-1');
    await svc().run(at(1));
    await events.unclaim(id, 'sup-1', 'amir aldı');
    await events.claim(id, 'op-9');
    expect(await svc().run(at(30))).toMatchObject({ missed: 0 });
    expect(await events.get(id)).toMatchObject({ operatorId: 'op-9' });
    expect((await status('op-1')).status).toBe('AVAILABLE');
  });

  it('süre dolarken teklif kabul edildiyse (tarama ile iade arasında) iade, mola ve O-ASSIGN-MISSED yok', async () => {
    await enable();
    await operator('op-1');
    const id = await raise('SOS', 'pp-1');
    await svc().run(at(1));
    const s = svc();
    // Araya giren kabul: süresi dolan teklif okunduktan sonra, iadeden hemen önce operatör olayı açar.
    const revoke = events.revokeAssignment.bind(events);
    events.revokeAssignment = async (...args: Parameters<EventService['revokeAssignment']>) => {
      await events.claim(id, 'op-1');
      return revoke(...args);
    };
    expect(await s.run(at(30))).toMatchObject({ missed: 0 });
    expect(await events.get(id)).toMatchObject({ state: 'OPERATOR_ASSIGNED', operatorId: 'op-1' });
    expect((await status('op-1')).status).toBe('AVAILABLE');
    expect((await alerts()).map((a) => a.code)).not.toContain('O-ASSIGN-MISSED');
    const rows = await h.rows<{ outcome: string }>('SELECT outcome FROM event.assignment WHERE event_id = $1', [id]);
    expect(rows).toEqual([{ outcome: 'ACCEPTED' }]);
  });

  it('teklif zaten sonuçlanmışsa (başka sunucu yazdı) ikinci tur mola / uyarı üretmez', async () => {
    await enable();
    await operator('op-1');
    const id = await raise('SOS', 'pp-1');
    await svc().run(at(1));
    const [{ id: offer }] = await h.rows<{ id: number }>('SELECT id FROM event.assignment WHERE event_id = $1', [id]);
    const revoke = events.revokeAssignment.bind(events);
    events.revokeAssignment = async (...args: Parameters<EventService['revokeAssignment']>) => {
      // Başka sunucunun turu: teklifi sonuçlandırdı (olay operatörde kaldı — yalnız satır kapandı).
      await h.rows("UPDATE event.assignment SET outcome = 'SUPERSEDED', decided_at = now() WHERE id = $1", [offer]);
      return revoke(...args);
    };
    expect(await svc().run(at(30))).toMatchObject({ missed: 0 });
    expect((await status('op-1')).status).toBe('AVAILABLE');
    expect((await alerts()).map((a) => a.code)).not.toContain('O-ASSIGN-MISSED');
    expect(await events.get(id)).toMatchObject({ state: 'OPERATOR_ASSIGNED', operatorId: 'op-1' });
  });

  it('iki API sunucusu aynı anda: her olay bir kez, her operatöre en çok bir olay', async () => {
    await enable();
    for (let i = 0; i < 4; i++) await operator(`op-${i}`, { idleSec: 1000 - i });
    for (let i = 0; i < 6; i++) await raise('SOS', `pp-${i}`);
    const [x, y] = await Promise.all([svc().run(at(1)), svc().run(at(1))]);
    expect(x.assigned + y.assigned).toBe(4);
    const assigned = (await events.all()).filter((e) => e.state === 'OPERATOR_ASSIGNED');
    expect(new Set(assigned.map((e) => e.operatorId)).size).toBe(4);
  });

  it('T-104: son müsait operatör teklifi kaçırırsa müsait kalır ve teklif yinelenir', async () => {
    await enable();
    await operator('op-1');
    await operator('op-break', { status: 'BREAK' });
    await operator('op-gone', { seenSecAgo: 600 });
    const id = await raise('SOS', 'pp-1');
    await svc().run(at(1));
    expect(await svc().run(at(22))).toEqual({ assigned: 1, missed: 1 }); // aynı operatöre yeniden
    expect(await status('op-1')).toMatchObject({ status: 'AVAILABLE' });
    expect((await events.get(id)).operatorId).toBe('op-1');
    expect((await events.queueItem(id))?.offerUntil).toBe(at(42).toISOString());
  });

  it('E2: iki operatör aynı anda teklif kaçırırsa biri müsait kalır', async () => {
    await enable();
    await operator('op-1', { idleSec: 300 });
    await operator('op-2', { idleSec: 200 });
    await raise('SOS', 'pp-1');
    await raise('SOS', 'pp-2');
    expect(await svc().run(at(1))).toMatchObject({ assigned: 2 });
    const s = [svc(), svc()];
    await Promise.all(s.map((x) => x.run(at(22))));
    const both = [(await status('op-1')).status, (await status('op-2')).status].sort();
    expect(both).toEqual(['AVAILABLE', 'BREAK']);
  });

  it('E2: üçüncü operatör müsaitse aynı anda kaçıran ikisi de molaya alınır', async () => {
    await enable();
    await operator('op-1', { idleSec: 300 });
    await operator('op-2', { idleSec: 200 });
    await raise('SOS', 'pp-1');
    await raise('SOS', 'pp-2');
    expect(await svc().run(at(1))).toMatchObject({ assigned: 2 });
    await operator('op-3', { idleSec: 100 });
    await Promise.all([svc(), svc()].map((x) => x.run(at(22))));
    expect(await Promise.all(['op-1', 'op-2', 'op-3'].map(async (o) => (await status(o)).status))).toEqual([
      'BREAK',
      'BREAK',
      'AVAILABLE',
    ]);
  });

  it('kaçıranın yerine geçecek tek operatör tekliflere yanıt vermiyorsa molaya alınmaz', async () => {
    await enable();
    await operator('op-1', { idleSec: 300 });
    await operator('op-2', { idleSec: 200 });
    for (const s of [-60, -30])
      await h.rows(
        `INSERT INTO event.assignment (event_id, operator_id, offered_at, expires_at, outcome, decided_at)
         VALUES (gen_random_uuid(), 'op-2', $1, $1, 'MISSED', $1)`,
        [at(s)],
      );
    const id = await raise('SOS', 'pp-1');
    await svc().run(at(1));
    expect((await events.get(id)).operatorId).toBe('op-1');
    await svc().run(at(22));
    expect((await status('op-1')).status).toBe('AVAILABLE');
  });

  it('E3: elinde başka açık P1/P2 olan operatör teklifi kaçırınca molaya alınmaz', async () => {
    await enable();
    await operator('op-1', { idleSec: 3000 });
    const mine = await raise('SOS', 'pp-own');
    const chain = new ChainService(h.db, events, loadProcedures('TR'));
    const v = await chain.claim(mine, 'op-1');
    await chain.stepResult(mine, v.chain!.current!, 'op-1', { result: 'REACHED', assessment: 'EMERGENCY' });
    await raise('SOS', 'pp-1');
    await svc().run(at(1));
    await operator('op-2', { status: 'BREAK' });
    await h.rows("UPDATE identity.operator SET status = 'AVAILABLE' WHERE subject = 'op-2'");
    expect(await svc().run(at(22))).toMatchObject({ missed: 1 });
    expect((await status('op-1')).status).toBe('AVAILABLE');
  });

  it('operasyon-1: P1’ler 112 sınırına kalan süreye göre atanır (sonra gelen SOS, eski düşmeden önce)', async () => {
    await enable();
    const fall = await raise('FALL', 'pp-fall');
    await h.rows("UPDATE event.event SET device_prompt_until = now() - interval '1 hour' WHERE id = $1", [fall]);
    await events.recoverOverdue(0);
    const sos = await raise('SOS', 'pp-sos');
    await h.rows('UPDATE event.event SET escalated_at = $2, created_at = $2 WHERE id = $1', [fall, at(-60)]);
    await h.rows('UPDATE event.event SET escalated_at = $2 WHERE id = $1', [sos, at(0)]);
    await operator('op-1');
    await svc().run(at(1));
    expect(await events.get(sos)).toMatchObject({ operatorId: 'op-1' }); // SOS 180 sn, düşme 240 sn kaldı
    expect(await events.get(fall)).toMatchObject({ state: 'OPERATOR_QUEUE' });
  });
});

describe('elle atama ve devir (T-104, operasyon-9, operasyon-11)', () => {
  let ho: HandoverService;
  beforeEach(() => {
    ho = new HandoverService(h.db, events, { acceptSec: 20 }, h.outbox);
  });
  const audit = async (id: string, action: string) =>
    (
      await h.rows<{ actor_id: string; data: Record<string, unknown> }>(
        'SELECT actor_id, data FROM audit.log WHERE entity_id = $1 AND action = $2 ORDER BY id',
        [id, action],
      )
    ).map((r) => ({ by: r.actor_id, ...r.data }));

  it('amir kuyruktaki olayı operatöre teklif eder (bayrak kapalı da olsa); açılmazsa kuyruğa döner', async () => {
    await operator('op-1');
    const id = await raise('SOS', 'pp-1');
    await ho.assign(id, 'op-1', 'sup-1', at(1));
    expect(await events.get(id)).toMatchObject({ state: 'OPERATOR_ASSIGNED', operatorId: 'op-1' });
    expect((await events.queueItem(id))?.offerUntil).toBe(at(21).toISOString());
    expect(await audit(id, 'event.assigned')).toEqual([{ by: 'sup-1', from: null, to: 'op-1', offered: true }]);
    expect(await svc().run(at(22))).toEqual({ assigned: 0, missed: 1 });
    expect(await events.get(id)).toMatchObject({ state: 'OPERATOR_QUEUE' });
  });

  it('amir başkasındaki olayı alıp verir; hedef müsait değilse 409 ve olay yerinde kalır; kapalı olay 409', async () => {
    await operator('op-1');
    await operator('op-break', { status: 'BREAK' });
    const id = await raise('SOS', 'pp-1');
    await events.claim(id, 'op-9');
    for (const op of ['op-break', 'op-yok'])
      await expect(ho.assign(id, op, 'sup-1', at(1))).rejects.toMatchObject({ status: 409 });
    expect((await events.get(id)).operatorId).toBe('op-9');
    await ho.assign(id, 'op-1', 'sup-1', at(1));
    expect((await events.get(id)).operatorId).toBe('op-1');
    await events.closeByOperator(id, 'op-1', 'FALSE_ALARM', 'Yanlışlıkla basmış');
    await expect(ho.assign(id, 'op-1', 'sup-1', at(2))).rejects.toMatchObject({ status: 409 });
  });

  it('devir: yalnız olayın operatörü, not zorunlu; null → hemen kuyruk, not olay geçmişinde, denetimde yok', async () => {
    const id = await raise('SOS', 'pp-1');
    await events.claim(id, 'op-1');
    await expect(ho.handover(id, 'op-2', null, 'not', at(1))).rejects.toMatchObject({ status: 409 });
    await expect(ho.handover(id, 'op-1', null, '  ', at(1))).rejects.toMatchObject({ status: 400 });
    await ho.handover(id, 'op-1', null, 'Kızı Zeynep yolda', at(1));
    const ev = await events.get(id);
    expect(ev).toMatchObject({ state: 'OPERATOR_QUEUE' });
    expect(ev.transitions.at(-1)).toMatchObject({ actorId: 'op-1', note: 'Kızı Zeynep yolda' });
    expect(await audit(id, 'event.handover')).toEqual([{ by: 'op-1', to: null, state: 'OPERATOR_ASSIGNED' }]);
    const log = await h.rows('SELECT data FROM audit.log WHERE entity_id = $1', [id]);
    expect(JSON.stringify(log)).not.toContain('Zeynep');
  });

  it('devir hedefleri: müsait ve bağlı, bekleyen teklifi olmayan operatörler; kendisi yok, boş olan önce', async () => {
    await h.rows('DELETE FROM identity.operator');
    for (const s of ['op-1', 'op-2', 'op-3', 'op-offered']) await operator(s);
    await operator('op-break', { status: 'BREAK' });
    await operator('op-stale', { seenSecAgo: 600 });
    await operator('sup-1', { kind: 'SUPERVISOR' });
    await h.rows("UPDATE identity.operator SET display_name = NULL WHERE subject = 'op-3'");
    await raise('TEST', 'pp-t');
    await events.claim((await events.all()).find((e) => e.isTest)!.id, 'op-3'); // test olayı sayılmaz
    const held = await raise('SOS', 'pp-busy');
    await events.claim(held, 'op-2');
    await ho.assign(await raise('SOS', 'pp-offer'), 'op-offered', 'sup-1', at(1));
    expect(await ho.targets('op-1', at(2))).toEqual([
      { subject: 'op-3', name: null, openEvents: 0 },
      { subject: 'op-2', name: 'op-2', openEvents: 1 },
    ]);
    // Listedeki her hedef devri kabul eder (aynı koşul).
    await ho.handover(held, 'op-2', 'op-3', 'mola', at(3));
    expect((await events.get(held)).operatorId).toBe('op-3');
  });

  it('GET /v1/operators/available: OPERATOR ve SUPERVISOR; yanıt kişi verisi ve durum taşımaz', async () => {
    expect(Reflect.getMetadata(GUARDS_METADATA, QueueController)).toContain(OidcGuard);
    expect(Reflect.getMetadata(ROLES_KEY, QueueController.prototype.available)).toBeUndefined();
    expect(Reflect.getMetadata(ROLES_KEY, QueueController)).toEqual(['OPERATOR', 'SUPERVISOR']);
    const idp = await startFakeOidc();
    try {
      const guard = new OidcGuard(new OidcVerifier(oidcConfigFromEnv(idp.env)), new Reflector());
      const allowed = (token: string) =>
        guard
          .canActivate({
            switchToHttp: () => ({
              getRequest: () => ({ method: 'GET', headers: { authorization: `Bearer ${token}` } }),
            }),
            getHandler: () => QueueController.prototype.available,
            getClass: () => QueueController,
          } as unknown as ExecutionContext)
          .then(
            () => 200,
            (e: { status?: number }) => e.status,
          );
      expect(await allowed(idp.token({ roles: ['OPERATOR'] }))).toBe(200);
      expect(await allowed(idp.token({ roles: ['SUPERVISOR'] }))).toBe(200);
      expect(await allowed(idp.token({ roles: ['ADMIN'] }))).toBe(403);
      expect(await allowed(idp.token({ realm: 'consumers', roles: ['FAMILY'] }))).toBe(403);
    } finally {
      await idp.close();
    }
    await h.rows('DELETE FROM identity.operator');
    await h.rows(
      "INSERT INTO identity.operator (subject, display_name, last_seen_at) VALUES ('op-1', 'Ada', now()), ('op-2', 'Can', now())",
    );
    const res = await new QueueController(events, ho).available({
      user: { sub: 'op-1', roles: ['OPERATOR'] },
    } as never);
    expect(res).toEqual({ items: [{ subject: 'op-2', name: 'Can', openEvents: 0 }] });
  });

  it('devir hedefe teklif olur; kabul edilmezse kuyruğa döner; hedef müsait değilse olay devredende kalır', async () => {
    await operator('op-2');
    const id = await raise('SOS', 'pp-1');
    await events.claim(id, 'op-1');
    await expect(ho.handover(id, 'op-1', 'op-yok', 'vardiya sonu', at(1))).rejects.toMatchObject({ status: 409 });
    expect((await events.get(id)).operatorId).toBe('op-1');
    await ho.handover(id, 'op-1', 'op-2', 'vardiya sonu', at(1));
    expect(await events.get(id)).toMatchObject({ state: 'OPERATOR_ASSIGNED', operatorId: 'op-2' });
    await svc().run(at(22));
    expect(await events.get(id)).toMatchObject({ state: 'OPERATOR_QUEUE' });
  });

  it('teyitli acil devredilir: not kalır, hedefe teklif olur; açılınca teyit sürer', async () => {
    await operator('op-2');
    const id = await confirmed('CONFIRMED_EMERGENCY');
    await ho.handover(id, 'op-1', 'op-2', '112 aranacak', at(1));
    const ev = await events.get(id);
    expect(ev).toMatchObject({ state: 'OPERATOR_ASSIGNED', operatorId: 'op-2', priority: 1 });
    expect(ev.transitions).toContainEqual(expect.objectContaining({ to: 'OPERATOR_QUEUE', note: '112 aranacak' }));
    await new ChainService(h.db, events, loadProcedures('TR')).claim(id, 'op-2');
    expect(await events.get(id)).toMatchObject({ state: 'CONFIRMED_EMERGENCY', operatorId: 'op-2' });
  });

  it('devredilen teyitli acil kabul edilmezse kuyruğun başına döner', async () => {
    await operator('op-2');
    const id = await confirmed('CONFIRMED_EMERGENCY');
    await ho.handover(id, 'op-1', 'op-2', '112 aranacak', at(1));
    const s = new AssignmentService(h.db, events, { acceptSec: 20 }, undefined, h.outbox);
    await s.run(at(22));
    expect(await events.get(id)).toMatchObject({ state: 'OPERATOR_QUEUE', operatorId: undefined, headOfQueue: true });
    expect((await alerts()).map((x) => x.code)).toContain('O-ASSIGN-MISSED');
  });

  /** op-1'in elinde teyitli olay; `state` DISPATCH ise 112 bildirilmiş. */
  async function confirmed(state: 'CONFIRMED_EMERGENCY' | 'DISPATCH') {
    const id = await raise('SOS', 'pp-1');
    const chain = new ChainService(h.db, events, loadProcedures('TR'));
    let v = await chain.claim(id, 'op-1');
    v = await chain.stepResult(id, v.chain!.current!, 'op-1', { result: 'REACHED', assessment: 'EMERGENCY' });
    if (state === 'DISPATCH')
      await chain.stepResult(id, v.chain!.steps.find((s) => s.kind === 'CALL_112')!.n, 'op-1', { result: 'REACHED' });
    expect((await events.get(id)).state).toBe(state);
    return id;
  }
  const lockLost = async () => (await alerts()).filter((a) => a.code === 'O-LOCK-LOST');

  it.each([
    ['CONFIRMED_EMERGENCY', 'OPERATOR_QUEUE'],
    ['DISPATCH', 'DISPATCH'],
  ] as const)('%s olay null ile bırakılırsa %s durumunda sahipsiz kalır ve herkes uyarılır', async (state, after) => {
    const id = await confirmed(state);
    await ho.handover(id, 'op-1', null, 'mola', at(1));
    expect(await events.get(id)).toMatchObject({ state: after, operatorId: undefined });
    expect(await lockLost()).toMatchObject([{ eventId: id, operatorId: 'op-1' }]);
  });

  /** Hedef, ilk denetimle teklif arasında başka teklif alır. */
  const targetTakenMeanwhile = () => {
    const unclaim = events.unclaim.bind(events);
    events.unclaim = async (...a: Parameters<EventService['unclaim']>) => {
      const r = await unclaim(...a);
      await h.rows(
        `INSERT INTO event.assignment (event_id, operator_id, offered_at, expires_at)
         VALUES (gen_random_uuid(), 'op-2', $1, $2)`,
        [at(1), at(21)],
      );
      return r;
    };
  };

  it.each(['CONFIRMED_EMERGENCY', 'DISPATCH'] as const)(
    '%s olayın hedefi bu arada dolduysa 409; olay devredende (ya da amir aldıysa eski operatörde) kalır',
    async (state) => {
      await operator('op-2');
      const id = await confirmed(state);
      targetTakenMeanwhile();
      await expect(ho.handover(id, 'op-1', 'op-2', 'not', at(1))).rejects.toMatchObject({ status: 409 });
      expect(await events.get(id)).toMatchObject({ state, operatorId: 'op-1' });
      await h.rows('DELETE FROM event.assignment');
      await expect(ho.assign(id, 'op-2', 'sup-1', at(1))).rejects.toMatchObject({ status: 409 });
      expect((await events.get(id)).operatorId).toBe('op-1');
      expect(await lockLost()).toEqual([]);
    },
  );

  it('teyitli olay geri de verilemezse sahipsiz kaldığı uyarılır', async () => {
    await operator('op-2');
    const id = await confirmed('DISPATCH');
    targetTakenMeanwhile();
    events.operate = () => Promise.reject(new Error('veritabanı'));
    await expect(ho.handover(id, 'op-1', 'op-2', 'not', at(1))).rejects.toThrow('veritabanı');
    expect(await lockLost()).toMatchObject([{ eventId: id, operatorId: 'op-1' }]);
  });

  it('teyitsiz olayın hedefi bu arada dolduysa olay kuyruktadır, devir başarılıdır', async () => {
    await operator('op-2');
    const id = await raise('SOS', 'pp-1');
    await events.claim(id, 'op-1');
    targetTakenMeanwhile();
    await ho.handover(id, 'op-1', 'op-2', 'not', at(1));
    expect(await events.get(id)).toMatchObject({ state: 'OPERATOR_QUEUE' });
    expect(await lockLost()).toEqual([]);
  });

  it('olayı kuyruğa bırakan operatöre, başka uygun operatör varken otomatik atama geri vermez', async () => {
    await enable();
    await operator('op-1', { idleSec: 9000 }); // en uzun boşta: normalde ilk o
    await operator('op-2', { idleSec: 10 });
    const id = await raise('SOS', 'pp-1');
    await events.claim(id, 'op-1');
    await ho.handover(id, 'op-1', null, 'mola', new Date());
    await h.rows("UPDATE identity.operator SET last_seen_at = now() + interval '1 second'");
    await svc().run(new Date());
    expect((await events.get(id)).operatorId).toBe('op-2');
  });
});
