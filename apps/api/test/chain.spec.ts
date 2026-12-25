import type { KafkaEnvelope, Signal } from '@yanimda/contracts';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { bus } from '../src/common/bus';
import { InMemoryTimers } from '../src/common/timers/memory-timers';
import { ChainService } from '../src/modules/chain/chain.service';
import { buildSteps, loadProcedures } from '../src/modules/chain/procedures';
import { provinceOf } from '../src/modules/chain/rule-extras';
import type { EventService } from '../src/modules/event/event.service';
import { loadRulePack, ruleFor } from '../src/modules/event/rules.loader';
import { createHarness, type Harness, sig } from './support/harness';

/**
 * T-021 prosedür ve zincir (D-03, D-04). Kabul:
 *  - şablon testi: her olay tipi için adım sayısı ve sırası
 *  - sıra dışı sonuç 409; SKIPPED gerekçe ister
 *  - kilit süresi dolunca kuyruğa dönüş (zaman enjekte edilir) + amir uyarısı outbox'ta
 *  - adım sonuçları geçiş tetikler: kullanıcı iyi → CONFIRMED_OK; 112 → CONFIRMED_EMERGENCY → DISPATCH
 */
const pack = loadRulePack('TR');
const proc = loadProcedures('TR');
const OP = 'op-1';
const OP2 = 'op-2';

let h: Harness;
let events: EventService;
let chain: ChainService;
beforeAll(async () => {
  h = await createHarness();
});
beforeEach(async () => {
  await h.reset();
  events = h.events(new InMemoryTimers());
  chain = new ChainService(h.db, events, proc);
});
afterAll(async () => {
  await h.close();
});

const deliver = (s: ReturnType<typeof sig>) =>
  bus.deliver<Signal>('signal.received', { payload: s } as unknown as KafkaEnvelope<Signal>);

/** SOS (cihaz sorusu yok) → doğrudan OPERATOR_QUEUE. */
async function queued(kind = 'SOS', person = 'pp-1', extra: Record<string, unknown> = {}) {
  await deliver(sig(kind, { protectedPersonId: person, ...extra }));
  const [row] = await h.rows<{ id: string; state: string }>(
    'SELECT id, state FROM event.event WHERE protected_person_id = $1',
    [person],
  );
  expect(row!.state).toBe('OPERATOR_QUEUE');
  return row!.id;
}
const status = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'ok';
  } catch (e) {
    return (e as { status?: number }).status ?? (e as Error).message;
  }
};
/** T-087 SOS zinciri; anahtar sahibi kayıtlı değilse o adım sistemce atlanır, 112 7. adımdır. */
const SOS_KINDS = [
  'CALL_WATCH',
  'CALL_PHONE',
  'CALL_REDIAL',
  'CALL_CONTACT',
  'CALL_CONTACT',
  'CALL_KEY_HOLDER',
  'CALL_112',
];
const N112 = 7;
/** Kişiye ve yakınlara ulaşılamadı (1–5 cevapsız; 6 anahtar sahibi yok → atlandı): sıradaki 112. */
const toStep112 = async (id: string) => {
  for (const n of [1, 2, 3, 4, 5]) await chain.stepResult(id, n, OP, { result: 'NO_ANSWER' });
};
const states = async (id: string) =>
  (
    await h.rows<{ to_state: string }>('SELECT to_state FROM event.transition WHERE event_id = $1 ORDER BY seq', [id])
  ).map((r) => r.to_state);

describe('prosedür şablonu', () => {
  const kinds = (type: Parameters<typeof ruleFor>[1], test = false) =>
    buildSteps(ruleFor(pack, type)!, test, proc).map((s) => (s.contactIndex ? `${s.kind}:${s.contactIndex}` : s.kind));

  it.each([
    // T-087 (docs/07 S5.2, S5.4): 1. / 2. sesli cihaz → telefon → en iyi cihaza yeniden → yakınlar → anahtar sahibi →
    // 112 (2. sesli cihaz adımı kişinin ikinci sesli cihazı yoksa üstlenmede plandan çıkar)
    [
      'SOS',
      [
        'CALL_WATCH',
        'CALL_VOICE_2:2',
        'CALL_PHONE',
        'CALL_REDIAL',
        'CALL_CONTACT:1',
        'CALL_CONTACT:2',
        'CALL_KEY_HOLDER',
        'CALL_112',
      ],
    ],
    [
      'FALL',
      [
        'CALL_WATCH',
        'CALL_VOICE_2:2',
        'CALL_PHONE',
        'CALL_REDIAL',
        'CALL_CONTACT:1',
        'CALL_CONTACT:2',
        'CALL_KEY_HOLDER',
        'CALL_NEIGHBOR',
        'CALL_112',
      ],
    ],
    [
      'INACTIVITY',
      ['CALL_WATCH', 'CALL_PHONE', 'CALL_CONTACT:1', 'CALL_CONTACT:2', 'CALL_KEY_HOLDER', 'CALL_NEIGHBOR', 'CALL_112'],
    ],
    ['WATCH_OFF', ['CALL_PHONE', 'CALL_CONTACT:1']],
    ['BATTERY_LOW', ['NOTIFY_FAMILY']],
    ['BATTERY_DEAD', ['CALL_PHONE', 'CALL_CONTACT:1']],
    ['CONNECTION_LOST', ['CALL_PHONE', 'CALL_CONTACT:1']],
    ['CALLBACK', ['CALL_PHONE']],
    ['TEST', ['CALL_WATCH', 'CALL_PHONE']],
    ['FOLLOW_UP', ['CALL_PHONE', 'CALL_CONTACT:1']],
    // T-087 (S5.4) yerinde kontrol: telefon → yakınlar → anahtar sahibi ziyareti; 112 yalnız operatör kararıyla
    ['WELFARE_CHECK', ['CALL_PHONE', 'CALL_CONTACT:1', 'CALL_CONTACT:2', 'CALL_KEY_HOLDER']],
  ] as const)('%s: adım sayısı ve sırası', (type, expected) => {
    expect(kinds(type)).toEqual(expected);
  });

  it('kural paketindeki her tip için şablon var; süreler pakette, etiket/metin katalogda', () => {
    for (const r of pack.rules) expect(buildSteps(r, false, proc).length).toBe(r.chain.length);
    const fall = buildSteps(ruleFor(pack, 'FALL')!, false, proc);
    expect(fall.map((s) => s.timeoutSec)).toEqual([20, 20, 20, 15, 25, 25, 25, 25, 0]);
    expect(fall[0]).toMatchObject({ n: 1, label: 'O-STEP-WATCH', script: 'O-SCRIPT-ELDER', target: 'WATCH' });
    expect(fall[1]).toMatchObject({ n: 2, kind: 'CALL_VOICE_2', target: 'WATCH', contactIndex: 2, required: false });
    expect(fall[3]).toMatchObject({ n: 4, kind: 'CALL_REDIAL', target: 'VOICE_DEVICE', label: 'O-STEP-REDIAL' });
    expect(fall[4]).toMatchObject({ n: 5, contactIndex: 1, label: 'O-STEP-CONTACT' });
    expect(fall[6]).toMatchObject({ kind: 'CALL_KEY_HOLDER', target: 'KEY_HOLDER', required: false });
    expect(fall[7]).toMatchObject({ kind: 'CALL_NEIGHBOR', required: false });
    // Yerinde kontrolde kural metni kişi / yakın adımlarında; anahtar sahibi kendi metnini ("gidip bakar mısınız") korur.
    const welfare = buildSteps(ruleFor(pack, 'WELFARE_CHECK')!, false, proc);
    expect(welfare.map((s) => s.script)).toEqual([
      'O-SCRIPT-COVERAGE',
      'O-SCRIPT-WELFARE-CONTACT',
      'O-SCRIPT-WELFARE-CONTACT',
      'O-SCRIPT-KEY-HOLDER',
    ]);
  });

  it('T-105: metin doğru kişiye — kişiye elder, yakına contact; düz kod yakına okunmaz', () => {
    const scripts = (type: Parameters<typeof ruleFor>[1]) =>
      buildSteps(ruleFor(pack, type)!, false, proc).map((s) => [s.target, s.script]);
    expect(scripts('COVERAGE_GAP')).toEqual([
      ['ELDER_PHONE', 'O-SCRIPT-COVERAGE'],
      ['CONTACT', 'O-SCRIPT-COVERAGE-CONTACT'],
    ]);
    expect(scripts('HEART_ANOMALY')).toEqual([
      ['WATCH', 'O-SCRIPT-VITALS'],
      ['ELDER_PHONE', 'O-SCRIPT-VITALS'],
      ['CONTACT', 'O-SCRIPT-VITALS-CONTACT'],
    ]);
    const plain = { ...ruleFor(pack, 'COVERAGE_GAP')!, operatorScript: 'O-SCRIPT-COVERAGE' };
    expect(buildSteps(plain, false, proc).map((s) => s.script)).toEqual(['O-SCRIPT-COVERAGE', 'O-SCRIPT-CONTACT']);
    expect(proc.scripts).toEqual({
      triage: ['O-SCRIPT-TRIAGE-1', 'O-SCRIPT-TRIAGE-2', 'O-SCRIPT-TRIAGE-3', 'O-SCRIPT-TRIAGE-4'],
      arrive: 'O-SCRIPT-ARRIVE',
      silent: 'O-SCRIPT-SILENT',
    });
  });

  it('test olayında 112 yok', () => {
    expect(kinds('SOS', true)).toEqual([
      'CALL_WATCH',
      'CALL_VOICE_2:2',
      'CALL_PHONE',
      'CALL_REDIAL',
      'CALL_CONTACT:1',
      'CALL_CONTACT:2',
      'CALL_KEY_HOLDER',
    ]);
  });
});

describe('üstlenme ve zincir', () => {
  it('üstlenince zincir oluşur (OPERATOR_ASSIGNED, sıradaki adım 1); ikinci operatör 409', async () => {
    const id = await queued();
    const r = await chain.claim(id, OP);
    expect(r.event.state).toBe('OPERATOR_ASSIGNED');
    expect(r.chain!.steps.map((s) => s.kind)).toEqual(SOS_KINDS);
    expect(r.chain!.current).toBe(1);
    expect(await status(chain.claim(id, OP2))).toBe(409);
    expect((await chain.claim(id, OP)).chain!.steps).toHaveLength(SOS_KINDS.length); // aynı operatör: aynı zincir
    const [{ n }] = await h.rows<{ n: number }>('SELECT count(*)::int n FROM chain.chain_run');
    expect(n).toBe(1);
  });

  it('eş zamanlı üstlenme: biri 200 biri 409', async () => {
    const id = await queued();
    const res = await Promise.allSettled([chain.claim(id, OP), chain.claim(id, OP2)]);
    expect(res.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect((res.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason.status).toBe(409);
  });

  it('sahibi olmayan operatör adım işleyemez (409)', async () => {
    const id = await queued();
    await chain.claim(id, OP);
    expect(await status(chain.stepResult(id, 1, OP2, { result: 'NO_ANSWER' }))).toBe(409);
  });

  it('cevap yok → sıradaki adım; ilk sonuç CONTACT_CHAIN', async () => {
    const id = await queued();
    await chain.claim(id, OP);
    const r = await chain.stepResult(id, 1, OP, { result: 'NO_ANSWER' });
    expect(r.event.state).toBe('CONTACT_CHAIN');
    expect(r.chain!.current).toBe(2);
    expect(r.chain!.steps[0]).toMatchObject({ result: 'NO_ANSWER', operatorId: OP });
    expect(r.chain!.steps[0]!.completedAt).toBeDefined();
  });

  it('sıra dışı sonuç 409; geçersiz sonuç 400; SKIPPED gerekçesiz 400', async () => {
    const id = await queued();
    await chain.claim(id, OP);
    expect(await status(chain.stepResult(id, 2, OP, { result: 'NO_ANSWER' }))).toBe(409);
    expect(await status(chain.stepResult(id, 1, OP, { result: 'MAYBE' }))).toBe(400);
    expect(await status(chain.stepResult(id, 1, OP, { result: 'SKIPPED' }))).toBe(400);
    expect(await status(chain.stepResult(id, 1, OP, { result: 'BUSY', assessment: 'OK' }))).toBe(400);
    const r = await chain.stepResult(id, 1, OP, { result: 'SKIPPED', reason: 'saat çevrimdışı' });
    expect(r.chain!.steps[0]).toMatchObject({ result: 'SKIPPED', reason: 'saat çevrimdışı' });
    expect(await status(chain.stepResult(id, 1, OP, { result: 'NO_ANSWER' }))).toBe(409); // tekrar yazılamaz
  });

  it('"Ara": arama zamanı yazılır, olay CONTACT_CHAIN', async () => {
    const id = await queued();
    await chain.claim(id, OP);
    const at = new Date();
    const r = await chain.call(id, 1, OP, at);
    expect(r.chain!.steps[0]!.calledAt).toBe(at.toISOString());
    expect(r.event.state).toBe('CONTACT_CHAIN');
  });

  it('ulaşıldı + kişi iyi → CONFIRMED_OK, kalan adımlar atlanır, kapatma OK', async () => {
    const id = await queued();
    await chain.claim(id, OP);
    await chain.stepResult(id, 1, OP, { result: 'NO_ANSWER' });
    const r = await chain.stepResult(id, 2, OP, { result: 'REACHED', assessment: 'OK', note: 'yanlışlıkla bastı' });
    expect(r.event.state).toBe('CONFIRMED_OK');
    expect(r.chain!.current).toBeNull();
    expect(r.chain!.steps.slice(2).map((s) => [s.result, s.reason])).toEqual(
      Array(SOS_KINDS.length - 2).fill(['SKIPPED', 'resolved']),
    );
    expect(await status(chain.close(id, OP, { outcome: 'EMERGENCY' }))).toBe(409);
    await chain.close(id, OP, { outcome: 'FALSE_ALARM' });
    expect(await states(id)).toEqual([
      'CREATED',
      'ESCALATED',
      'OPERATOR_QUEUE',
      'OPERATOR_ASSIGNED',
      'CONTACT_CHAIN',
      'CONFIRMED_OK',
      'CLOSED',
    ]);
  });

  it('112 adımı ulaşıldı → CONFIRMED_EMERGENCY → DISPATCH; kapatma EMERGENCY', async () => {
    const id = await queued();
    await chain.claim(id, OP);
    await toStep112(id);
    const r = await chain.stepResult(id, N112, OP, { result: 'REACHED' });
    expect(r.event.state).toBe('DISPATCH');
    expect(await status(chain.close(id, OP, { outcome: 'OK' }))).toBe(409);
    await chain.close(id, OP, { outcome: 'EMERGENCY', note: 'ambulans yolda' });
    expect((await states(id)).slice(-4)).toEqual(['CONTACT_CHAIN', 'CONFIRMED_EMERGENCY', 'DISPATCH', 'CLOSED']);
  });

  it('112 meşgul → yeni 112 adımı (tekrar dene)', async () => {
    const id = await queued();
    await chain.claim(id, OP);
    await toStep112(id);
    const r = await chain.stepResult(id, N112, OP, { result: 'BUSY' });
    expect(r.chain!.steps.map((s) => s.kind)).toEqual([...SOS_KINDS, 'CALL_112']);
    expect(r.chain!.current).toBe(N112 + 1);
  });

  it('ulaşıldı + acil → CONFIRMED_EMERGENCY, aradaki adımlar atlanır, sıradaki 112', async () => {
    const id = await queued();
    await chain.claim(id, OP);
    const r = await chain.stepResult(id, 1, OP, { result: 'REACHED', assessment: 'EMERGENCY' });
    expect(r.event.state).toBe('CONFIRMED_EMERGENCY');
    expect(r.chain!.steps.slice(1, N112 - 1).map((s) => s.reason)).toEqual(Array(N112 - 2).fill('emergency'));
    expect(r.chain!.current).toBe(N112);
    expect(await status(chain.stepResult(id, N112, OP, { result: 'REACHED' }))).toBe('ok');
  });

  it('Ctrl+1 112 kısayolu: gerekçe isteğe bağlı (T-105); kalan adımlar SKIPPED(escalate); test olayında 112 eklenir', async () => {
    const id = await queued();
    await chain.claim(id, OP);
    expect(await status(chain.escalate112(id, OP, { reason: 'x'.repeat(501) }))).toBe(400);
    const r = await chain.escalate112(id, OP, { reason: 'sessiz hat, nefes sesi' });
    expect(r.event.state).toBe('CONFIRMED_EMERGENCY');
    expect(r.chain!.steps.slice(0, N112 - 1).map((s) => [s.result, s.reason, s.note])).toEqual(
      Array(N112 - 1).fill(['SKIPPED', 'escalate', 'sessiz hat, nefes sesi']),
    );
    expect(r.chain!.current).toBe(N112);

    const t = await queued('TEST', 'pp-test');
    await chain.claim(t, OP);
    const rt = await chain.escalate112(t, OP, { reason: 'gerçek acil' });
    expect(rt.chain!.steps.map((s) => s.kind)).toEqual(['CALL_WATCH', 'CALL_PHONE', 'CALL_112']);
    expect(rt.chain!.current).toBe(3);

    const bare = await queued('SOS', 'pp-bare');
    await chain.claim(bare, OP);
    expect((await chain.escalate112(bare, OP, undefined)).event.state).toBe('CONFIRMED_EMERGENCY');
  });

  it('T-105 (S-B-060): iyi teyidinden sonra 112 kısayolu çalışır; gerekçe zorunlu, 112 adımı eklenir', async () => {
    const id = await queued();
    await chain.claim(id, OP);
    await chain.stepResult(id, 1, OP, { result: 'REACHED', assessment: 'OK' });
    expect(await status(chain.escalate112(id, OP, {}))).toBe(400);
    const r = await chain.escalate112(id, OP, { reason: 'EMERGENCY_CONFIRMED' });
    expect(r.event.state).toBe('CONFIRMED_EMERGENCY');
    expect(r.chain!.steps.at(-1)).toMatchObject({ kind: 'CALL_112', n: r.chain!.current });
    expect(r.timeline.at(-1)).toMatchObject({ from: 'CONFIRMED_OK', to: 'CONFIRMED_EMERGENCY', actor: OP });
    expect((await chain.stepResult(id, r.chain!.current!, OP, { result: 'REACHED' })).event.state).toBe('DISPATCH');
    await chain.close(id, OP, { outcome: 'EMERGENCY' });
    const [a] = await h.rows<{ data: unknown }>(
      "SELECT data FROM audit.log WHERE action = 'chain.escalate_112' AND entity_id = $1",
      [id],
    );
    expect(a!.data).toEqual({ from: 'CONFIRMED_OK', reason: 'EMERGENCY_CONFIRMED' });
  });

  it.each([4, 6])('T-105 (S-B-053): %i. adımda (yakın / anahtar sahibi) uzaktan "iyi" teyit sayılmaz', async (n) => {
    await h.pg.query(
      `INSERT INTO profile.contact (id, protected_person_id, role, priority, phone_e164, has_key)
       VALUES (gen_random_uuid(), 'pp-1', 'CONTACT', 1, '+905550000001', true)`,
    );
    const id = await queued();
    await chain.claim(id, OP);
    for (let i = 1; i < n; i++) await chain.stepResult(id, i, OP, { result: 'NO_ANSWER' });
    const r = await chain.stepResult(id, n, OP, { result: 'REACHED', assessment: 'OK', note: 'uyuyordur' });
    expect(r.event.state).toBe('CONTACT_CHAIN');
    expect(r.chain!.current).toBe(n + 1);
    expect(r.chain!.steps[n - 1]).toMatchObject({ result: 'REACHED', reason: 'O-STEP-OK-NOT-WITH' });
  });

  it('T-105: yakını kişinin yanındaysa (withPerson) "iyi" teyittir', async () => {
    const id = await queued();
    await chain.claim(id, OP);
    for (const n of [1, 2, 3]) await chain.stepResult(id, n, OP, { result: 'NO_ANSWER' });
    expect(await status(chain.stepResult(id, 4, OP, { result: 'REACHED', assessment: 'OK', withPerson: 'evet' }))).toBe(
      400,
    );
    const r = await chain.stepResult(id, 4, OP, { result: 'REACHED', assessment: 'OK', withPerson: true });
    expect(r.event.state).toBe('CONFIRMED_OK');
    expect(r.chain!.steps[3]).toMatchObject({ withPerson: true });
  });

  describe('T-105: withPerson göndermeyen eski konsol (CHAIN_REQUIRE_WITH_PERSON)', () => {
    afterEach(() => {
      vi.unstubAllEnvs();
    });
    const contactOk = async (extra: object, person = 'pp-1') => {
      const id = await queued('SOS', person);
      await chain.claim(id, OP);
      for (const n of [1, 2, 3]) await chain.stepResult(id, n, OP, { result: 'NO_ANSWER' });
      const r = await chain.stepResult(id, 4, OP, { result: 'REACHED', assessment: 'OK', ...extra });
      return { id, state: r.event.state, reason: r.chain!.steps[3]!.reason };
    };
    const refused = { state: 'CONTACT_CHAIN', reason: 'O-STEP-OK-NOT-WITH' };

    it('varsayılan: alan yoksa teyit sayılmaz', async () => {
      expect(await contactOk({})).toMatchObject(refused);
    });

    it('off: alanı göndermeyen konsolun teyidi sayılır ve denetimde ayırt edilir; "yanında değil" yine sayılmaz', async () => {
      vi.stubEnv('CHAIN_REQUIRE_WITH_PERSON', 'off');
      const { id, state } = await contactOk({});
      expect(state).toBe('CONFIRMED_OK');
      const audit = await h.rows<{ data: object }>(
        "SELECT data FROM audit.log WHERE action = 'chain.step.result' AND entity_id = $1 ORDER BY id DESC LIMIT 1",
        [id],
      );
      expect(audit[0]!.data).toMatchObject({ n: 4, withPerson: null });
      // Kişiyle görüşüldüğü bilinmiyor: aileye "iyi olduğunu söyledi" denemez.
      expect(await status(chain.close(id, OP, { outcome: 'OK', familySummary: { code: 'F-SUM-OK' } }))).toBe(400);
      expect(await contactOk({ withPerson: false }, 'pp-2')).toMatchObject(refused);
    });
  });

  it('T-105 (S-B-122): CALLBACK olayında acil teyit → 112 adımı eklenir ve 112 süreci işler', async () => {
    const id = await queued('CALLBACK_REQUEST');
    await chain.claim(id, OP);
    const r = await chain.stepResult(id, 1, OP, { result: 'REACHED', assessment: 'EMERGENCY' });
    expect(r.event.state).toBe('CONFIRMED_EMERGENCY');
    expect(r.chain!.steps.map((s) => s.kind)).toEqual(['CALL_PHONE', 'CALL_112']);
    expect((await chain.stepResult(id, 2, OP, { result: 'REACHED' })).event.state).toBe('DISPATCH');
  });

  it('T-105: dört soru adıma yazılır; yalnız olayı yürüten operatöre döner, denetime girmez', async () => {
    const id = await queued();
    await chain.claim(id, OP);
    const triage = { conscious: 'YES', breathing: 'NO', bleedingOrPain: 'UNKNOWN', fell: 'YES' };
    const bad = [{ conscious: 'YES' }, { ...triage, fell: 'evet' }, { ...triage, ek: 'YES' }, 'x'];
    for (const t of bad) expect(await status(chain.stepResult(id, 1, OP, { result: 'REACHED', triage: t }))).toBe(400);
    await chain.stepResult(id, 1, OP, { result: 'REACHED', assessment: 'EMERGENCY', triage });
    expect((await chain.get(id, OP)).chain!.steps[0]!.triage).toEqual(triage);
    expect((await chain.get(id, OP2)).chain!.steps[0]!.triage).toBeUndefined();
    const audit = await h.rows<{ data: unknown }>('SELECT data FROM audit.log WHERE entity_id = $1', [id]);
    expect(JSON.stringify(audit)).not.toContain('breathing');
  });

  it('T-105: 112 arandıktan sonra atlanmış yakın adımı açılır (kapıyı açacak kişi); 112 bekliyorken açılmaz', async () => {
    const id = await queued();
    await chain.claim(id, OP);
    await chain.escalate112(id, OP, { reason: 'UNREACHABLE' });
    expect(await status(chain.reopen(id, 4, OP, { reason: 'anahtar' }))).toBe(409);
    await chain.stepResult(id, N112, OP, { result: 'REACHED' });
    const r = await chain.reopen(id, 4, OP, { reason: 'anahtar' });
    expect(r.chain!.current).toBe(4);
    await chain.call(id, 4, OP);
    const done = await chain.stepResult(id, 4, OP, { result: 'REACHED', assessment: 'OK', withPerson: true });
    expect(done.event.state).toBe('DISPATCH'); // 112 süreci değişmez
    expect(done.chain!.current).toBeNull();
    expect(await status(chain.reopen(id, N112, OP, { reason: 'x' }))).toBe(409);
  });

  it('T-105: aranmakta olan adım varken geri açılmaz (sonucu 409 ile yazılamaz kalmasın); sonucu yazılınca açılır', async () => {
    const id = await queued();
    await chain.claim(id, OP);
    await chain.stepResult(id, 1, OP, { result: 'SKIPPED', reason: 'saat çevrimdışı' });
    await chain.stepResult(id, 2, OP, { result: 'NO_ANSWER' });
    await chain.call(id, 3, OP);
    await expect(chain.reopen(id, 1, OP, { reason: 'saat geri geldi' })).rejects.toMatchObject({
      status: 409,
      response: { code: 'O-ERR-CALL-IN-PROGRESS' },
    });
    expect((await chain.stepResult(id, 3, OP, { result: 'NO_ANSWER' })).chain!.current).toBe(4);
    expect((await chain.reopen(id, 1, OP, { reason: 'saat geri geldi' })).chain!.current).toBe(1);
  });

  it('T-105: yükseltilen olayın eski planı geri açılmaz (yeni planda aynı adımlar var)', async () => {
    const id = await queued('TEST');
    await chain.claim(id, OP);
    await deliver(sig('SOS', { protectedPersonId: 'pp-1' }));
    const r = await chain.get(id);
    expect(r.chain!.steps[0]).toMatchObject({ result: 'SKIPPED', reason: 'upgraded' });
    await chain.claim(id, OP);
    expect(await status(chain.reopen(id, 1, OP, { reason: 'x' }))).toBe(409);
  });

  it('T-105: "iyi" teyidiyle atlanmış yakın adımı, sonradan 112 aranınca açılabilir (kapıyı açacak kişi)', async () => {
    const id = await queued();
    await chain.claim(id, OP);
    await chain.stepResult(id, 1, OP, { result: 'REACHED', assessment: 'OK' });
    const r = await chain.escalate112(id, OP, { reason: 'CONTACT_REQUESTED' });
    expect(r.chain!.steps[3]).toMatchObject({ kind: 'CALL_CONTACT', reason: 'resolved' });
    await chain.stepResult(id, r.chain!.current!, OP, { result: 'REACHED' });
    expect((await chain.reopen(id, 4, OP, { reason: 'anahtar' })).chain!.current).toBe(4);
  });

  it('adım sonucu outbox (chain.step.result) ve audit.log; not metni audit’e yazılmaz', async () => {
    const id = await queued();
    await chain.claim(id, OP);
    await chain.stepResult(id, 1, OP, { result: 'NO_ANSWER', note: 'Ayşe Hanım telefonu kapalı' });
    const [o] = await h.rows<{ payload: { payload: Record<string, unknown> } }>(
      "SELECT envelope AS payload FROM event.outbox WHERE topic = 'chain.step.result'",
    );
    expect(o!.payload.payload).toMatchObject({ eventId: id, n: 1, kind: 'CALL_WATCH', result: 'NO_ANSWER' });
    const audit = await h.rows<{ data: unknown }>("SELECT data FROM audit.log WHERE action = 'chain.step.result'");
    expect(JSON.stringify(audit)).not.toContain('Ayşe');
  });
});

describe('operatör kilidi (D-04)', () => {
  it('her istek kilidi uzatır; süre dolunca olay kuyruğa döner ve amir uyarısı outbox’a yazılır', async () => {
    const id = await queued();
    const t0 = new Date();
    await chain.claim(id, OP, t0);
    const lock = async () =>
      (await h.rows<{ lock_until: Date }>('SELECT lock_until FROM event.event WHERE id = $1', [id]))[0]!.lock_until;
    expect((await lock()).getTime()).toBe(t0.getTime() + 90_000);

    const t1 = new Date(t0.getTime() + 60_000);
    await chain.stepResult(id, 1, OP, { result: 'NO_ANSWER' }, t1);
    expect((await lock()).getTime()).toBe(t1.getTime() + 90_000);

    expect(await events.releaseExpiredLocks(new Date(t1.getTime() + 89_000))).toBe(0);
    expect(await events.releaseExpiredLocks(new Date(t1.getTime() + 91_000))).toBe(1);
    const ev = await events.get(id);
    expect(ev).toMatchObject({ state: 'OPERATOR_QUEUE', operatorId: undefined, lockUntil: undefined });
    expect((await states(id)).slice(-2)).toEqual(['CONTACT_CHAIN', 'OPERATOR_QUEUE']);
    const [alert] = await h.rows<{ payload: { payload: Record<string, unknown> } }>(
      "SELECT envelope AS payload FROM event.outbox WHERE topic = 'supervisor.alert'",
    );
    expect(alert!.payload.payload).toMatchObject({
      code: 'O-LOCK-LOST',
      eventId: id,
      operatorId: OP,
      eventType: 'SOS',
    });

    // eski operatör artık işleyemez; başka operatör üstlenir ve zincir kaldığı yerden sürer
    expect(await status(chain.stepResult(id, 2, OP, { result: 'NO_ANSWER' }))).toBe(409);
    const r = await chain.claim(id, OP2, new Date(t1.getTime() + 91_000));
    expect(r.chain!.current).toBe(2);
    expect(await events.releaseExpiredLocks(new Date(t1.getTime() + 92_000))).toBe(0); // yeni kilit taze
  });

  it('teyit edilmiş olay kilit dolunca operatörde kalır, yalnız amir uyarısı (bir kez)', async () => {
    const id = await queued();
    const t0 = new Date();
    await chain.claim(id, OP, t0);
    await chain.stepResult(id, 1, OP, { result: 'REACHED', assessment: 'EMERGENCY' }, t0);
    const later = new Date(t0.getTime() + 400_000);
    expect(await events.releaseExpiredLocks(later)).toBe(1);
    expect(await events.releaseExpiredLocks(later)).toBe(0);
    expect(await events.get(id)).toMatchObject({ state: 'CONFIRMED_EMERGENCY', operatorId: OP });
    expect(await status(chain.stepResult(id, N112, OP, { result: 'REACHED' }))).toBe('ok'); // operatör sürdürür
  });

  it('kilidi dolan acil teyitli olayı başka operatör devralır, 112 adımını sürdürür; eski operatör 409', async () => {
    const id = await queued();
    const t0 = new Date();
    await chain.claim(id, OP, t0);
    await chain.stepResult(id, 1, OP, { result: 'REACHED', assessment: 'EMERGENCY' }, t0);
    // kilit dolmadan devralınamaz
    expect(await status(chain.claim(id, OP2, new Date(t0.getTime() + 60_000)))).toBe(409);
    const later = new Date(t0.getTime() + 400_000);
    await events.releaseExpiredLocks(later);
    const taken = await chain.claim(id, OP2, later);
    expect(taken.event).toMatchObject({ state: 'CONFIRMED_EMERGENCY', operatorId: OP2 });
    expect(new Date(taken.event.lockUntil!).getTime()).toBe(later.getTime() + 90_000);
    expect(await status(chain.stepResult(id, N112, OP, { result: 'REACHED' }, later))).toBe(409);
    expect(await status(chain.stepResult(id, N112, OP2, { result: 'REACHED' }, later))).toBe('ok');
    const audit = await h.rows<{ actor_id: string; data: unknown }>(
      "SELECT actor_id, data FROM audit.log WHERE action = 'event.taken_over' AND entity_id = $1",
      [id],
    );
    expect(audit).toEqual([{ actor_id: OP2, data: { from: OP, state: 'CONFIRMED_EMERGENCY' } }]);
    const topics = await h.rows<{ envelope: { payload: { reason?: string } } }>(
      "SELECT envelope FROM event.outbox WHERE topic = 'event.updated'",
    );
    expect(topics.some((r) => r.envelope.payload.reason === 'TAKEN_OVER')).toBe(true);
  });

  it('kilit süresi dolmuş ama tarama henüz geçmemiş operatördeki olay da devralınır', async () => {
    const id = await queued();
    const t0 = new Date();
    await chain.claim(id, OP, t0);
    const later = new Date(t0.getTime() + 301_000);
    expect((await chain.claim(id, OP2, later)).event).toMatchObject({ state: 'OPERATOR_ASSIGNED', operatorId: OP2 });
  });

  it('kapatılan olayın kilidi temizlenir', async () => {
    const id = await queued();
    await chain.claim(id, OP);
    await chain.close(id, OP, { outcome: 'UNREACHABLE', note: 'kimseye ulaşılamadı' });
    const ev = await events.get(id);
    expect(ev).toMatchObject({ state: 'CLOSED', lockUntil: undefined, confirmedOutcome: 'UNREACHABLE' });
    expect((await states(id)).slice(-3)).toEqual(['OPERATOR_ASSIGNED', 'CONTACT_CHAIN', 'CLOSED']);
    const steps = (await chain.get(id)).chain!.steps;
    expect(steps.every((s) => s.result === 'SKIPPED' && s.reason === 'closed')).toBe(true);
  });
});

describe('T-105 operatör kartı (olay görünümü)', () => {
  const PP = '0190a0b0-0000-7000-8000-0000000000e1';
  const person = (cols: Record<string, unknown> = {}) => {
    const row = { id: PP, display_name: 'Ayşe Y.', ...cols };
    const k = Object.keys(row);
    return h.pg.query(
      `INSERT INTO profile.protected_person (${k.join(', ')}) VALUES (${k.map((_, i) => `$${i + 1}`).join(', ')})`,
      Object.values(row),
    );
  };

  it('kişi uyarıları, abonelik, konum, zaman çizelgesi', async () => {
    await person({ address_line: 'Çınar Sk. 4', city: 'Konya' });
    const id = await queued('SOS', PP);
    const v = await chain.claim(id, OP);
    // Paket gerçek değerle gelmez: merkez ili canlıya çıkmadan girilir; boşken uyarı yok.
    expect(v.personFlags).toEqual({
      noAddress: false,
      noContacts: true,
      outOfProvince: false,
      city: 'Konya',
      directNumber: null,
    });
    expect(v).toMatchObject({ location: null, hold: null, subscription: { status: null, protectionActive: true } });
    expect(v.timeline.map((x) => [x.from, x.to])).toEqual([
      [null, 'CREATED'],
      ['CREATED', 'ESCALATED'],
      ['ESCALATED', 'OPERATOR_QUEUE'],
      ['OPERATOR_QUEUE', 'OPERATOR_ASSIGNED'],
    ]);
    expect(v.timeline.at(-1)!.actor).toBe(OP);
    expect((await chain.get(id)).timeline).toEqual(v.timeline);
  });

  it('il dışı ve doğrudan numara kural paketinden; yazım farkı (Istanbul / İSTANBUL) önemsiz', () => {
    const p = (x: object) => ({ ...pack, ...x }) as typeof pack;
    const on = p({
      center: { city: 'İstanbul' },
      serviceProvinces: ['Ankara'],
      dispatchCenters: { Konya: '+903320000000' },
    });
    expect(provinceOf(on, 'Konya')).toEqual({ outOfProvince: true, directNumber: '+903320000000' });
    expect(provinceOf(on, 'ISTANBUL')).toEqual({ outOfProvince: false, directNumber: null });
    expect(provinceOf(on, 'İSTANBUL ').outOfProvince).toBe(false);
    expect(provinceOf(on, 'ankara').outOfProvince).toBe(false);
    expect(provinceOf(on, null)).toEqual({ outOfProvince: false, directNumber: null });
  });

  it('"seyahatte / hastanede" süresi geçmemişse görünür; komşu adımı bu yüzden atlanmaz', async () => {
    const until = new Date(Date.now() + 86_400_000);
    await person({ hold_mode: 'TRAVEL', hold_until: until });
    const id = await queued('SOS', PP);
    expect((await chain.get(id)).hold).toEqual({ reason: 'TRAVEL', until: until.toISOString() });
    await h.pg.query("UPDATE profile.protected_person SET hold_until = now() - interval '1 minute'");
    expect((await chain.get(id)).hold).toBeNull();
  });

  it('aranan yakının adı yalnız olayı yürüten operatöre; numara hiç dönmez', async () => {
    await person();
    await h.pg.query(
      `INSERT INTO profile.contact (id, protected_person_id, role, priority, display_name, phone_e164, has_key, arrival_min)
       VALUES (gen_random_uuid(), $1, 'CONTACT', 1, 'Kızı Zeynep', '+905551112233', true, 10)`,
      [PP],
    );
    const id = await queued('SOS', PP);
    await chain.claim(id, OP);
    const mine = await chain.get(id, OP);
    const zeynep = { name: 'Kızı Zeynep', relation: null, hasKey: true, arrivalMin: 10 };
    expect(mine.chain!.steps.filter((s) => s.party).map((s) => [s.kind, s.party])).toEqual([
      ['CALL_CONTACT', zeynep],
      ['CALL_KEY_HOLDER', zeynep],
    ]);
    expect(JSON.stringify(mine)).not.toContain('5551112233');
    for (const v of [await chain.get(id, OP2), await chain.get(id)]) expect(JSON.stringify(v)).not.toContain('Zeynep');
    expect(mine.personFlags.noContacts).toBe(false);
  });
});
