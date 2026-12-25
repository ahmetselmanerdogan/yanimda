import type { KafkaEnvelope, Signal } from '@yanimda/contracts';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { bus } from '../src/common/bus';
import { raiseSupervisorAlert } from '../src/common/supervisor-alert';
import { InMemoryTimers } from '../src/common/timers/memory-timers';
import type { EventService } from '../src/modules/event/event.service';
import { AlertsService } from '../src/modules/metrics/alerts.service';
import { claimSlaSec } from '../src/modules/metrics/sla';
import { createHarness, type Harness, sig } from './support/harness';

/**
 * Kalıcı amir uyarıları (gece karar 2): her supervisor.alert kalıcı, tekrar teslimde tek; "gördüm" audit'li; öncelik
 * bazlı üstlenme hedefi aşılınca kuyruğa her girişte tek O-QUEUE-UNCLAIMED. T-104: müsait operatör yok, operatör yükü.
 */
let h: Harness;
let events: EventService;
let alerts: AlertsService;
beforeAll(async () => {
  h = await createHarness();
});
beforeEach(async () => {
  await h.reset();
  events = h.events(new InMemoryTimers());
  alerts = new AlertsService(h.db, h.outbox);
  alerts.subscribe(bus);
});
afterAll(async () => {
  await h.close();
});
const deliver = (kind: string, person: string) =>
  bus.deliver<Signal>('signal.received', {
    payload: sig(kind, { protectedPersonId: person }),
  } as unknown as KafkaEnvelope<Signal>);

describe('kalıcı amir uyarıları', () => {
  it('öncelik hedefleri: P1 10 sn, P2 30 sn, P3 2 dk, P4 10 dk', () => {
    expect([1, 2, 3, 4].map(claimSlaSec)).toEqual([10, 30, 120, 600]);
  });

  it('P1 hedefi aşınca tek O-QUEUE-UNCLAIMED (tekrar taramada yok); P4 1 dk beklerken yok', async () => {
    await deliver('SOS', 'pp-a');
    await deliver('CALLBACK_REQUEST', 'pp-b');
    const later = new Date(Date.now() + 60_000);
    expect(await alerts.sweep(later)).toBe(1);
    expect(await alerts.sweep(later)).toBe(0);
    await h.worker().drain(); // çekirdek şerit kaydı tekrar teslim gibi: aynı anahtar → tek satır
    const open = await alerts.list({ open: true });
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ code: 'O-QUEUE-UNCLAIMED', eventType: 'SOS' });
    expect(await alerts.sweep(new Date(Date.now() + 11 * 60_000))).toBe(1); // P4 10 dk sonra
  });

  it('olayı olmayan alarm: listede kişinin adı var; yayında, tabloda ve kişisi bilinmeyen uyarıda yok', async () => {
    const id = '0190b000-0000-7000-8000-0000000000a1';
    await h.rows("INSERT INTO profile.protected_person (id, display_name) VALUES ($1, 'Ayşe Y.')", [id]);
    const raise = (key: string, protectedPersonId?: string) =>
      h.db.transaction((tx) =>
        raiseSupervisorAlert(tx, h.outbox, {
          dedupeKey: key,
          code: 'O-ALARM-NO-EVENT',
          eventId: `signal:${key}`,
          eventType: 'SOS',
          at: new Date().toISOString(),
          ...(protectedPersonId ? { protectedPersonId } : {}),
        }),
      );
    await raise('a', id);
    await raise('b', 'pp-kayitsiz');
    await raise('c');
    const names = async () =>
      Object.fromEntries((await alerts.list({ open: true })).map((a) => [a.protectedPersonId, a.personName]));
    expect(await names()).toEqual({ [id]: 'Ayşe Y.', 'pp-kayitsiz': null, null: null });
    const row = (await alerts.list()).find((a) => a.protectedPersonId === id)!;
    expect(await alerts.ack(row.id, 'sup-1')).toMatchObject({ personName: 'Ayşe Y.' });
    const stored = await h.rows('SELECT * FROM event.supervisor_alert');
    const sent = await h.rows("SELECT envelope FROM event.outbox WHERE topic = 'supervisor.alert'");
    expect(sent).toHaveLength(3);
    expect(JSON.stringify([stored, sent])).not.toContain('Ayşe');
  });

  it('M-20: TEST → SOS yükseltmesi: üstlenme hedefi yükseltme anından (eski kuyruk girişi hemen uyarı vermez)', async () => {
    await deliver('TEST', 'pp-u');
    const [ev] = await events.all();
    const old = new Date(Date.now() - 30 * 60_000);
    await h.pg.query(`UPDATE event.transition SET at = $2 WHERE event_id = $1 AND to_state = 'OPERATOR_QUEUE'`, [
      ev!.id,
      old,
    ]);
    await h.pg.query('UPDATE event.event SET escalated_at = $2 WHERE id = $1', [ev!.id, old]);
    await deliver('SOS', 'pp-u');
    const up = new Date((await events.get(ev!.id)).escalatedAt!);
    expect((await events.get(ev!.id)).type).toBe('SOS');
    expect(await alerts.sweep(new Date(up.getTime() + 5_000))).toBe(0);
    expect(await alerts.sweep(new Date(up.getTime() + 11_000))).toBe(1);
    expect(await alerts.sweep(new Date(up.getTime() + 60_000))).toBe(0);
    const [a] = await h.rows<{ dedupe_key: string }>('SELECT dedupe_key FROM event.supervisor_alert');
    expect(a!.dedupe_key).toBe(`unclaimed:${ev!.id}:${up.toISOString()}`);
  });

  it('kilit düştü uyarısı outbox üzerinden kalıcı olur; gördüm audit, ikinci kez 409, olmayan 404', async () => {
    await deliver('SOS', 'pp-c');
    const [ev] = await events.all();
    await events.claim(ev!.id, 'op-1');
    await h.pg.query("UPDATE event.event SET lock_until = now() - interval '1 minute' WHERE id = $1", [ev!.id]);
    await events.releaseExpiredLocks();
    await h.worker().drain();
    await h.worker().drain();
    const [a] = (await alerts.list({ open: true })).filter((x) => x.code === 'O-LOCK-LOST');
    expect(a).toMatchObject({ eventId: ev!.id, operatorId: 'op-1' });
    const acked = await alerts.ack(a!.id, 'sup-1');
    expect(acked).toMatchObject({ ackedBy: 'sup-1' });
    expect((await alerts.list({ open: true })).find((x) => x.id === a!.id)).toBeUndefined();
    await expect(alerts.ack(a!.id, 'sup-1')).rejects.toMatchObject({ status: 409 });
    await expect(alerts.ack('01960000-0000-7000-8000-00000000ffff', 'sup-1')).rejects.toMatchObject({ status: 404 });
    const audit = await h.rows(
      "SELECT actor_id FROM audit.log WHERE action = 'supervisor.alert_acked' AND entity_id = $1",
      [a!.id],
    );
    expect(audit).toEqual([{ actor_id: 'sup-1' }]);
  });

  it('E1: kuyruğa dönen olay hedefini zaten aşmıştır → yeni girişte beklemeden uyarı, giriş başına bir', async () => {
    await deliver('SOS', 'pp-r');
    const [ev] = await events.all();
    const t0 = Date.parse(ev!.escalatedAt!);
    expect(await alerts.sweep(new Date(t0 + 11_000))).toBe(1);
    await events.claim(ev!.id, 'op-1');
    await events.unclaim(ev!.id, 'sup-1');
    expect(await alerts.sweep(new Date(t0 + 12_000))).toBe(1);
    expect(await alerts.sweep(new Date(t0 + 60_000))).toBe(0);
  });

  it('operasyon-10: bir operatörde ikiden çok açık P1/P2 → tek O-OPERATOR-OVERLOAD; üstlenme reddedilmez', async () => {
    for (const p of ['pp-1', 'pp-2', 'pp-3']) await deliver('SOS', p);
    const ids = (await events.all()).map((e) => e.id);
    await events.claim(ids[0]!, 'op-1');
    await events.claim(ids[1]!, 'op-1');
    await alerts.sweep();
    expect(await alerts.list()).toEqual([]);
    await events.claim(ids[2]!, 'op-1');
    await alerts.sweep();
    await alerts.sweep();
    expect(await alerts.list()).toMatchObject([
      { code: 'O-OPERATOR-OVERLOAD', operatorId: 'op-1', eventId: ids[2], persistent: false },
    ]);
  });

  it('olay olmayan kimlik (ortak cihaz uyarısı) görünümde null', async () => {
    await alerts.record({
      eventId: 'env-1',
      payload: { code: 'O-OEM-LATENCY', eventId: 'partner:acme', eventType: 'PARTNER', at: new Date().toISOString() },
    } as never);
    expect(await alerts.list()).toMatchObject([
      { code: 'O-OEM-LATENCY', eventId: null, resolvedAt: null, paymentRef: null },
    ]);
  });

  it('ödeme uyarısı: bakılacak kayıt paymentRef’te, olay ve kişi null; "Gördüm" kapatır', async () => {
    const at = new Date().toISOString();
    const alert = { code: 'O-PAYMENT-REVIEW', dedupeKey: 'k', eventId: 'payment:FAKE:evt-1', eventType: 'SYSTEM', at };
    await h.db.transaction((tx) => raiseSupervisorAlert(tx, h.outbox, alert as never));
    const [a] = await alerts.list({ open: true });
    expect(a).toMatchObject({
      code: 'O-PAYMENT-REVIEW',
      eventId: null,
      protectedPersonId: null,
      persistent: false,
      paymentRef: 'payment:FAKE:evt-1',
    });
    await alerts.ack(a!.id, 'sup-1');
    expect(await alerts.list({ open: true })).toEqual([]);
  });
});

describe('müsait operatör yok (T-104, sistem-8)', () => {
  const T0 = Date.parse('2026-12-01T10:00:00Z');
  const at = (s: number) => new Date(T0 + s * 1000);
  const operator = (subject: string, status: string, seen: number, statusAt = -600, kind = 'OPERATOR') =>
    h.rows(
      `INSERT INTO identity.operator (subject, kind, status, status_at, last_seen_at) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (subject) DO UPDATE SET status = EXCLUDED.status, status_at = EXCLUDED.status_at,
         last_seen_at = EXCLUDED.last_seen_at`,
      [subject, kind, status, at(statusAt), at(seen)],
    );
  const open = async () => (await alerts.list({ open: true })).map((a) => a.code);

  it('son müsait operatör gidince 30 sn sonra kalıcı uyarı; "Gördüm" kapatmaz; biri müsait olunca kapanır', async () => {
    await operator('op-1', 'AVAILABLE', 0);
    await operator('sup-1', 'AVAILABLE', 0, -600, 'SUPERVISOR'); // amir müsait operatör sayılmaz
    expect(await alerts.sweepOperators(at(10))).toBe(0);
    await operator('op-1', 'BREAK', 10, 10);
    expect(await alerts.sweepOperators(at(39))).toBe(0);
    expect(await alerts.sweepOperators(at(40))).toBe(1);
    expect(await alerts.sweepOperators(at(45))).toBe(0);
    const [a] = await alerts.list({ open: true });
    expect(a).toMatchObject({ code: 'O-NO-OPERATOR', eventId: null, eventType: 'SYSTEM', persistent: true });
    await alerts.ack(a!.id, 'sup-1');
    // moladan çevrim dışına geçiş aynı kesintidir: ikinci uyarı yok
    await operator('op-1', 'OFFLINE', 50, 60);
    expect(await alerts.sweepOperators(at(100))).toBe(0);
    expect(await open()).toEqual(['O-NO-OPERATOR']);
    await operator('op-2', 'AVAILABLE', 100);
    await alerts.sweepOperators(at(105));
    expect(await open()).toEqual([]);
    const call = await h.rows<{ dedupe_key: string }>('SELECT dedupe_key FROM event.oncall_call');
    expect(call).toHaveLength(1); // nöbetçi araması kesinti başına bir
  });

  it('bağlantısı kopan operatör 90 + 30 sn sonra; hiç operatör kaydı yoksa hemen', async () => {
    await operator('op-1', 'AVAILABLE', 0);
    expect(await alerts.sweepOperators(at(119))).toBe(0);
    expect(await alerts.sweepOperators(at(120))).toBe(1);
    await h.rows('TRUNCATE identity.operator, event.supervisor_alert');
    expect(await alerts.sweepOperators(at(200))).toBe(1);
  });
});
