import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { down, migrate } from '../src/db/migrate';
import { createHarness, type Harness } from './support/harness';

/**
 * 0043 (T-102): göçten önceki gelen aramalarda rol yoktu; kişi yalnız kendi numarasıyla eşleşirdi. Boş rol artık
 * "eşleşmedi" demektir ve kapanış denetiminde kişiyle konuşma sayılmaz, bu yüzden eski eşleşmeler doldurulur.
 */
let h: Harness;
beforeAll(async () => {
  h = await createHarness();
});
afterAll(async () => {
  await h.close();
});

describe('0043 gelen arama rolü', () => {
  it('geri alınır, yeniden uygulanır; eski eşleşen arama ELDER olur, eşleşmeyen boş kalır', async () => {
    const [{ n }] = await h.rows<{ n: number }>(
      "SELECT count(*)::int AS n FROM public.schema_migrations WHERE name >= '0043'",
    );
    await down(h.exec, n);
    for (const [sid, person] of [
      ['CA-matched', 'pp-1'],
      ['CA-stranger', null],
    ])
      await h.pg.query(
        `INSERT INTO telephony.inbound_call (id, provider, provider_call_id, protected_person_id)
         VALUES (gen_random_uuid(), 'fake', $1, $2)`,
        [sid, person],
      );
    await migrate(h.exec);
    expect(
      await h.rows(
        'SELECT provider_call_id AS sid, caller_role, candidate_ids FROM telephony.inbound_call ORDER BY provider_call_id',
      ),
    ).toEqual([
      { sid: 'CA-matched', caller_role: 'ELDER', candidate_ids: null },
      { sid: 'CA-stranger', caller_role: null, candidate_ids: null },
    ]);
  });
});
