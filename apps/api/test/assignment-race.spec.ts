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
  let servers: { events: EventService; assign: AssignmentService }[];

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
      return { events, assign: new AssignmentService(db, events, { acceptSec: 20 }, undefined, outbox) };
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

  it('üçüncü operatör müsaitse ikisi de molaya alınır', async () => {
    for (let i = 0; i < ROUNDS; i++) expect(await round(true)).toEqual(['BREAK', 'BREAK', 'AVAILABLE']);
  }, 120_000);
});
