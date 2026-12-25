import type { KafkaEnvelope, Signal } from '@yanimda/contracts';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { bus } from '../src/common/bus';
import { ChainService } from '../src/modules/chain/chain.service';
import { LadderService } from '../src/modules/chain/ladder.service';
import { loadProcedures } from '../src/modules/chain/procedures';
import type { EventService } from '../src/modules/event/event.service';
import { loadRulePack, staticRules } from '../src/modules/event/rules.loader';
import { queueRow } from '../src/modules/queue/queue-view';
import { createHarness, type Harness, sig } from './support/harness';

/**
 * T-113 denetim 3: "kişiye ulaşıldı"nın tek tanımı. 112 süresi taraması (O-112-DEADLINE), kapanış denetimi (gerekçesiz
 * "iyi"), olay görünümü (`personReached`), kuyruk satırı ve konsoldaki geri sayım aynı cevabı verir.
 */
const OP = 'op-1';
const pack = loadRulePack();
let h: Harness;
let events: EventService;
let chain: ChainService;
let ladder: LadderService;
beforeAll(async () => {
  h = await createHarness();
});
beforeEach(async () => {
  await h.reset();
  events = h.events();
  chain = new ChainService(h.db, events, loadProcedures('TR'));
  ladder = new LadderService(h.db, h.outbox, staticRules(pack));
});
afterAll(async () => {
  await h.close();
});

/** Üstlenilmiş SOS; alarm 170 sn önce kuyruğa düşmüş (112 sınırı 180 sn). */
async function sos() {
  await bus.deliver<Signal>('signal.received', { payload: sig('SOS') } as unknown as KafkaEnvelope<Signal>);
  const id = (await events.all()).find((e) => e.state !== 'CLOSED')!.id;
  await h.pg.query("UPDATE event.transition SET at = at - interval '170 seconds' WHERE event_id = $1", [id]);
  await h.pg.query("UPDATE event.event SET escalated_at = escalated_at - interval '170 seconds' WHERE id = $1", [id]);
  await chain.claim(id, OP);
  return id;
}
type Evidence = (id: string, ago: number) => Promise<unknown>;
const step =
  (target: string, assessment: string | null, withPerson: boolean | null = null): Evidence =>
  (id, ago) =>
    h.pg.query(
      `UPDATE chain.chain_step s SET result = 'REACHED', assessment = $2, with_person = $3,
         completed_at = now() - make_interval(secs => $4)
       FROM chain.chain_run r WHERE r.id = s.run_id AND r.event_id = $1
         AND s.n = (SELECT min(x.n) FROM chain.chain_step x WHERE x.run_id = r.id AND x.target = $5)`,
      [id, assessment, withPerson, ago, target],
    );
const prompt =
  (answer: string): Evidence =>
  (id, ago) =>
    h.pg.query(
      `INSERT INTO event.device_prompt (id, event_id, device_id, sent_at, until, delivered, answer, answered_at)
       VALUES (gen_random_uuid(), $1, 'dev-1', now() - interval '10 minutes', now(), true, $2,
               now() - make_interval(secs => $3))`,
      [id, answer, ago],
    );
/** `left`: arama kaç sn önce bitti; null = sürüyor. */
const inbound =
  (role: string | null, left: number | null = null): Evidence =>
  (id, ago) =>
    h.pg.query(
      `INSERT INTO telephony.inbound_call (id, provider, provider_call_id, event_id, caller_role, status, answered_at, ended_at)
       VALUES (gen_random_uuid(), 'fake', gen_random_uuid()::text, $1, $2, 'completed',
               now() - make_interval(secs => $3), now() - make_interval(secs => $4))`,
      [id, role, ago, left],
    );

/** Dört yerin cevabı. */
async function verdict(id: string) {
  const view = await chain.get(id);
  const row = queueRow((await events.queueItem(id))!, pack);
  await ladder.sweep(new Date(Date.now() + 20_000));
  const alarms = await h.rows(
    "SELECT 1 FROM event.supervisor_alert WHERE event_id = $1 AND code = 'O-112-DEADLINE' AND resolved_at IS NULL",
    [id],
  );
  const closed = await chain.close(id, OP, { outcome: 'OK' }).then(
    () => true,
    (e: { response?: { code?: string } }) => {
      expect(e.response?.code).toBe('O-ERR-CLOSE-REASON');
      return false;
    },
  );
  return {
    view: view.personReached,
    row: row.personReached,
    sweep: !alarms.length,
    closes: closed,
    noCountdown: view.ladder.call112DeadlineAt === null && row.call112DeadlineAt === null,
    counting: view.ladder.call112DeadlineAt !== null && row.call112DeadlineAt !== null,
  };
}
const REACHED = { view: true, row: true, sweep: true, closes: true, noCountdown: true, counting: false };
const NOT_REACHED = { view: false, row: false, sweep: false, closes: false, noCountdown: false, counting: true };

describe('kişiye ulaşıldı: tarama = kapanış = görünüm = geri sayım', () => {
  const YES: [string, Evidence][] = [
    ['cihaz adımı ulaşıldı, durumu soruldu', step('WATCH', 'OK')],
    ['yanındaki yakını "iyi" dedi', step('CONTACT', 'OK', true)],
    ['cihaz sorusuna "İyiyim"', prompt('OK')],
    ['kişinin cevaplanan gelen araması', inbound('ELDER')],
    ['kişinin bitmiş gelen araması', inbound('ELDER', 5)],
  ];
  it.each(YES)('%s → evet', async (_ad, evidence) => {
    const id = await sos();
    await evidence(id, 30);
    expect(await verdict(id)).toEqual(REACHED);
  });

  it.each(YES.filter(([ad]) => !ad.includes('bitmiş')))('%s, ama yeni alarmdan önce → hayır', async (_ad, evidence) => {
    const id = await sos();
    await evidence(id, 300);
    expect(await verdict(id)).toEqual(NOT_REACHED);
  });

  it.each([
    ['hiçbir şey yok', async () => undefined],
    ['cihaz adımı ulaşıldı ama değerlendirilmedi', step('WATCH', null)],
    ['yakını "iyi" dedi, yanında değil', step('CONTACT', 'OK', false)],
    ['yakınının yanında olup olmadığı bilinmiyor', step('CONTACT', 'OK')],
    ['cihaz sorusuna yardım', prompt('HELP')],
    ['tanınmayan arayan', inbound(null)],
    ['yakının gelen araması', inbound('CONTACT')],
  ] as [string, Evidence][])('%s → hayır', async (_ad, evidence) => {
    const id = await sos();
    await evidence(id, 30);
    expect(await verdict(id)).toEqual(NOT_REACHED);
  });

  it('"İyiyim"den sonra yardım istendiyse → hayır', async () => {
    const id = await sos();
    await prompt('OK')(id, 60);
    await prompt('HELP')(id, 30);
    expect(await verdict(id)).toEqual(NOT_REACHED);
  });

  it('arama alarmdan önce açıldı, alarmdan sonra bitti (görüşürken açılan olay) → evet', async () => {
    const id = await sos();
    await inbound('ELDER', 60)(id, 300);
    expect(await verdict(id)).toEqual(REACHED);
  });

  it('kişi "acil" dedi: ulaşıldı ama geri sayım 112 bildirilene kadar sürer', async () => {
    const id = await sos();
    const n = (await chain.get(id)).chain!.current!;
    const r = await chain.stepResult(id, n, OP, { result: 'REACHED', assessment: 'EMERGENCY' });
    expect(r).toMatchObject({ personReached: true, ladder: { call112DeadlineAt: expect.any(String) } });
    expect(queueRow((await events.queueItem(id))!, pack).call112DeadlineAt).toEqual(expect.any(String));
  });
});
