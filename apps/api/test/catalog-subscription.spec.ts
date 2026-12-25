import type { KafkaEnvelope, Signal } from '@yanimda/contracts';
import { catalogs } from '@yanimda/messages';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { bus } from '../src/common/bus';
import { InMemoryTimers } from '../src/common/timers/memory-timers';
import { createHarness, type Harness, sig } from './support/harness';

/**
 * T-106 askıda ve iptalde ne olur: tek karar "yardım isteyen herkes karşılanır; izleme abonelikle çalışır".
 * Yaşlının cihazındaki metin, ailenin iptal ekranı ve olay motoru aynı şeyi söylemeli. Biri değişirse ötekiler de.
 */
const PERSON = '0190c0de-0000-7000-8000-0000000000aa';
let h: Harness;
beforeAll(async () => {
  h = await createHarness();
});
beforeEach(async () => {
  await h.reset();
});
afterAll(async () => {
  await h.close();
});

describe('abonelik askıda ya da iptal: yardım düğmesi', () => {
  it('metinler: koruma durdu, yardım düğmesi çalışır; "yardım çağıramaz" hiçbir metinde yok', () => {
    const text = (k: string) => catalogs.tr[k]!.text;
    for (const k of ['W-SUB-OFF', 'P-SUB-OFF', 'F-WEB-CANCELED']) {
      expect(text(k), k).toContain('Koruma durdu.');
      expect(text(k), k).toContain('Yardım düğmesi çalışır.');
    }
    expect(text('F-WEB-CANCEL-CONFIRM')).toContain('Koruma hemen durur. Yardım düğmesi çalışmaya devam eder.');
    const wrong = Object.entries(catalogs.tr).filter(([, v]) => /yardım çağıramaz|düğmesi çalışmaz/i.test(v.text));
    expect(wrong.map(([k]) => k)).toEqual([]);
  });

  it.each([
    ['askıda (ödeme bekleme süresi dolmuş)', 'PAST_DUE'],
    ['iptal', 'CANCELED'],
  ])('%s: SOS olay açar ve operatör kuyruğuna düşer', async (_n, status) => {
    await h.rows(`INSERT INTO profile.protected_person (id, display_name) VALUES ($1, 'Test')`, [PERSON]);
    await h.rows(
      `INSERT INTO profile.subscription (id, protected_person_id, plan, status, started_at, grace_until)
       VALUES (gen_random_uuid(), $1, 'MONTHLY', $2, now() - interval '60 days', now() - interval '20 days')`,
      [PERSON, status],
    );
    const events = h.events(new InMemoryTimers());
    await bus.deliver<Signal>('signal.received', {
      payload: sig('SOS', { protectedPersonId: PERSON }),
    } as unknown as KafkaEnvelope<Signal>);
    expect(await events.all()).toMatchObject([{ type: 'SOS', priority: 1, state: 'OPERATOR_QUEUE' }]);
  });
});
