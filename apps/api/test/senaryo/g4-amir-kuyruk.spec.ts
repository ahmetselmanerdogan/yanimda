import { randomUUID } from 'node:crypto';

import type { KafkaEnvelope, SupervisorAlert } from '@yanimda/contracts';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { bus } from '../../src/common/bus';
import type { AlertView } from '../../src/modules/metrics/alerts.service';
import { AssignmentService } from '../../src/modules/queue/assignment.service';
import { ScreeningService } from '../../src/modules/screening/screening.service';
import { FakeProvider } from '../../src/modules/telephony/fake-cpaas';
import { TelephonyService } from '../../src/modules/telephony/telephony.service';
import { WellnessService } from '../../src/modules/wellness/wellness.service';
import { as, MIN, SUP, World } from './g4-kurulum';

/** g4: amir uyarısı, yük altında kuyruk ve atama, düzenli arama ertelemesi, sesli ön eleme (S-B-094 … S-B-100). */
const w = new World();
beforeAll(() => w.open());
beforeEach(() => w.reset());
afterAll(() => w.close());

const sup = as(SUP, 'SUPERVISOR');
const alertRows = (code: string) =>
  w.h.rows<{ id: string; event_id: string }>('SELECT id, event_id FROM event.supervisor_alert WHERE code = $1', [code]);

describe('S-B-094 amir "gördüm"', () => {
  const raised = async () => {
    const { id } = await w.claimed('SOS');
    await w.closeEvent(id, { outcome: 'UNREACHABLE' });
    await w.drain();
    return (await alertRows('O-CLOSE-UNREACHABLE-NO-112'))[0]!.id;
  };
  const openIds = async () =>
    ((await w.api('GET', '/supervisor/alerts?open=1', undefined, sup)).body as unknown as AlertView[]).map((a) => a.id);
  const ack = (id: string, token: string) => w.api('POST', `/supervisor/alerts/${id}/ack`, undefined, token);

  it.each([
    ['SUPERVISOR', sup],
    ['ADMIN', as('adm-1', 'ADMIN')],
  ])('S-B-094: %s görür → açık listeden düşer, denetimde; ikinci kez 409', async (_ad, token) => {
    const id = await raised();
    expect(await openIds()).toEqual([id]);
    const first = await ack(id, token);
    expect(first.status).toBe(200);
    expect(first.body.ackedBy).toBe(token.split(':')[0]);
    expect(await openIds()).toEqual([]);
    const second = await ack(id, sup);
    expect([second.status, second.body.code]).toEqual([409, 'O-ERR-ALERT-ACKED']);
    expect(await w.audit(id, 'supervisor.alert_acked')).toMatchObject([{ actor_id: token.split(':')[0] }]);
  });

  it('S-B-094: OPERATOR 403, uyarı açık kalır; olmayan ve bozuk kimlik 404', async () => {
    const id = await raised();
    expect((await ack(id, as('op-1'))).status).toBe(403);
    expect((await w.api('GET', '/supervisor/alerts?open=1', undefined, as('op-1'))).status).toBe(403);
    expect(await openIds()).toEqual([id]);
    expect((await ack(randomUUID(), sup)).status).toBe(404);
    expect((await ack('x', sup)).status).toBe(404);
  });

  it('S-B-094: iki amir aynı anda → biri 200, öteki 409, tek denetim satırı', async () => {
    const id = await raised();
    const r = await Promise.all([ack(id, sup), ack(id, as('sup-2', 'SUPERVISOR'))]);
    expect(r.map((x) => x.status).sort()).toEqual([200, 409]);
    expect(await w.audit(id, 'supervisor.alert_acked')).toHaveLength(1);
  });
});

/** Otomatik atama turu (bayrak açık), süre `at`'e göre. */
const enableAutoAssign = () =>
  w.h.rows(`INSERT INTO event.supervisor_flag (key, enabled, changed_by) VALUES ('auto_assign', true, 'sup-1')
            ON CONFLICT (key) DO UPDATE SET enabled = true`);
const operator = (subject: string, idleSec = 600) =>
  w.h.rows(
    `INSERT INTO identity.operator (subject, display_name, kind, status, status_at, last_seen_at)
     VALUES ($1, $1, 'OPERATOR', 'AVAILABLE', now() - make_interval(secs => $2), now())`,
    [subject, idleSec],
  );
const assigner = () => new AssignmentService(w.h.db, w.s.events, { acceptSec: 20 }, undefined, w.h.outbox);

describe('S-B-095 uyarı iki kez teslim edilir', () => {
  /** Uyarıyı gerçek yoldan üretir. */
  const PRODUCE: Record<string, () => Promise<string>> = {
    'O-LOCK-LOST': async () => {
      const { id } = await w.claimed('SOS');
      await w.s.events.releaseExpiredLocks(new Date(Date.now() + 10 * MIN));
      return id;
    },
    'O-CLOSE-NO-112': async () => {
      const { id } = await w.inState('SOS', 'CONFIRMED_EMERGENCY');
      await w.closeEvent(id, { outcome: 'EMERGENCY' });
      return id;
    },
    'O-ASSIGN-MISSED': async () => {
      await enableAutoAssign();
      await operator('op-1');
      const { id } = await w.queued('SOS');
      await assigner().run();
      await assigner().run(new Date(Date.now() + 25_000));
      return id;
    },
    // Eski O-DISPATCH-NO-ARRIVAL'ın yerini alan kod.
    'O-DISPATCH-REMIND': async () => {
      const { id } = await w.inState('SOS', 'DISPATCH');
      // T-113: takip işi varış süresi (15 dk) dolmadan uyarı yazmaz.
      await w.h.pg.query("UPDATE event.dispatch SET notified_at = notified_at - interval '15 minutes'");
      await w.s.timers.fire(id, 'dispatch-check');
      return id;
    },
  };
  it.each(Object.keys(PRODUCE))('S-B-095: %s yeniden teslim edilir → tek kayıt', async (code) => {
    const id = await PRODUCE[code]!();
    await w.drain();
    expect((await alertRows(code)).map((r) => r.event_id)).toEqual([id]);
    const [row] = await w.h.rows<{ envelope: KafkaEnvelope<SupervisorAlert> }>(
      `SELECT envelope FROM event.outbox WHERE topic = 'supervisor.alert' AND envelope -> 'payload' ->> 'code' = $1`,
      [code],
    );
    // İşçi teslimden sonra, "işlendi" yazmadan öldü: aynı zarf yeniden (ve eşzamanlı) gelir.
    await Promise.all([1, 2, 3].map(() => bus.deliver('supervisor.alert', row!.envelope)));
    expect(await alertRows(code)).toHaveLength(1);
  });

  it('S-B-095: "görüldü" işaretli uyarı yeniden teslimle geri açılmaz', async () => {
    await PRODUCE['O-CLOSE-NO-112']!();
    await w.drain();
    const [a] = await alertRows('O-CLOSE-NO-112');
    await w.s.alerts.ack(a!.id, SUP);
    const [row] = await w.h.rows<{ envelope: KafkaEnvelope<SupervisorAlert> }>(
      `SELECT envelope FROM event.outbox WHERE topic = 'supervisor.alert' ORDER BY id DESC LIMIT 1`,
    );
    await bus.deliver('supervisor.alert', row!.envelope);
    expect(await w.s.alerts.list({ open: true })).toEqual([]);
  });
});

describe('S-B-097 aynı anda çok SOS', () => {
  it.each([50, 200, 1000])(
    'S-B-097: %i eşzamanlı SOS → kayıp yok, çift yok, hepsi P1 kuyrukta, 112 süresine göre sıralı, kişi başına tek yayın',
    async (n) => {
      const people = Array.from({ length: n }, () => randomUUID());
      const reply = await Promise.all(
        people.map((p, i) =>
          w.h.signals.accept([
            {
              schemaVersion: 1,
              idempotencyKey: `g4-yuk-${i}:${p}`,
              deviceId: `g4-yuk-${i}`,
              protectedPersonId: p,
              kind: 'SOS',
              occurredAt: new Date().toISOString(),
            },
          ]),
        ),
      );
      expect(reply.every((r) => r.accepted === 1)).toBe(true);
      await w.drain();
      const evs = await w.h.rows<{ protected_person_id: string; state: string; priority: number }>(
        'SELECT protected_person_id, state, priority FROM event.event',
      );
      expect(evs.map((e) => e.protected_person_id).sort()).toEqual([...people].sort());
      expect(new Set(evs.map((e) => `${e.state}:${e.priority}`))).toEqual(new Set(['OPERATOR_QUEUE:1']));

      const page = await w.api<{ items: { eventId: string; call112DeadlineAt: string }[]; total: number }>(
        'GET',
        '/queue?limit=200',
      );
      expect(page.body.total).toBe(n);
      expect(new Set(page.body.items.map((i) => i.eventId)).size).toBe(Math.min(n, 200));
      const deadlines = page.body.items.map((i) => Date.parse(i.call112DeadlineAt));
      expect(deadlines).toEqual([...deadlines].sort((a, b) => a - b));
      const [dlq] = await w.h.rows<{ n: number }>('SELECT count(*)::int AS n FROM event.outbox_dlq');
      expect(dlq!.n).toBe(0);
      const queuedMsgs = (await w.outbox('event.transitioned')).filter((p) => p.to === 'OPERATOR_QUEUE');
      expect(new Set(queuedMsgs.map((p) => p.eventId)).size).toBe(n);
      expect(queuedMsgs).toHaveLength(n);
    },
    300_000,
  );

  it('S-B-097: aynı anda SOS veren kişilerin ailelerine tek F-EVT-SOS seti planlanır', async () => {
    w.withNotify();
    const people = await Promise.all(Array.from({ length: 10 }, () => w.familyPerson()));
    await Promise.all(people.map((p) => w.send('SOS', { protectedPersonId: p })));
    for (const p of people) {
      const sent = await w.planned((await w.openEvent(p)).id);
      expect(sent).toEqual(['F-EVT-SOS:PUSH', 'F-EVT-SOS:SMS', 'F-EVT-SOS:SMS', 'F-EVT-SOS:VOICE']);
    }
  });
});

describe('S-B-098 aşırı yükte atama', () => {
  /** Kuyruğa `n` olay: yalnız en yenisi P1 (önündeki hepsi daha eski P3). */
  async function backlog(n: number) {
    await w.h.rows(
      `INSERT INTO event.event (id, protected_person_id, type, priority, state, source_signal_ids, created_at, escalated_at)
       SELECT gen_random_uuid(), 'yuk-' || g, 'COVERAGE_GAP', 3, 'OPERATOR_QUEUE', ARRAY['yuk-' || g],
              now() - make_interval(mins => 600 - g), now() - make_interval(mins => 600 - g)
       FROM generate_series(1, $1::int) g`,
      [n - 1],
    );
    return (await w.queued('SOS')).id;
  }
  const assigned = () =>
    w.h.rows<{ id: string; priority: number; operator_id: string }>(
      `SELECT id::text AS id, priority, operator_id FROM event.event WHERE state = 'OPERATOR_ASSIGNED' ORDER BY priority`,
    );

  it.each([
    [30, 1],
    [30, 2],
    [200, 1],
    [200, 2],
    [201, 1],
    [201, 2],
  ])('S-B-098: kuyruk %i, operatör %i → en yeni P1 ilk atanır, kimseye iki olay verilmez', async (n, ops) => {
    await enableAutoAssign();
    for (let i = 0; i < ops; i++) await operator(`op-${i + 1}`, 600 + i);
    const sos = await backlog(n);
    expect(await assigner().run()).toEqual({ assigned: ops, missed: 0 });
    const got = await assigned();
    expect(got).toHaveLength(ops);
    expect(got[0]).toMatchObject({ id: sos, priority: 1 });
    expect(new Set(got.map((g) => g.operator_id)).size).toBe(ops);
    expect(await assigner().run()).toEqual({ assigned: 0, missed: 0 }); // operatör dolu: kalan kuyrukta bekler
  });

  it('S-B-098: kuyruk 201 iken sayfa 200 ile sınırlı, toplam 201; P1 ilk satırda; limit 201 → 400', async () => {
    const sos = await backlog(201);
    const page = await w.api<{ items: { eventId: string }[]; total: number }>('GET', '/queue?limit=200');
    expect([page.body.items.length, page.body.total]).toEqual([200, 201]);
    expect(page.body.items[0]!.eventId).toBe(sos);
    expect((await w.api('GET', '/queue?limit=201')).status).toBe(400);
  });

  it('S-B-098: taşma bayrağı yalnız işarettir: atama, sıra ve olaylar değişmez', async () => {
    await enableAutoAssign();
    await operator('op-1');
    const sos = await backlog(30);
    const r = await w.api('PUT', '/supervisor/overflow', { enabled: true }, sup);
    expect(r.status).toBe(200);
    expect(
      (await w.api<{ overflow: object }>('GET', '/supervisor/dashboard', undefined, sup)).body.overflow,
    ).toMatchObject({
      enabled: true,
      changedBy: SUP,
    });
    expect(await assigned()).toEqual([]);
    await assigner().run();
    expect((await assigned()).map((a) => a.id)).toEqual([sos]);
    expect((await w.api('PUT', '/supervisor/overflow', { enabled: true }, as('op-1'))).status).toBe(403);
  });

  // Kurul kararı (T-104): güvenli beklenti karşılandı; üstlenilmeyen P1'de aile ve amir haber alır.
  it('S-B-098: bütün operatörler doluyken gelen P1: 90 sn amir, 180 sn aileye F-NO-OPERATOR (sesli dahil)', async () => {
    w.withNotify();
    const { id } = await w.queued('SOS', {}, await w.familyPerson());
    await w.s.ladder.sweep(new Date(Date.now() + 100_000));
    expect(await w.alertsOf(id)).toContain('O-P1-UNCLAIMED');
    expect((await w.planned(id)).filter((x) => x.startsWith('F-NO-OPERATOR'))).toEqual([]);
    await w.s.ladder.sweep(new Date(Date.now() + 185_000));
    await w.s.ladder.sweep(new Date(Date.now() + 250_000));
    const sent = (await w.planned(id)).filter((x) => x.startsWith('F-NO-OPERATOR'));
    expect(sent).toEqual(['F-NO-OPERATOR:PUSH', 'F-NO-OPERATOR:SMS', 'F-NO-OPERATOR:SMS', 'F-NO-OPERATOR:VOICE']);
  });
});

describe('S-B-099 kuyrukta acil varken düzenli arama', () => {
  const OWNER = { kind: 'FAMILY' as const, id: 'fam-1' };
  const planAt = new Date('2026-11-11T05:00:00Z');
  /** Kuyrukta `priority` öncelikli olay ve zamanı gelmiş düzenli arama. */
  async function due(priority: number | null) {
    const wellness = new WellnessService(w.h.db, w.h.outbox, w.s.events, w.s.profile);
    wellness.subscribe(bus);
    const { id } = await w.s.profile.create(OWNER, { displayName: 'Ayşe Y.' });
    await wellness.setPlan(OWNER, id, { frequency: 'DAILY', localTime: '11:00', windowMin: 120 }, planAt);
    if (priority)
      await w.h.rows(
        `INSERT INTO event.event (id, protected_person_id, type, priority, state, source_signal_ids, escalated_at)
         VALUES (gen_random_uuid(), $1, $2, $3, 'OPERATOR_QUEUE', ARRAY['x'], now())`,
        [randomUUID(), { 1: 'SOS', 2: 'INACTIVITY', 3: 'COVERAGE_GAP' }[priority], priority],
      );
    const [c] = await wellness.checks({ personId: id, status: ['SCHEDULED'] });
    const from = Date.parse(String(c!.dueAt));
    const until = Date.parse(String(c!.windowUntil));
    const half = until - (until - from) / 2;
    const started = async (at: number) => {
      await wellness.sweep(new Date(at));
      return (await wellness.checks({ personId: id, status: ['IN_PROGRESS'] })).length === 1;
    };
    return { from, until, half, started };
  }

  it.each([
    [1, false],
    [2, false],
    [3, true],
    [null, true],
  ])('S-B-099: ilk yarı, kuyrukta P%s → arama başlar: %s', async (priority, starts) => {
    const d = await due(priority);
    expect(await d.started(d.from + MIN)).toBe(starts);
  });

  it.each([1, 2])(
    'S-B-099: kuyrukta P%i: ikinci yarıdan bir an önce ertelenir, ikinci yarıda başlar',
    async (priority) => {
      const d = await due(priority);
      expect(await d.started(d.half - 1000)).toBe(false);
      expect(await d.started(d.half + 1000)).toBe(true);
    },
  );
});

describe('S-B-100 sesli ön eleme', () => {
  let screening: ScreeningService;
  let fake: FakeProvider;
  afterEach(() => fake.screensSettled);

  /** Olay açılır, kişiye otomatik arama yapılır; cevap webhook'la elle verilir. */
  async function asked(type: 'INACTIVITY' | 'COVERAGE_GAP' | 'HEART_ANOMALY') {
    fake = new FakeProvider({ stepMs: 1, transport: async () => undefined });
    const env = { CPAAS_WEBHOOK_BASE: 'https://api.test', CPAAS_AGENT_NUMBER: '+902120000000', COUNTRY_CODE: 'TR' };
    const tel = new TelephonyService(w.h.db, w.h.outbox, fake, null, env);
    screening = new ScreeningService(w.h.db, tel, w.s.events);
    screening.onModuleInit();
    const person = await w.person();
    await tel.setContacts(person, [{ role: 'ELDER', phone: '+905550000002' }]);
    if (type === 'INACTIVITY') {
      await w.send('INACTIVITY', { protectedPersonId: person });
      await w.s.timers.fire((await w.openEvent(person)).id, 'silent-ask-expire');
    } else if (type === 'HEART_ANOMALY')
      await w.s.events.raiseVital(type, {
        protectedPersonId: person,
        sourceId: `g4:${person}`,
        note: 'HR_HIGH',
        priority: 3,
      });
    else await w.s.events['coverageGap'](person, `g4:${person}`, 'CONNECTION_LOST', new Date());
    const ev = await w.openEvent(person);
    expect(ev).toMatchObject({ type, state: 'DEVICE_PROMPT' });
    const [s] = await w.h.rows<{ id: string }>('SELECT id::text AS id FROM event.voice_screening WHERE event_id = $1', [
      ev.id,
    ]);
    return { id: ev.id, answer: (p: Record<string, string>) => screening.webhook('gather', s!.id, p) };
  }

  const TYPES = ['INACTIVITY', 'COVERAGE_GAP', 'HEART_ANOMALY'] as const;
  // Kurul kararı (T-106): tek başına "evet" artık kabul değil (telefonu açma sözü); "iyiyim" ya da 1 tuşu gerekir.
  const INPUTS = [
    ['Digits=1', { Digits: '1' }, 'CLOSED'],
    ['"evet iyiyim"', { SpeechResult: 'evet iyiyim', Confidence: '0.9' }, 'CLOSED'],
    ['"İyiyim kızım"', { SpeechResult: 'İyiyim kızım', Confidence: '0.9' }, 'CLOSED'],
    ['"evet"', { SpeechResult: 'evet', Confidence: '0.95' }, 'OPERATOR_QUEUE'],
    ['"iyiyim", güven 0.59', { SpeechResult: 'iyiyim', Confidence: '0.59' }, 'OPERATOR_QUEUE'],
    ['"iyi değilim"', { SpeechResult: 'iyi değilim', Confidence: '0.9' }, 'OPERATOR_QUEUE'],
    ['Digits=2', { Digits: '2' }, 'OPERATOR_QUEUE'],
    ['sessizlik', {}, 'OPERATOR_QUEUE'],
  ] as const;
  it.each(TYPES.flatMap((t) => INPUTS.map(([ad, p, state]) => [t, ad, p, state] as const)))(
    'S-B-100: %s, %s',
    async (type, _ad, params, state) => {
      const { id, answer } = await asked(type);
      await answer({ ...params });
      const ev = await w.event(id);
      expect(ev.state).toBe(state);
      expect(ev.confirmed_outcome).toBe(state === 'CLOSED' ? 'OK' : null);
      if (state === 'CLOSED') {
        const [last] = await w.h.rows<{ actor_kind: string }>(
          `SELECT actor_kind FROM event.transition WHERE event_id = $1 AND to_state = 'CLOSED'`,
          [id],
        );
        expect(last!.actor_kind).toBe('SYSTEM');
        expect(await w.outbox('event.false_alarm')).toEqual([]); // yanlış alarm sayılmaz
        await answer({ Digits: '2' }); // geç gelen ikinci cevap sonucu değiştirmez
        expect((await w.event(id)).state).toBe('CLOSED');
      }
    },
  );
});
