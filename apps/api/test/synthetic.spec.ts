import { execFile } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';

import type { KafkaEnvelope, Signal } from '@yanimda/contracts';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { bus } from '../src/common/bus';
import { InMemoryTimers } from '../src/common/timers/memory-timers';
import type { EventService } from '../src/modules/event/event.service';
import { SyntheticController } from '../src/modules/metrics/metrics.module';
import { SyntheticService } from '../src/modules/metrics/synthetic.service';
import { AssignmentService } from '../src/modules/queue/assignment.service';
import { visibleQueue } from '../src/modules/queue/queue-view';
import { createHarness, type Harness, sig } from './support/harness';

/**
 * E5 (T-104): sentetik sonda gerçek cihaz yolunu ölçer ama operatör kuyruğunu doldurmaz; gerçek alarm hiç gizlenmez.
 */
const SYN = '0190a0b0-0000-7000-8000-00000000c001';
let h: Harness;
let events: EventService;
let syn: SyntheticService;
beforeAll(async () => {
  h = await createHarness();
});
beforeEach(async () => {
  await h.reset();
  events = h.events(new InMemoryTimers());
  syn = new SyntheticService(h.db, events, { SYNTHETIC_PERSON_IDS: ` ${SYN.toUpperCase()}, bozuk` });
});
afterAll(async () => {
  await h.close();
});

const deliver = async (kind: string, person: string, key = `k-${kind}-${person}`) => {
  const s = { ...sig(kind, { protectedPersonId: person, deviceId: 'syn-phone' }), idempotencyKey: key };
  await h.rows(
    `INSERT INTO signal.signal (time, device_id, protected_person_id, kind, idempotency_key, payload)
     VALUES (now(), $1, $2, $3, $4, '{}') ON CONFLICT DO NOTHING`,
    [s.deviceId, person, kind, key],
  );
  await bus.deliver<Signal>('signal.received', { payload: s } as unknown as KafkaEnvelope<Signal>);
};
const page = { limit: 50, offset: 0 };

describe('sentetik test olayı', () => {
  it('kuyrukta ve otomatik atamada görünmez; kuyruğa girişi ölçülür ve kendiliğinden kapanır', async () => {
    await deliver('TEST', SYN, 'synthetic-key-1');
    await deliver('TEST', 'pp-real');
    expect((await events.queuePage(page)).total).toBe(2);
    const q = await visibleQueue(events, page, syn);
    expect(q).toMatchObject({ total: 1 });
    expect(q.items).toHaveLength(1);

    await h.rows("INSERT INTO event.supervisor_flag (key, enabled) VALUES ('auto_assign', true)");
    for (const op of ['op-1', 'op-2'])
      await h.rows(
        "INSERT INTO identity.operator (subject, kind, status, last_seen_at) VALUES ($1, 'OPERATOR', 'AVAILABLE', now())",
        [op],
      );
    const assign = new AssignmentService(h.db, events, { acceptSec: 20 }, undefined, undefined, syn);
    expect(await assign.run()).toMatchObject({ assigned: 1 });

    const before = await syn.status('syn-phone', 'synthetic-key-1');
    expect(before.queuedAt).not.toBeNull();
    expect(before.closedAt).toBeNull();
    expect(await syn.closeQueued()).toBe(1);
    expect(await syn.closeQueued()).toBe(0);
    expect((await syn.status('syn-phone', 'synthetic-key-1')).closedAt).not.toBeNull();
    expect((await events.get(before.eventId!)).confirmedOutcome).toBe('TEST');
    // başka cihaz bu anahtarın sonucunu göremez
    expect((await syn.status('other', 'synthetic-key-1')).eventId).toBeNull();
    // sonraki tur yeni olay açar (bekleme süresi yok)
    await deliver('TEST', SYN, 'synthetic-key-2');
    expect((await syn.status('syn-phone', 'synthetic-key-2')).queuedAt).not.toBeNull();
  });

  it('listedeki kişinin gerçek alarmı görünür kalır ve kapatılmaz; test olayı alarma yükselirse de', async () => {
    await deliver('TEST', SYN);
    await deliver('SOS', SYN);
    expect(await syn.closeQueued()).toBe(0);
    expect(await visibleQueue(events, page, syn)).toMatchObject({ total: 1, items: [{ type: 'SOS', isTest: false }] });
  });

  it('yapılandırma boşsa hiçbir şey gizlenmez / kapatılmaz; sentetik olmayan kişinin cihazı 404 alır', async () => {
    const off = new SyntheticService(h.db, events, {});
    await deliver('TEST', SYN);
    expect((await visibleQueue(events, page, off)).total).toBe(1);
    expect(await off.closeQueued()).toBe(0);
    const c = new SyntheticController(syn);
    const req = (protectedPersonId: string) => ({
      headers: {},
      device: { deviceId: 'd', protectedPersonId, kind: 'x' },
    });
    await expect(c.status('synthetic-key-1', req('pp-real'))).rejects.toMatchObject({ status: 404 });
    await expect(c.status('synthetic-key-1', req(SYN))).resolves.toEqual({
      eventId: null,
      queuedAt: null,
      closedAt: null,
    });
  });
});

describe('infra/synthetic/probe.mjs', () => {
  const PROBE = join(__dirname, '../../../infra/synthetic/probe.mjs');
  let server: Server;
  let base: string;
  let signals: Record<string, unknown>[];
  let pushed: string;
  let mode: 'ok' | 'not-synthetic' | 'never-queued' | 'never-closed';
  beforeAll(async () => {
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (d) => (body += d));
      req.on('end', () => {
        const json = (code: number, b: unknown) => {
          res.writeHead(code, { 'content-type': 'application/json' });
          res.end(JSON.stringify(b));
        };
        const u = req.url!;
        if (u.endsWith('/openid-configuration')) return json(200, { token_endpoint: `${base}/token` });
        if (u === '/token') return json(200, { access_token: 't' });
        if (u === '/v1/ready') return json(200, {});
        if (u.startsWith('/metrics/')) {
          pushed = body;
          return json(200, {});
        }
        if (req.headers.authorization !== 'Bearer device-token') return json(401, {});
        if (u === '/v1/signals') {
          signals.push(...(JSON.parse(body) as Record<string, unknown>[]));
          return json(202, { accepted: 1, duplicates: 0, rejected: [] });
        }
        if (u.startsWith('/v1/ops/synthetic/')) {
          if (mode === 'not-synthetic') return json(404, {});
          const sent = signals.some((s) => u.endsWith(encodeURIComponent(s.idempotencyKey as string)));
          const at = new Date().toISOString();
          const queued = sent && mode !== 'never-queued';
          return json(200, {
            eventId: queued ? SYN : null,
            queuedAt: queued ? at : null,
            closedAt: queued && mode !== 'never-closed' ? at : null,
          });
        }
        return json(404, {});
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  beforeEach(() => {
    signals = [];
    pushed = '';
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  const run = (env: Record<string, string> = {}, args: string[] = []) =>
    new Promise<{ code: number; out: string }>((r) =>
      execFile(
        process.execPath,
        [PROBE, ...args],
        {
          env: {
            SYNTHETIC_API_URL: base,
            SYNTHETIC_OIDC_ISSUER: base,
            SYNTHETIC_CLIENT_ID: 'c',
            SYNTHETIC_CLIENT_SECRET: 'secret-value',
            SYNTHETIC_PERSON_IDS: SYN,
            SYNTHETIC_DEVICE_ID: '0190a0b0-0000-7000-8000-00000000d001',
            SYNTHETIC_DEVICE_TOKEN: 'device-token',
            SYNTHETIC_TIMEOUT_SEC: '1',
            SYNTHETIC_POLL_MS: '100',
            PUSHGATEWAY_URL: base,
            ...env,
          },
        },
        (e, stdout, stderr) => r({ code: (e as { code?: number } | null)?.code ?? 0, out: stdout + stderr }),
      ),
    );

  it('cihaz token’ıyla TEST sinyali gönderir, kuyruğa giriş süresini iter; sır log’a yazılmaz', async () => {
    mode = 'ok';
    const r = await run();
    expect(r).toMatchObject({ code: 0 });
    expect(signals).toMatchObject([{ kind: 'TEST', schemaVersion: 1, protectedPersonId: SYN }]);
    expect(pushed).toContain('synthetic_success 1');
    expect(pushed).toMatch(/synthetic_signal_to_queue_seconds \d/);
    expect(r.out).not.toMatch(/device-token|secret-value/);
    expect(r.out).not.toContain(SYN);
  });

  it('kişi sentetik işaretli değilse sinyal hiç gönderilmez', async () => {
    mode = 'not-synthetic';
    expect(await run()).toMatchObject({ code: 1 });
    expect(signals).toEqual([]);
    expect(pushed).toContain('synthetic_success 0');
  });

  it('kuyruğa girmezse ya da kapanmazsa başarısız; süre yalnız ölçüldüyse', async () => {
    mode = 'never-queued';
    expect(await run()).toMatchObject({ code: 1 });
    expect(pushed).toContain('synthetic_check_success{check="signal"} 0');
    expect(pushed).not.toContain('synthetic_signal_to_queue_seconds');
    mode = 'never-closed';
    expect(await run()).toMatchObject({ code: 1 });
    expect(pushed).toContain('synthetic_check_success{check="signal"} 1');
    expect(pushed).toContain('synthetic_check_success{check="cleanup"} 0');
  }, 15_000);

  it('--dry ağsız; cihaz bilgisi yoksa uyarır, gerçek turda başarısız', async () => {
    mode = 'ok';
    const none = { SYNTHETIC_DEVICE_ID: '', SYNTHETIC_DEVICE_TOKEN: '' };
    expect(await run(none, ['--dry'])).toMatchObject({ code: 0, out: expect.stringContaining('SYNTHETIC_DEVICE') });
    expect(await run(none)).toMatchObject({ code: 1 });
    expect(signals).toEqual([]);
  });
});
