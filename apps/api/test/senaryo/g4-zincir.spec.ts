import { randomUUID } from 'node:crypto';

import type { ChainStep, EventState } from '@yanimda/contracts';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { FakeProvider } from '../../src/modules/telephony/fake-cpaas';
import { MemoryRecordingStore } from '../../src/modules/telephony/recording-store';
import { TelephonyService, type WebhookKind } from '../../src/modules/telephony/telephony.service';
import { TwilioProvider } from '../../src/modules/telephony/twilio';
import { HOME, OP, World } from './g4-kurulum';

/** g4: zincir adımları, atlama kuralları, arama, 112 adımı ve 112 kısayolu (S-B-046 … S-B-060). */
const w = new World();
beforeAll(() => w.open());
beforeEach(() => w.reset());
afterAll(() => w.close());

const TEL_ENV = { CPAAS_WEBHOOK_BASE: 'https://api.test', CPAAS_AGENT_NUMBER: '+902120000000', COUNTRY_CODE: 'TR' };
/** Sinyal kişinin ev ünitesinden: saatin ve telefonun görülme anını tazelemez, zincire cihaz eklemez. */
const fromHomeUnit = () => ({
  deviceId: randomUUID(),
  source: {
    kind: 'SIMULATOR',
    role: 'WATCH',
    category: 'HOME_UNIT',
    tier: 'A',
    caps: { sos: true, fall: false, voice: true, location: false },
  },
});
const label = (s: ChainStep) => (s.contactIndex ? `${s.kind}:${s.contactIndex}` : s.kind);

/** Anahtarı olan komşu: anahtar sahibi ve komşu adımları sistemce atlanmaz. */
async function neighbourWithKey(o: Parameters<World['person']>[0] = {}) {
  const p = await w.person(o);
  await w.contact(p, 'NEIGHBOR', '+905550000009', { hasKey: true });
  return p;
}

describe('S-B-046 cihaza özgü sonuçlar başka adımda girilemez', () => {
  it.each([
    ['CALL_CONTACT', 'SILENT'],
    ['CALL_CONTACT', 'OFFLINE_SKIPPED'],
    ['CALL_KEY_HOLDER', 'SILENT'],
    ['CALL_KEY_HOLDER', 'OFFLINE_SKIPPED'],
    ['CALL_NEIGHBOR', 'SILENT'],
    ['CALL_NEIGHBOR', 'OFFLINE_SKIPPED'],
    ['CALL_112', 'SILENT'],
    ['CALL_112', 'OFFLINE_SKIPPED'],
    ['CALL_WATCH', 'OFFLINE_SKIPPED'],
  ])('S-B-046: %s adımında %s → 400, adım ve olay olduğu gibi kalır', async (kind, result) => {
    const { id } = await w.claimed('FALL', {}, await neighbourWithKey());
    const step = await w.walkTo(id, kind);
    const before = await w.event(id);
    const r = await w.result(id, step.n, { result });
    expect(r.status).toBe(400);
    if (result === 'SILENT') expect(r.body.code).toBe('O-ERR-SILENT-DEVICE-ONLY');
    expect(await w.current(id)).toMatchObject({ n: step.n, kind });
    expect((await w.current(id))!.result).toBeUndefined();
    expect((await w.event(id)).state).toBe(before.state);
  });

  it('S-B-046: cihaz adımında SILENT geçerlidir (karşı örnek): olası acil durum denetime yazılır', async () => {
    const { id } = await w.claimed('SOS');
    expect((await w.result(id, 1, { result: 'SILENT' })).status).toBe(200);
    expect(await w.audit(id, 'chain.possible_emergency')).toHaveLength(1);
  });
});

describe('S-B-047 sıra ve sonuç doğrulaması', () => {
  it.each([
    [0, 409],
    [-1, 409],
    [2, 409],
    [999, 409],
    ['abc', 400],
    ['1.5', 400],
  ])('S-B-047: adım %s → %i, sıradaki adım değişmez', async (n, status) => {
    const { id } = await w.claimed('SOS');
    expect((await w.result(id, n, { result: 'NO_ANSWER' })).status).toBe(status);
    expect((await w.current(id))!.n).toBe(1);
    expect((await w.event(id)).state).toBe('OPERATOR_ASSIGNED');
  });

  it.each([
    ['bilinmeyen sonuç', { result: 'MAYBE' }, null],
    ['gerekçesiz atlama', { result: 'SKIPPED' }, 'O-ERR-SKIP-REASON'],
    ['boşluktan ibaret gerekçe', { result: 'SKIPPED', reason: '   ' }, 'O-ERR-SKIP-REASON'],
    ['cevapsıza değerlendirme', { result: 'NO_ANSWER', assessment: 'OK' }, null],
    ['boş gövde', {}, null],
    ['gövde yok', undefined, null],
    ['küçük harf', { result: 'reached' }, null],
  ])('S-B-047: %s → 400, adım yazılmaz', async (_ad, body, code) => {
    const { id } = await w.claimed('SOS');
    const r = await w.result(id, 1, body);
    expect(r.status).toBe(400);
    if (code) expect(r.body.code).toBe(code);
    expect((await w.current(id))!.n).toBe(1);
    expect(await w.audit(id, 'chain.step.result')).toEqual([]);
  });

  it('S-B-047: sonucu yazılmış adıma ikinci sonuç 409; ilk sonuç korunur', async () => {
    const { id } = await w.claimed('SOS');
    await w.result(id, 1, { result: 'BUSY' });
    expect((await w.result(id, 1, { result: 'REACHED', assessment: 'OK' })).status).toBe(409);
    expect((await w.steps(id))[0]!.result).toBe('BUSY');
    expect((await w.event(id)).state).toBe('CONTACT_CHAIN');
  });
});

describe('S-B-048 not ve gerekçe sınırları', () => {
  it.each([
    ['not', 0, 200],
    ['not', 2000, 200],
    ['not', 2001, 400],
    ['gerekçe', 1, 200],
    ['gerekçe', 500, 200],
    ['gerekçe', 501, 400],
  ] as const)('S-B-048: %s %i karakter → %i', async (field, len, status) => {
    const { id } = await w.claimed('SOS');
    const text = 'ş'.repeat(len);
    const body = field === 'not' ? { result: 'NO_ANSWER', note: text } : { result: 'SKIPPED', reason: text };
    expect((await w.result(id, 1, body)).status).toBe(status);
    const step = (await w.steps(id))[0]!;
    if (status === 200) expect((field === 'not' ? step.note : step.reason) ?? '').toBe(text);
    else expect(step.result).toBeUndefined();
  });
});

describe('S-B-049 çevrimdışı cihaz adımı', () => {
  // T-105 ile P1 kuralı değişti: 15 değil 45 dk'dır görülmeyen saat atlanır; P2'de 15 dk sürer.
  it.each([
    ['SOS', 14, false],
    ['SOS', 16, false],
    ['SOS', 30, false],
    ['SOS', 44, false],
    ['SOS', 46, true],
    ['FALL', 30, false],
    ['FALL', 46, true],
    ['INACTIVITY', 14, false],
    ['INACTIVITY', 16, true],
    ['INACTIVITY', 30, true],
  ] as const)('S-B-049: %s, saat %i dk önce görüldü → atlanır: %s', async (kind, min, skipped) => {
    const p = await w.person();
    await w.device(p, 'WEAROS_WATCH', min);
    await w.device(p, 'ANDROID_PHONE', 1, null);
    const { id } = await w.claimed(kind, fromHomeUnit(), p);
    const [watch] = await w.steps(id);
    expect(watch!.kind).toBe('CALL_WATCH');
    expect(watch!.result).toBe(skipped ? 'OFFLINE_SKIPPED' : undefined);
    expect((await w.current(id))!.kind).toBe(skipped ? 'CALL_PHONE' : 'CALL_WATCH');
    const audit = await w.audit(id, 'chain.step.auto_skipped');
    expect(audit.map((a) => a.actor_kind)).toEqual(skipped ? ['SYSTEM'] : []);
    // Atlanan adıma operatör sonuç yazamaz: yalnız aranabilir adımı görür.
    if (skipped) expect((await w.result(id, 1, { result: 'NO_ANSWER' })).status).toBe(409);
  });

  it('S-B-049: cihaz kaydı yok (yalnız rehber numarası) → hiçbir adım atlanmaz', async () => {
    const { id } = await w.claimed('SOS', {}, await w.person());
    expect((await w.current(id))!.n).toBe(1);
    expect(await w.audit(id, 'chain.step.auto_skipped')).toEqual([]);
  });
});

describe('S-B-050 kişi evden uzakta', () => {
  /** Evin kuzeyinde `m` metre. */
  const north = (m: number) => ({ lat: HOME.lat + m / 111_195, lng: HOME.lng });
  const loc = (m: number, accuracyM: number | undefined = 0) => ({
    location: { ...north(m), ...(accuracyM === undefined ? {} : { accuracyM }), source: 'GPS' },
  });
  // T-105: konum 10 dk'dan yeni ve 100 m'den isabetli olmalı; mesafeden isabet payı düşülür.
  it.each([
    ['199 m', loc(199), false],
    ['200 m', loc(199.9), false],
    ['201 m', loc(201), true],
    ['1 km', loc(1000, 20), true],
    ['250 m ama isabet 60 m', loc(250, 60), false],
    ['1 km ama isabet 500 m', loc(1000, 500), false],
    ['konum yok', {}, false],
  ])('S-B-050: %s → anahtar sahibi ve komşu atlanır: %s', async (_ad, extra, away) => {
    const p = await neighbourWithKey({ home: true });
    const { id } = await w.claimed('FALL', extra, p);
    if (!away) return void expect((await w.walkTo(id, 'CALL_KEY_HOLDER')).kind).toBe('CALL_KEY_HOLDER');
    await w.walkTo(id, 'CALL_112');
    const skipped = (await w.steps(id)).filter((s) => s.reason === 'O-SKIP-AWAY').map(label);
    expect(skipped).toEqual(['CALL_KEY_HOLDER', 'CALL_NEIGHBOR']);
  });

  it('S-B-050: 11 dk önceki uzak konum kişiyi "uzakta" saydırmaz', async () => {
    const p = await neighbourWithKey({ home: true });
    const old = new Date(Date.now() - 11 * 60_000).toISOString();
    const s = { ...loc(1000, 10), occurredAt: old };
    await w.h.rows(
      `INSERT INTO signal.signal (time, idempotency_key, device_id, protected_person_id, kind, payload)
       VALUES ($1, 'gec-sos', $2, $3, 'SOS', '{}')`,
      [old, randomUUID(), p],
    );
    const { id } = await w.claimed('SOS', { ...s, idempotencyKey: 'gec-sos' }, p);
    expect((await w.walkTo(id, 'CALL_KEY_HOLDER')).kind).toBe('CALL_KEY_HOLDER');
  });
});

describe('S-B-051 / S-B-052 arama', () => {
  let tel: TelephonyService;
  /** `answer`: sağlayıcı webhook'ları iletilsin mi (iletilmezse arama hep sürüyor görünür). */
  async function calling(answer: boolean) {
    const fake = new FakeProvider({
      stepMs: 1,
      talkMs: 1,
      transport: async (url, p) => {
        const u = new URL(url);
        if (answer) await tel.webhook(u.pathname.split('/').at(-1) as WebhookKind, u.searchParams.get('call')!, p);
      },
    });
    tel = new TelephonyService(w.h.db, w.h.outbox, fake, new MemoryRecordingStore(), TEL_ENV);
    w.withTelephony(tel);
    const person = await w.person();
    await tel.setContacts(person, [
      { role: 'WATCH', phone: '+905550000013' },
      { role: 'ELDER', phone: '+905550000014' },
    ]);
    return { fake, ...(await w.claimed('SOS', {}, person)) };
  }
  const call = (id: string, n = 1) =>
    w.api<{ calls: { status: string }[] }>('POST', `/events/${id}/chain/steps/${n}/call`);
  const callRows = (id: string) =>
    w.h.rows<{ status: string; error: string | null }>(
      'SELECT status, error FROM telephony.call WHERE event_id = $1 ORDER BY created_at, id',
      [id],
    );

  it.each([2, 5])('S-B-051: eşzamanlı %i "Ara" → tek arama', async (n) => {
    const { id } = await calling(false);
    const r = await Promise.all(Array.from({ length: n }, () => call(id)));
    expect(r.map((x) => x.status)).toEqual(Array(n).fill(200));
    expect(await callRows(id)).toHaveLength(1);
    expect((await w.event(id)).state).toBe('CONTACT_CHAIN');
  });

  it('S-B-051: arama sürerken ikinci "Ara" yeni arama açmaz; bittikten sonra açar', async () => {
    const live = await calling(false);
    await call(live.id);
    expect((await call(live.id)).body.calls).toHaveLength(1);

    await w.reset();
    const done = await calling(true);
    await call(done.id);
    await done.fake.settled;
    await call(done.id);
    await done.fake.settled;
    expect((await callRows(done.id)).map((c) => c.status)).toEqual(['completed', 'completed']);
  });

  it.each([
    [90, 1],
    [121, 2],
  ])('S-B-051: %i sn önceki asılı "queued" satırla "Ara" → toplam %i arama', async (ageSec, total) => {
    const { id } = await calling(false);
    await call(id);
    await w.h.rows(
      `UPDATE telephony.call SET status = 'queued', updated_at = now() - make_interval(secs => $2),
         created_at = now() - make_interval(secs => $2) WHERE event_id = $1`,
      [id, ageSec],
    );
    expect((await call(id)).status).toBe(200);
    const rows = await callRows(id);
    expect(rows).toHaveLength(total);
    if (total === 2) expect(rows[0]).toEqual({ status: 'failed', error: 'stale' });
  });

  const fault = {
    'zaman aşımı': () => Promise.reject(Object.assign(new Error('timeout'), { name: 'TimeoutError' })),
    '5xx': () => Promise.resolve(new Response('{"code":20500}', { status: 503 })),
  };
  it.each(['zaman aşımı', '5xx', 'operatör hattı tanımsız'] as const)(
    'S-B-052: CPaaS %s → arama başarısız görünür, zincir elle sürer, dönünce yeniden aranır',
    async (kind) => {
      const agent = kind !== 'operatör hattı tanımsız';
      let down = true;
      const http = (async () => {
        if (down && agent) return fault[kind as keyof typeof fault]();
        return new Response(JSON.stringify({ sid: 'CA1' }), { status: 201 });
      }) as unknown as typeof fetch;
      const twilio = new TwilioProvider({ accountSid: 'AC1', authToken: 't', from: '+908500000000' }, http);
      const build = (agentNumber: string) => {
        const env = { ...TEL_ENV, CPAAS_AGENT_NUMBER: agentNumber, CPAAS_SOFTPHONE: 'off' };
        const t = new TelephonyService(w.h.db, w.h.outbox, twilio, new MemoryRecordingStore(), env);
        w.withTelephony(t);
        return t;
      };
      const t = build(agent ? '+902120000000' : '');
      const person = await w.person();
      await t.setContacts(person, [{ role: 'WATCH', phone: '+905550000013' }]);
      const { id } = await w.claimed('SOS', {}, person);

      const failed = await call(id);
      expect(failed.status).toBe(200);
      expect(failed.body.calls[0]).toMatchObject({ status: 'failed' });
      expect(JSON.stringify(failed.body.calls)).not.toContain('+90555');
      expect((await w.event(id)).state).toBe('CONTACT_CHAIN');
      expect((await w.current(id))!.n).toBe(1); // sonuç operatörün; başarısız arama adımı kapatmaz

      down = false;
      build('+902120000000');
      expect((await call(id)).status).toBe(200);
      const statuses = (await callRows(id)).map((r) => r.status);
      expect(statuses).toHaveLength(2);
      expect(statuses[1]).not.toBe('failed');

      // Masa hattından aradı: sonucu elle yazar.
      expect((await w.result(id, 1, { result: 'NO_ANSWER' })).status).toBe(200);
      expect((await w.current(id))!.n).toBe(2);
    },
  );
});

describe('S-B-053 yakın "iyi" dedi', () => {
  // Kurul kararı (ekler E1): kişinin yanında olmayan yakının "iyi"si teyit değildir; zincir sürer.
  const TARGETS = [
    ['CALL_CONTACT', 'SOS'],
    ['CALL_KEY_HOLDER', 'SOS'],
    ['CALL_CONTACT', 'FALL'],
    ['CALL_KEY_HOLDER', 'FALL'],
    ['CALL_NEIGHBOR', 'FALL'],
    ['CALL_CONTACT', 'INACTIVITY'],
    ['CALL_KEY_HOLDER', 'INACTIVITY'],
    ['CALL_NEIGHBOR', 'INACTIVITY'],
  ] as const;
  it.each(TARGETS)('S-B-053: %s, %s: uzaktan "iyi" → teyit yok, sıradaki adım gelir', async (kind, type) => {
    const { id } = await w.claimed(type, {}, await neighbourWithKey());
    const step = await w.walkTo(id, kind);
    for (const extra of [{}, { withPerson: false }]) {
      const cur = (await w.current(id))!;
      if (cur.target !== step.target) break;
      expect((await w.result(id, cur.n, { result: 'REACHED', assessment: 'OK', ...extra })).status).toBe(200);
      expect((await w.event(id)).state).toBe('CONTACT_CHAIN');
      const done = (await w.steps(id)).find((s) => s.n === cur.n)!;
      expect(done.reason).toBe('O-STEP-OK-NOT-WITH');
    }
    expect((await w.current(id))!.n).toBeGreaterThan(step.n);
  });

  it.each(TARGETS)('S-B-053: %s, %s: "yanındayım, iyi" → CONFIRMED_OK', async (kind, type) => {
    const { id } = await w.claimed(type, {}, await neighbourWithKey());
    const step = await w.walkTo(id, kind);
    const r = await w.result(id, step.n, { result: 'REACHED', assessment: 'OK', withPerson: true });
    expect(r.status).toBe(200);
    expect((await w.event(id)).state).toBe('CONFIRMED_OK');
  });

  it('S-B-053: uzaktan "iyi" sonrası operatör yine de "iyi" kapatırsa gerekçe ister ve amir görür', async () => {
    const { id } = await w.claimed('SOS');
    const step = await w.walkTo(id, 'CALL_CONTACT');
    await w.result(id, step.n, { result: 'REACHED', assessment: 'OK' });
    expect((await w.closeEvent(id, { outcome: 'OK' })).body.code).toBe('O-ERR-CLOSE-REASON');
    expect((await w.closeEvent(id, { outcome: 'OK', note: 'kızı görüntülü konuşmuş' })).status).toBe(204);
    expect(await w.alertsOf(id)).toEqual(['O-CLOSE-UNVERIFIED']);
  });
});

describe('S-B-054 112 son sınırı geçti', () => {
  const LIMIT = { SOS: 180, FALL: 300, INACTIVITY: 1200 } as const;
  const cases = (Object.keys(LIMIT) as (keyof typeof LIMIT)[]).flatMap((type) =>
    (['OPERATOR_QUEUE', 'OPERATOR_ASSIGNED', 'CONTACT_CHAIN'] as const).map((s) => [type, s] as const),
  );
  const deadlineRows = (id: string) =>
    w.h.rows<{ persistent: boolean; resolved_at: Date | null }>(
      `SELECT persistent, resolved_at FROM event.supervisor_alert WHERE event_id = $1 AND code = 'O-112-DEADLINE'`,
      [id],
    );
  it.each(cases)(
    'S-B-054: %s, %s: sınırdan önce uyarı yok, sonra tek kalıcı uyarı; 112 aranınca kapanır',
    async (type, state) => {
      const { id } = await w.inState(type, state);
      const [{ since }] = (await w.h.rows<{ since: Date }>(
        `SELECT greatest(min(t.at), max(e.escalated_at)) AS since FROM event.event e
       JOIN event.transition t ON t.event_id = e.id AND t.to_state = 'OPERATOR_QUEUE' WHERE e.id = $1`,
        [id],
      )) as [{ since: Date }];
      const at = (sec: number) => new Date(new Date(since).getTime() + sec * 1000);
      await w.s.ladder.sweep(at(LIMIT[type] - 1));
      await w.drain();
      expect(await deadlineRows(id)).toEqual([]);
      await w.s.ladder.sweep(at(LIMIT[type] + 1));
      await w.s.ladder.sweep(at(LIMIT[type] + 60));
      await w.drain();
      expect(await deadlineRows(id)).toEqual([{ persistent: true, resolved_at: null }]);

      if (state === 'OPERATOR_QUEUE') await w.s.chain.claim(id, OP);
      await w.escalate(id);
      await w.reach112(id);
      await w.s.ladder.sweep(at(LIMIT[type] + 120));
      expect((await deadlineRows(id))[0]!.resolved_at).not.toBeNull();
    },
  );

  it('S-B-054: kişiye ulaşıldıysa ya da olay testse sınır uyarısı çıkmaz', async () => {
    const ok = await w.inState('SOS', 'CONFIRMED_OK');
    const test = await w.queued('TEST');
    await w.s.ladder.sweep(new Date(Date.now() + 3600_000));
    await w.drain();
    expect(await deadlineRows(ok.id)).toEqual([]);
    expect(await deadlineRows(test.id)).toEqual([]);
  });
});

describe('S-B-055 işitme / konuşma güçlüğü', () => {
  it('S-B-055: ilk cihaz çevrimiçi → bir deneme, sonra yakın', async () => {
    const p = await w.person({ impaired: true });
    await w.device(p, 'WEAROS_WATCH', 1);
    await w.device(p, 'ANDROID_PHONE', 1, null);
    const { id } = await w.claimed('SOS', fromHomeUnit(), p);
    expect((await w.current(id))!.kind).toBe('CALL_WATCH');
    await w.result(id, 1, { result: 'NO_ANSWER' });
    const steps = await w.steps(id);
    expect(steps.filter((s) => s.reason === 'O-SKIP-IMPAIRED').map((s) => s.kind)).toEqual([
      'CALL_PHONE',
      'CALL_REDIAL',
    ]);
    expect(label((await w.current(id))!)).toBe('CALL_CONTACT:1');
  });

  it('S-B-055: ilk cihaz çevrimdışı atlandı → telefon yine denenir, ancak sonra yakın', async () => {
    const p = await w.person({ impaired: true });
    await w.device(p, 'WEAROS_WATCH', 60);
    await w.device(p, 'ANDROID_PHONE', 1, null);
    const { id } = await w.claimed('SOS', fromHomeUnit(), p);
    const cur = (await w.current(id))!;
    expect(cur.kind).toBe('CALL_PHONE');
    await w.result(id, cur.n, { result: 'NO_ANSWER' });
    expect(label((await w.current(id))!)).toBe('CALL_CONTACT:1');
  });

  it('S-B-055: güçlüğü olmayan kişide bütün cihazlar denenir (karşı örnek)', async () => {
    const { id } = await w.claimed('SOS', {}, await w.person());
    await w.result(id, 1, { result: 'NO_ANSWER' });
    expect((await w.current(id))!.kind).toBe('CALL_PHONE');
  });
});

describe('S-B-056 112 adımı ulaşıldı', () => {
  it.each(['CONTACT_CHAIN', 'CONFIRMED_EMERGENCY'] as const)(
    'S-B-056: %s → DISPATCH, süreç NOTIFIED, aileye push + SMS + sesli F-EVT-112',
    async (from) => {
      w.withNotify();
      const p = await w.familyPerson();
      const { id } = await w.inState('SOS', from, p);
      const step = from === 'CONTACT_CHAIN' ? await w.walkTo(id, 'CALL_112') : (await w.current(id))!;
      expect(step.kind).toBe('CALL_112');

      const script = await w.api<{ stepScript?: string }>('GET', `/events/${id}/script?kind=dispatch112`);
      expect(script.status).toBe(200);
      expect(await w.audit(id, 'event.script_viewed')).toHaveLength(1);
      expect((await w.api('POST', `/events/${id}/chain/steps/${step.n}/script-read`)).status).toBe(200);
      expect((await w.steps(id)).find((s) => s.n === step.n)!.scriptReadAt).toBeDefined();

      expect((await w.result(id, step.n, { result: 'REACHED' })).status).toBe(200);
      expect((await w.event(id)).state).toBe('DISPATCH');
      await w.drain();
      const d = await w.api('GET', `/events/${id}/dispatch`);
      expect(d.body).toMatchObject({ status: 'NOTIFIED', open: true, notifiedBy: OP });
      const sent = (await w.planned(id)).filter((x) => x.startsWith('F-EVT-112:'));
      expect(sent).toEqual(['F-EVT-112:PUSH', 'F-EVT-112:SMS', 'F-EVT-112:SMS', 'F-EVT-112:VOICE']);
    },
  );
});

describe("S-B-057 112'ye ulaşılamadı", () => {
  const RESULTS = ['BUSY', 'NO_ANSWER', 'WRONG_NUMBER'] as const;
  it.each([1, 3, 10].flatMap((n) => RESULTS.map((r) => [n, r] as const)))(
    'S-B-057: %i kez %s → her seferinde yeni 112 adımı, sonunda ulaşılınca DISPATCH',
    async (times, result) => {
      const { id } = await w.inState('SOS', 'CONFIRMED_EMERGENCY');
      for (let i = 0; i < times; i++) {
        const cur = (await w.current(id))!;
        expect(cur.kind).toBe('CALL_112');
        expect((await w.result(id, cur.n, { result })).status).toBe(200);
        expect((await w.event(id)).state).toBe('CONFIRMED_EMERGENCY');
      }
      expect((await w.steps(id)).filter((s) => s.kind === 'CALL_112')).toHaveLength(times + 1);
      await w.reach112(id);
      expect((await w.event(id)).state).toBe('DISPATCH');
    },
  );

  it("S-B-057: 112'ye ulaşılamayan acil teyitli olay 60 sn sonra amirde kalıcı uyarı", async () => {
    const { id } = await w.inState('SOS', 'CONFIRMED_EMERGENCY');
    await w.result(id, (await w.current(id))!.n, { result: 'BUSY' });
    await w.s.ladder.sweep(new Date(Date.now() + 61_000));
    expect(await w.alertsOf(id)).toContain('O-EMERGENCY-NO-112');
  });

  it("S-B-057: 112'ye 2 kez ulaşılamadı → amire hemen O-112-UNREACHED; her yeni denemede bir kez", async () => {
    const { id } = await w.inState('SOS', 'CONFIRMED_EMERGENCY');
    const try112 = async (body: Record<string, unknown>) => w.result(id, (await w.current(id))!.n, body);
    await try112({ result: 'BUSY' });
    await try112({ result: 'SKIPPED', reason: 'hat düştü' }); // deneme değil
    expect(await w.alertsOf(id)).toEqual([]);
    await try112({ result: 'NO_ANSWER' });
    expect(await w.alertsOf(id)).toEqual(['O-112-UNREACHED']);
    await try112({ result: 'SKIPPED', reason: 'hat düştü' });
    expect(await w.alertsOf(id)).toEqual(['O-112-UNREACHED']);
    await try112({ result: 'BUSY' });
    expect(await w.alertsOf(id)).toEqual(['O-112-UNREACHED', 'O-112-UNREACHED']);
  });

  it("S-B-057: test olayında 112'ye ulaşılamaması amire uyarı üretmez", async () => {
    const { id } = await w.claimed('TEST');
    await w.escalate(id, { reason: 'deneme' });
    for (let i = 0; i < 3; i++) await w.result(id, (await w.current(id))!.n, { result: 'BUSY' });
    expect(await w.alertsOf(id)).toEqual([]);
  });
});

describe('S-B-058 112 adımı atlanamaz', () => {
  it.each(['CONTACT_CHAIN', 'CONFIRMED_EMERGENCY'] as const)(
    'S-B-058: %s: "Atla" 112 kararını düşürmez, yeni 112 adımı bekler',
    async (state) => {
      const { id } = await w.inState('SOS', state);
      const step = await w.walkTo(id, 'CALL_112');
      expect((await w.result(id, step.n, { result: 'SKIPPED' })).status).toBe(400); // gerekçesiz
      const before = (await w.event(id)).state;
      await w.result(id, step.n, { result: 'SKIPPED', reason: 'gerek yok' });
      const cur = (await w.current(id))!;
      expect(cur.kind).toBe('CALL_112');
      expect((await w.event(id)).state).toBe(before);
      await w.drain();
      expect((await w.api('GET', `/events/${id}/dispatch`)).status).toBe(404); // sahte 112 süreci açılmaz
      if (state === 'CONFIRMED_EMERGENCY')
        expect((await w.closeEvent(id, { outcome: 'OK', note: 'x' })).body.code).toBe('O-ERR-CLOSE-EMERGENCY-ONLY');
    },
  );
});

describe('S-B-059 Ctrl+1', () => {
  it.each(['OPERATOR_ASSIGNED', 'CONTACT_CHAIN', 'CONFIRMED_EMERGENCY'] as const)(
    'S-B-059: %s → CONFIRMED_EMERGENCY, sıradaki adım 112, denetimde önceki durum',
    async (state) => {
      const { id } = await w.inState('SOS', state);
      expect((await w.escalate(id, { reason: 'UNREACHABLE' })).status).toBe(200);
      expect((await w.event(id)).state).toBe('CONFIRMED_EMERGENCY');
      expect((await w.current(id))!.kind).toBe('CALL_112');
      expect((await w.steps(id)).filter((s) => !s.result)).toHaveLength(1);
      expect((await w.audit(id, 'chain.escalate_112'))[0]!.data).toEqual({ from: state, reason: 'UNREACHABLE' });
      expect((await w.escalate(id)).status).toBe(200); // yinelenebilir: ikinci 112 adımı doğurmaz
      expect((await w.steps(id)).filter((s) => s.kind === 'CALL_112' && !s.result)).toHaveLength(1);
    },
  );

  // T-105: gerekçe artık isteğe bağlı; 112 kararı yazı yüzünden beklemez.
  it.each([
    ['yok', {}, 200],
    ['boş', { reason: '' }, 200],
    ['1 karakter', { reason: 'x' }, 200],
    ['500 karakter', { reason: 'x'.repeat(500) }, 200],
    ['501 karakter', { reason: 'x'.repeat(501) }, 400],
    ['sayı', { reason: 5 }, 400],
  ])('S-B-059: gerekçe %s → %i', async (_ad, body, status) => {
    const { id } = await w.claimed('SOS');
    expect((await w.escalate(id, body)).status).toBe(status);
    expect((await w.event(id)).state).toBe(status === 200 ? 'CONFIRMED_EMERGENCY' : 'OPERATOR_ASSIGNED');
  });

  it.each(['OPERATOR_QUEUE', 'DISPATCH'] as const)('S-B-059: %s durumunda kısayol 409', async (state) => {
    const { id } = await w.inState('SOS', state);
    expect((await w.escalate(id)).status).toBe(409);
    expect((await w.event(id)).state).toBe(state);
  });
});

describe('S-B-060 "iyi" teyidinden sonra kötüleşme', () => {
  // Kurul kararı (ekler E2): CONFIRMED_OK → CONFIRMED_EMERGENCY gerekçeyle açıldı.
  it.each([5, 120])('S-B-060: teyitten %i sn sonra Ctrl+1 → acil yolu, 112 süreci ve takip', async (sec) => {
    const { id } = await w.inState('SOS', 'CONFIRMED_OK');
    await w.h.rows(`UPDATE event.transition SET at = at - make_interval(secs => $2) WHERE event_id = $1`, [id, sec]);
    const none = await w.escalate(id);
    expect([none.status, none.body.code]).toEqual([400, 'O-ERR-REASON-REQUIRED']);
    expect((await w.event(id)).state).toBe('CONFIRMED_OK');

    expect((await w.escalate(id, { reason: 'konuşurken bayıldı' })).status).toBe(200);
    expect((await w.event(id)).state).toBe('CONFIRMED_EMERGENCY');
    expect((await w.audit(id, 'chain.escalate_112'))[0]!.data).toEqual({ from: 'CONFIRMED_OK' });
    await w.reach112(id);
    expect((await w.api('GET', `/events/${id}/dispatch`)).body.status).toBe('NOTIFIED');
    expect((await w.closeEvent(id, { outcome: 'EMERGENCY' })).status).toBe(204);
    expect(w.s.timers.pendingIds().some((x) => x.includes(id) && x.includes('follow-up'))).toBe(true);
  });

  it('S-B-060: "iyi" teyitli olay doğrudan EMERGENCY ile kapanmaz (112 atlanmasın)', async () => {
    const { id } = await w.inState('SOS', 'CONFIRMED_OK');
    const r = await w.closeEvent(id, { outcome: 'EMERGENCY' });
    expect([r.status, r.body.code]).toEqual([409, 'O-ERR-CLOSE-CONFIRMED-OK']);
    expect((await w.event(id)).state satisfies EventState).toBe('CONFIRMED_OK');
  });
});
