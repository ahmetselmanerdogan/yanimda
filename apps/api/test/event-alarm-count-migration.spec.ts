import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { down, migrate } from '../src/db/migrate';
import { createHarness, type Harness } from './support/harness';

/** 0050 göçü: açık alarm olayının sayaçları doldurulur, kapalı ve alarm olmayan olaya dokunulmaz; geri alınabilir. */
let h: Harness;
beforeAll(async () => {
  h = await createHarness();
});
afterAll(async () => {
  await h.close();
});

const columns = async () =>
  (
    await h.rows<{ c: string }>(
      `SELECT column_name AS c FROM information_schema.columns WHERE table_schema = 'event' AND table_name = 'event'
         AND column_name IN ('alarm_count', 'last_alarm_source') ORDER BY 1`,
    )
  ).map((r) => r.c);

describe('0050 alarm sayacı', () => {
  it('geri al → kolonlar yok; ileri al → açık alarm olayları dolu', async () => {
    const [{ n }] = await h.rows<{ n: number }>(
      "SELECT count(*)::int AS n FROM public.schema_migrations WHERE name >= '0050'",
    );
    await down(h.exec, n);
    expect(await columns()).toEqual([]);
    const ekle = (kisi: string, tur: string, durum: string) =>
      h.rows(
        `INSERT INTO event.event (id, protected_person_id, type, priority, state, source_signal_ids)
         VALUES (gen_random_uuid(), $1, $2, 1, $3, ARRAY['a', 'b', 'c'])`,
        [kisi, tur, durum],
      );
    await ekle('acik-sos', 'SOS', 'CONTACT_CHAIN');
    await ekle('acik-geri-arama', 'CALLBACK', 'OPERATOR_QUEUE');
    await ekle('kapali-dusme', 'FALL', 'CLOSED');
    await migrate(h.exec);
    expect(await columns()).toEqual(['alarm_count', 'last_alarm_source']);
    expect(
      await h.rows(
        'SELECT protected_person_id AS p, alarm_count AS n, last_alarm_source AS s FROM event.event ORDER BY 1',
      ),
    ).toEqual([
      { p: 'acik-geri-arama', n: 0, s: 0 },
      { p: 'acik-sos', n: 1, s: 3 },
      { p: 'kapali-dusme', n: 0, s: 0 },
    ]);
  });
});
