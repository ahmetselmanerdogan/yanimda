import { randomUUID } from 'node:crypto';

import type { KafkaEnvelope, Signal } from '@yanimda/contracts';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { bus } from '../src/common/bus';
import { OutboxBus } from '../src/common/outbox';
import { InMemoryTimers } from '../src/common/timers/memory-timers';
import { createDb, createPool, pgExecutor } from '../src/db/client';
import { migrate } from '../src/db/migrate';
import { EventService } from '../src/modules/event/event.service';
import { AssignmentService } from '../src/modules/queue/assignment.service';
import { InboundService } from '../src/modules/telephony/inbound.service';
import { TelephonyService } from '../src/modules/telephony/telephony.service';
import { sig } from './support/harness';

/**
 * T-104 (E2) gerçek yarış: PGlite tek bağlantılıdır, eşzamanlı turlar orada sıraya girer; satır kilidi ancak iki ayrı
 * bağlantıda sınanır. `PG_TEST_URL` (CI servis konteyneri; kullanıcı veritabanı açabilmeli) yoksa atlanır. Test kendi
 * veritabanını açar ve siler.
 */
const URL_ = process.env.PG_TEST_URL;
const ROUNDS = 25;

describe.skipIf(!URL_)('iki API sunucusu, gerçek Postgres', () => {
  const name = `race_${randomUUID().replaceAll('-', '')}`;
  let admin: Pool;
  const pools: Pool[] = [];
  let servers: { events: EventService; assign: AssignmentService; inbound: InboundService }[];

  beforeAll(async () => {
    admin = new Pool({ connectionString: URL_, max: 1 });
    await admin.query(`CREATE DATABASE ${name}`);
    const url = new URL(URL_!);
    url.pathname = `/${name}`;
    for (let i = 0; i < 2; i++) pools.push(createPool(url.toString()));
    const c = await pools[0]!.connect();
    await migrate(pgExecutor(c)).finally(() => c.release());
    await pools[0]!.query(
      "INSERT INTO event.supervisor_flag (key, enabled, changed_by) VALUES ('auto_assign', true, 'sup')",
    );
    servers = pools.map((p) => {
      const db = createDb(p);
      const outbox = new OutboxBus(db);
      const events = new EventService(db, outbox, new InMemoryTimers());
      return {
        events,
        assign: new AssignmentService(db, events, { acceptSec: 20 }, undefined, outbox),
        inbound: new InboundService(db, outbox, new TelephonyService(db, outbox, null, null, {}), null, null, {}),
      };
    });
    servers[0]!.events.onModuleInit();
  });
  afterAll(async () => {
    servers?.[0]?.events.onModuleDestroy();
    await Promise.all(pools.map((p) => p.end()));
    await admin?.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await admin?.end();
  });

  const q = async <T>(text: string, params: unknown[] = []) => (await pools[0]!.query(text, params)).rows as T[];
  const later = (s: number) => new Date(Date.now() + s * 1000);

  /** İki teklif aynı anda düşer; `spare` varsa üçüncü operatör müsaittir. */
  async function round(spare: boolean) {
    await q('TRUNCATE event.assignment, event.transition, event.event, identity.operator CASCADE');
    const names = spare ? ['op-1', 'op-2', 'op-3'] : ['op-1', 'op-2'];
    for (const [i, s] of names.entries())
      await q(
        `INSERT INTO identity.operator (subject, kind, status, status_at, last_seen_at)
         VALUES ($1, 'OPERATOR', 'AVAILABLE', now() - make_interval(hours => $2), now() + interval '1 minute')`,
        [s, 3 - i],
      );
    for (const p of ['pp-1', 'pp-2'])
      await bus.deliver<Signal>('signal.received', {
        payload: sig('SOS', { protectedPersonId: p }),
      } as unknown as KafkaEnvelope<Signal>);
    expect((await servers[0]!.assign.run(later(0))).assigned).toBe(2);
    const [a, b] = await q<{ operator_id: string; event_id: string }>(
      'SELECT operator_id, event_id FROM event.assignment ORDER BY id',
    );
    expect([a!.operator_id, b!.operator_id].sort()).toEqual(['op-1', 'op-2']);
    await q("UPDATE event.supervisor_flag SET enabled = false WHERE key = 'auto_assign'"); // yalnız süre dolumu
    await Promise.all(servers.map((s) => s.assign.run(later(21))));
    await q("UPDATE event.supervisor_flag SET enabled = true WHERE key = 'auto_assign'");
    expect(await q("SELECT 1 FROM event.assignment WHERE outcome = 'MISSED'")).toHaveLength(2);
    return (await q<{ status: string }>('SELECT status FROM identity.operator ORDER BY subject')).map((r) => r.status);
  }

  it('iki operatör aynı anda kaçırır: her turda tam biri müsait kalır, kilitlenme yok', async () => {
    for (let i = 0; i < ROUNDS; i++) expect((await round(false)).sort()).toEqual(['AVAILABLE', 'BREAK']);
  }, 120_000);

  /** İki müsait operatör; op-1'e giden teklif düşmek üzere. */
  async function pair() {
    await q('TRUNCATE event.assignment, event.transition, event.event, identity.operator CASCADE');
    for (const s of ['op-1', 'op-2'])
      await q(
        `INSERT INTO identity.operator (subject, kind, status, status_at, last_seen_at)
         VALUES ($1, 'OPERATOR', 'AVAILABLE', now() - interval '1 hour', now() + interval '1 minute')`,
        [s],
      );
  }
  const available = async () =>
    (await q<{ subject: string }>("SELECT subject FROM identity.operator WHERE status = 'AVAILABLE'")).length;

  it('iki operatör aynı anda molaya basar: her turda tam biri kalır, kilitlenme yok', async () => {
    for (let i = 0; i < ROUNDS; i++) {
      await pair();
      const r = await Promise.allSettled(
        servers.map((s, n) => s.inbound.takeBreak(`op-${n + 1}`, undefined, later(0))),
      );
      expect(r.map((x) => x.status).sort()).toEqual(['fulfilled', 'rejected']);
      expect(await available()).toBe(1);
    }
  }, 120_000);

  it('biri molaya basarken öteki teklifi kaçırır: biri müsait kalır, kilitlenme yok', async () => {
    for (let i = 0; i < ROUNDS; i++) {
      await pair();
      await q("UPDATE identity.operator SET status = 'BREAK' WHERE subject = 'op-2'");
      await bus.deliver<Signal>('signal.received', {
        payload: sig('SOS', { protectedPersonId: 'pp-1' }),
      } as unknown as KafkaEnvelope<Signal>);
      expect((await servers[0]!.assign.run(later(0))).assigned).toBe(1);
      await q("UPDATE identity.operator SET status = 'AVAILABLE' WHERE subject = 'op-2'");
      await q("UPDATE event.supervisor_flag SET enabled = false WHERE key = 'auto_assign'");
      const r = await Promise.allSettled([
        servers[0]!.assign.run(later(21)),
        servers[1]!.inbound.takeBreak('op-2', undefined, later(21)),
      ]);
      await q("UPDATE event.supervisor_flag SET enabled = true WHERE key = 'auto_assign'");
      expect(r[0]).toMatchObject({ status: 'fulfilled', value: { missed: 1 } });
      expect(await available()).toBe(1);
    }
  }, 120_000);

  it('T-113: bağlantısı kopan operatör teklifi kaçırırken molaya basar: satırlar aynı sırada kilitlenir, kilitlenme yok', async () => {
    await pair();
    await q(
      `INSERT INTO identity.operator (subject, kind, status, status_at, last_seen_at)
       VALUES ('op-3', 'OPERATOR', 'BREAK', now(), now() + interval '1 minute')`,
    );
    await q("UPDATE identity.operator SET status = 'BREAK' WHERE subject = 'op-2'");
    await bus.deliver<Signal>('signal.received', {
      payload: sig('SOS', { protectedPersonId: 'pp-1' }),
    } as unknown as KafkaEnvelope<Signal>);
    expect((await servers[0]!.assign.run(later(0))).assigned).toBe(1);
    await q("UPDATE identity.operator SET status = 'AVAILABLE' WHERE subject <> 'op-1'");
    await q("UPDATE identity.operator SET last_seen_at = now() - interval '1 hour' WHERE subject = 'op-1'");
    await q("UPDATE event.supervisor_flag SET enabled = false WHERE key = 'auto_assign'");

    // op-2'nin satırı tutulurken iki işlem de başlar: biri op-1'i sona bırakıyorsa ötekiyle birbirini bekler.
    const holder = await pools[0]!.connect();
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    await holder.query('BEGIN');
    await holder.query("SELECT 1 FROM identity.operator WHERE subject = 'op-2' FOR UPDATE");
    const both = Promise.allSettled([
      servers[0]!.assign.run(later(21)),
      sleep(300).then(() => servers[1]!.inbound.takeBreak('op-1', undefined, later(21))),
    ]);
    await sleep(700);
    await holder.query('COMMIT');
    holder.release();
    const [run, brk] = await both;
    await q("UPDATE event.supervisor_flag SET enabled = true WHERE key = 'auto_assign'");
    expect(run).toMatchObject({ status: 'fulfilled', value: { missed: 1 } });
    expect(brk!.status).toBe('fulfilled');
    expect(await q("SELECT subject FROM identity.operator WHERE status = 'AVAILABLE' ORDER BY subject")).toEqual([
      { subject: 'op-2' },
      { subject: 'op-3' },
    ]);
  }, 60_000);

  it('üçüncü operatör müsaitse ikisi de molaya alınır', async () => {
    for (let i = 0; i < ROUNDS; i++) expect(await round(true)).toEqual(['BREAK', 'BREAK', 'AVAILABLE']);
  }, 120_000);
});
