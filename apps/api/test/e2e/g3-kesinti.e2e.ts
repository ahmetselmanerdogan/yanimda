import { createDevice } from '@yanimda/simulator';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { hasRedisServer, type Stack, startStack, waitFor } from './infra';

/** S-B-036: operatör zincirin ortasındayken süreç ölür ya da altyapı kesilir; yazılan adım kaybolmaz, iş sürer. */
const bekle = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe.skipIf(!hasRedisServer())('kesinti sırasında olay yürütme', () => {
  let st: Stack;
  beforeAll(async () => {
    st = await startStack();
  });
  afterAll(async () => {
    await st?.close();
  });

  const istek = async (op: string, method: string, yol: string, govde?: unknown) => {
    const r = await fetch(`${st.api.base}/events/${yol}`, {
      method,
      headers: st.op(op),
      ...(govde ? { body: JSON.stringify(govde) } : {}),
    });
    return { status: r.status, body: (await r.json().catch(() => null)) as Gorunum };
  };
  type Gorunum = {
    event: { state: string; operatorId?: string };
    chain: { current: number; steps: { n: number; result?: string }[] };
  };
  const sonuc = (id: string, op: string, n: number) =>
    istek(op, 'POST', `${id}/chain/steps/${n}/result`, { result: 'NO_ANSWER' });

  /** op-1 üstlenmiş ve 1. adıma "cevap yok" yazmış. */
  async function yurutulen(kisi: string) {
    const cihaz = createDevice({ api: st.api.base, person: kisi, device: `sim-${kisi}`, log: () => {} });
    await cihaz.send('SOS');
    const id = await waitFor(
      async () =>
        (
          await st.query<{ id: string }>(
            "SELECT id FROM event.event WHERE protected_person_id = $1 AND state = 'OPERATOR_QUEUE'",
            [kisi],
          )
        )[0]?.id,
      20_000,
      'SOS kuyrukta',
    );
    expect((await istek('op-1', 'POST', `${id}/claim`)).status).toBe(200);
    expect((await sonuc(id, 'op-1', 1)).status).toBe(200);
    return id;
  }
  const surer = async (id: string, op: string) => {
    const r = await sonuc(id, op, 2);
    expect(r.status).toBe(200);
    expect(r.body.event).toMatchObject({ state: 'CONTACT_CHAIN', operatorId: op });
    expect(r.body.chain.steps.slice(0, 2).map((s) => s.result)).toEqual(['NO_ANSWER', 'NO_ANSWER']);
    expect(r.body.chain.current).toBe(3);
  };

  it.each([5, 60])('S-B-036: API kill -9, %i sn kapalı (kilit 90 sn) → aynı operatör 2. adımdan sürer', async (sn) => {
    const id = await yurutulen(`pp-g3-api-${sn}`);
    await st.api.stop('SIGKILL');
    await bekle(sn * 1000);
    await st.api.start();
    await surer(id, 'op-1');
    expect(
      await st.query("SELECT 1 FROM event.supervisor_alert WHERE event_id = $1 AND code = 'O-LOCK-LOST'", [id]),
    ).toEqual([]);
  });

  it('S-B-036: kapalı süre kilitten uzun → olay kuyruğa döner, amire O-LOCK-LOST; yeni operatör 2. adımdan sürer', async () => {
    st.api.env.OPERATOR_LOCK_URGENT_SEC = '5';
    await st.api.stop();
    await st.api.start();
    const id = await yurutulen('pp-g3-uzun');
    await st.api.stop('SIGKILL');
    await bekle(8_000);
    st.api.env.OPERATOR_LOCK_URGENT_SEC = '90';
    await st.api.start();
    await waitFor(
      async () =>
        (await st.query<{ state: string }>('SELECT state FROM event.event WHERE id = $1', [id]))[0]?.state ===
        'OPERATOR_QUEUE',
      70_000,
      'kilidi dolan olay kuyruğa dönmedi',
    );
    const uyari = await st.query<{ operator_id: string }>(
      "SELECT operator_id FROM event.supervisor_alert WHERE event_id = $1 AND code = 'O-LOCK-LOST'",
      [id],
    );
    expect(uyari).toEqual([{ operator_id: 'op-1' }]);
    expect((await sonuc(id, 'op-1', 2)).status).toBe(409); // eski operatör sahip değil
    expect((await istek('op-2', 'POST', `${id}/claim`)).status).toBe(200);
    await surer(id, 'op-2');
  });

  it('S-B-036: Redis 5 sn kapalı → adım sonucu kesintide de yazılır', async () => {
    const id = await yurutulen('pp-g3-redis');
    await st.redis.stop();
    try {
      await bekle(1_000);
      await surer(id, 'op-1');
      await bekle(4_000);
    } finally {
      await st.redis.start();
    }
    expect((await sonuc(id, 'op-1', 3)).status).toBe(200);
  });

  it('S-B-036: Postgres 5 sn kapalı → istek 503, yazılmış sayılmaz; dönünce aynı istek bir kez işlenir', async () => {
    const id = await yurutulen('pp-g3-pg');
    await st.db.stop();
    try {
      expect((await sonuc(id, 'op-1', 2)).status).toBe(503);
      await bekle(5_000);
    } finally {
      await st.db.start();
    }
    const r = await waitFor(
      async () => {
        const x = await sonuc(id, 'op-1', 2);
        return x.status === 503 ? null : x;
      },
      30_000,
      'veritabanı dönünce istek geçmedi',
    );
    expect(r.status).toBe(200);
    expect(r.body.chain.current).toBe(3);
    const kayit = await st.query(
      "SELECT 1 FROM audit.log WHERE entity_id = $1 AND action = 'chain.step.result' AND data ->> 'n' = '2'",
      [id],
    );
    expect(kayit).toHaveLength(1);
  });
});
