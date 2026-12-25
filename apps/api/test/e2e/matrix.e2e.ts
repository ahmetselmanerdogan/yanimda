import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { TRANSITIONS } from '../../src/modules/event/event-state-machine';
import { hasRedisServer, type Stack, startStack, waitFor } from './infra';
import {
  coverage,
  type HttpFault,
  operators,
  play,
  program,
  retries,
  setup,
  snapshot,
  violations,
} from './scenario-matrix';

/**
 * T-100 rastgele senaryo matrisi: her tohum farklı bir kişi, cihaz sırası, gecikme, çift teslim ve operatör davranışı.
 * CI'da sabit küçük küme; geniş koşu: `MATRIX_SEED=1000 MATRIX_RUNS=400 pnpm --filter @yanimda/api test:matrix`.
 */
const FIRST = Number(process.env.MATRIX_SEED ?? 1);
const RUNS = Number(process.env.MATRIX_RUNS ?? 60);
/** Koşu sürerken kesilen parça: redis | db | api (kill -9), redis-sessiz (bağlı ama cevapsız). Boşsa kesinti yok. */
const FAULT = process.env.MATRIX_FAULT ?? '';
const PARALLEL = Number(process.env.MATRIX_PARALLEL ?? 40);

describe.skipIf(!hasRedisServer())('Senaryo matrisi', () => {
  let st: Stack;
  beforeAll(async () => {
    st = await startStack({
      timeScale: 0.1,
      env: {
        OPERATOR_LOCK_SEC: '6',
        OPERATOR_LOCK_URGENT_SEC: '6',
        RATE_LIMIT: 'off',
        ...(process.env.MATRIX_ENV ? JSON.parse(process.env.MATRIX_ENV) : {}),
      },
    });
  });
  afterAll(async () => {
    await st?.close();
  });

  it(`${RUNS} rastgele senaryo güvenlik kurallarını bozmaz (tohum ${FIRST}–${FIRST + RUNS - 1})`, async () => {
    const ps = Array.from({ length: RUNS }, (_, i) => program(FIRST + i));
    await setup(st, ps);
    const faults: HttpFault[] = [];
    const bots = operators(st, ps, faults);
    const probe: string[] = []; // kesinti sırasında hazırlık ucunun cevabı: kesinti gerçekten yaşandı mı
    const outage = (async () => {
      if (!FAULT) return;
      const silent = FAULT === 'redis-sessiz';
      const part = { redis: st.redis, 'redis-sessiz': st.redis, db: st.db, api: st.api }[FAULT];
      if (!part) throw new Error(`Bilinmeyen MATRIX_FAULT: ${FAULT}`);
      await new Promise((r) => setTimeout(r, 2_500));
      if (silent) part.freeze(true);
      else await part.stop(FAULT === 'db' ? 'SIGTERM' : 'SIGKILL'); // PGlite kill -9 ile veri dizinini bozar
      for (let i = 0; i < 8; i++) {
        const res = await fetch(`${st.api.base}/ready`).catch(() => null);
        const body = (await res?.json().catch(() => null)) as { status?: string } | null | undefined;
        probe.push(`${res?.status ?? 0} ${body?.status ?? ''}`.trim());
        await new Promise((r) => setTimeout(r, 500));
      }
      if (silent) part.freeze(false);
      else await part.start();
    })();
    const queue = [...ps];
    const sent = new Map<number, Awaited<ReturnType<typeof play>>>();
    await Promise.all(
      Array.from({ length: PARALLEL }, async () => {
        for (let p = queue.shift(); p; p = queue.shift()) sent.set(p.seed, await play(st, p));
      }),
    );
    await outage;
    await new Promise((r) => setTimeout(r, 25_000)); // sorular, sessiz soru, tarama payı, operatör robotu
    await bots.stop();
    await waitFor(
      async () =>
        (await st.query<{ n: number }>('SELECT count(*)::int n FROM event.outbox WHERE processed_at IS NULL'))[0].n ===
        0,
      60_000,
      'outbox boşalmadı',
    );
    const snap = await snapshot(st);
    const bad = ps
      .map((p) => ({ p, v: violations(p, sent.get(p.seed)!, snap, TRANSITIONS) }))
      .filter((x) => x.v.length)
      .map(({ p, v }) => ({ seed: p.seed, theme: p.theme, operator: p.operator, ihlal: v, adimlar: p.steps }));
    const dlq = await st.query('SELECT topic, last_error FROM event.outbox_dlq');
    const errors = readFileSync(join(st.dir, 'api.log'), 'utf8')
      .split('\n')
      .filter((l) => /\bERROR\b|"level":"error"/.test(l));
    const report = {
      kesinti: FAULT ? { parca: FAULT, hazirlik: probe, yenidenDeneme: retries } : null,
      kosu: RUNS,
      tohum: FIRST,
      ihlalli: bad,
      dlq,
      hatalar5xx: faults,
      apiHatalari: errors.slice(0, 20),
      kapsam: coverage(snap),
    };
    if (process.env.MATRIX_REPORT) {
      mkdirSync(dirname(process.env.MATRIX_REPORT), { recursive: true });
      writeFileSync(process.env.MATRIX_REPORT, JSON.stringify(report, null, 2));
    }
    expect(bad.map((b) => `${b.seed} ${b.theme}/${b.operator}: ${b.ihlal.join(' | ')}`)).toEqual([]);
    expect(dlq).toEqual([]);
    if (FAULT) {
      // Kesintide 5xx ve bağlantı hatası beklenir; kayıp / çift / takılı olay beklenmez.
      expect(probe.some((x) => x !== '200 ok')).toBe(true);
      return;
    }
    expect(faults).toEqual([]);
    expect(errors).toEqual([]);
  }, 900_000);
});
