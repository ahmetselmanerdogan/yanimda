import type { KafkaEnvelope, Signal } from '@yanimda/contracts';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { bus } from '../src/common/bus';
import { InMemoryTimers } from '../src/common/timers/memory-timers';
import { ChainService } from '../src/modules/chain/chain.service';
import { buildDispatchScript } from '../src/modules/chain/dispatch-script';
import { latestTriage, type PersonFacts } from '../src/modules/chain/person';
import { loadProcedures } from '../src/modules/chain/procedures';
import type { EventService } from '../src/modules/event/event.service';
import { createHarness, type Harness, sig } from './support/harness';

/**
 * T-024 kapatma ve 112 şablonu (E-06, E-07). Kabul:
 *  - EMERGENCY kapatınca 24 saat sonra FOLLOW_UP olayı oluşur (zamanlayıcı enjekte), P4 kuyrukta
 *  - kapatma: sonuç zorunlu, not ≤ 2000, takip araması isteğe bağlı (EMERGENCY'de zorunlu)
 *  - şablon tüm alanları doldurur, T-105: boş alanın satırı yok; yalnız olayı yürüten operatöre
 */
const PERSON = '00000000-0000-0000-0000-0000000000c1';
let h: Harness;
let timers: InMemoryTimers;
let events: EventService;
let chain: ChainService;
beforeAll(async () => {
  h = await createHarness();
});
beforeEach(async () => {
  await h.reset();
  timers = new InMemoryTimers();
  events = h.events(timers);
  chain = new ChainService(h.db, events, loadProcedures());
});
afterAll(async () => {
  await h.close();
});

const deliver = (s: ReturnType<typeof sig>) =>
  bus.deliver<Signal>('signal.received', { payload: s } as unknown as KafkaEnvelope<Signal>);
async function claimed(person = 'pp-1', kind = 'SOS', extra: Record<string, unknown> = {}) {
  await deliver(sig(kind, { protectedPersonId: person, ...extra }));
  const [{ id, state }] = await h.rows<{ id: string; state: string }>(
    "SELECT id, state FROM event.event WHERE protected_person_id = $1 AND state <> 'CLOSED'",
    [person],
  );
  if (state === 'DEVICE_PROMPT') await timers.fire(id, 'prompt-expire'); // cevap yok → kuyruk
  await chain.claim(id, 'op-1');
  return id;
}
const status = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'ok';
  } catch (e) {
    return (e as { status?: number }).status;
  }
};

describe('kapatma ve takip araması', () => {
  it('EMERGENCY → varsayılan 24 saat; tetiklenince FOLLOW_UP P4 kuyrukta', async () => {
    const id = await claimed();
    await chain.escalate112(id, 'op-1', { reason: 'düştü, kalkamıyor' });
    await chain.stepResult(id, 7, 'op-1', { result: 'REACHED' }); // T-087: 112 7. adım
    await chain.close(id, 'op-1', { outcome: 'EMERGENCY', note: 'ambulans yolda' });
    expect(timers.delayOf(`${id}.follow-up`)).toBe(24 * 3600 * 1000);
    await timers.fire(id, 'follow-up');
    const fu = (await events.queuePage({ limit: 50, offset: 0 })).items.filter((i) => i.type === 'FOLLOW_UP');
    expect(fu).toHaveLength(1);
    expect(fu[0]).toMatchObject({ priority: 4, state: 'OPERATOR_QUEUE' });
    const [a] = await h.rows<{ data: { hours: number } }>(
      "SELECT data FROM audit.log WHERE action = 'event.follow_up_planned' AND entity_id = $1",
      [id],
    );
    expect(a!.data).toEqual({ hours: 24 });
  });

  it('EMERGENCY özel süre; diğer sonuçlarda istenirse planlanır, istenmezse planlanmaz', async () => {
    const a = await claimed('pp-a');
    await chain.close(a, 'op-1', { outcome: 'EMERGENCY', followUpAfterHours: 6 });
    expect(timers.delayOf(`${a}.follow-up`)).toBe(6 * 3600 * 1000);

    const b = await claimed('pp-b');
    await chain.close(b, 'op-1', { outcome: 'UNREACHABLE', followUpAfterHours: 2 });
    expect(timers.delayOf(`${b}.follow-up`)).toBe(2 * 3600 * 1000);

    const c = await claimed('pp-c');
    await chain.close(c, 'op-1', { outcome: 'FALSE_ALARM', note: 'yakını doğruladı' });
    expect(timers.pendingIds()).not.toContain(`${c}.follow-up`);
  });

  it('T-063: TEST olayı kapanışı takip planlamaz (gerçek FOLLOW_UP olayı doğmaz, metrik kirlenmez)', async () => {
    const id = await claimed('pp-t', 'TEST');
    const [ev] = await h.rows<{ is_test: boolean }>('SELECT is_test FROM event.event WHERE id = $1', [id]);
    expect(ev!.is_test).toBe(true);
    await chain.close(id, 'op-1', { outcome: 'TEST', followUpAfterHours: 24 });
    expect(timers.pendingIds()).not.toContain(`${id}.follow-up`);
    const planned = await h.rows(
      "SELECT 1 FROM audit.log WHERE action = 'event.follow_up_planned' AND entity_id = $1",
      [id],
    );
    expect(planned).toHaveLength(0);
  });

  it('takip zamanlayıcısı kaynak olay kapanmamışsa (geri alınan kapanış) olay açmaz', async () => {
    const id = await claimed('pp-o');
    await timers.fire(id, 'follow-up');
    const fu = await h.rows("SELECT 1 FROM event.event WHERE type = 'FOLLOW_UP'");
    expect(fu).toHaveLength(0);
    // açık olaya da yabancı kaynak olarak eklenmez
    const [ev] = await h.rows<{ src: string[] }>('SELECT source_signal_ids AS src FROM event.event WHERE id = $1', [
      id,
    ]);
    expect(ev!.src.filter((x) => x.startsWith('follow-up:'))).toEqual([]);
  });

  it('doğrulama: sonuç zorunlu/geçerli, not ≤ 2000, takip 1–168 tamsayı', async () => {
    const id = await claimed();
    expect(await status(chain.close(id, 'op-1', {}))).toBe(400);
    expect(await status(chain.close(id, 'op-1', { outcome: 'BELKI' }))).toBe(400);
    expect(await status(chain.close(id, 'op-1', { outcome: 'OK', note: 'x'.repeat(2001) }))).toBe(400);
    for (const bad of [0, 169, 1.5, '24'])
      expect(await status(chain.close(id, 'op-1', { outcome: 'OK', followUpAfterHours: bad }))).toBe(400);
    expect((await events.get(id)).state).toBe('OPERATOR_ASSIGNED'); // hiçbiri yazılmadı
    expect(await status(chain.close(id, 'op-1', { outcome: 'OK', note: 'x'.repeat(2000) }))).toBe('ok');
  });
});

describe('T-105 aileye bırakılan özet', () => {
  const summary = async (id: string) =>
    (await h.rows<{ s: unknown }>('SELECT family_summary AS s FROM event.event WHERE id = $1', [id]))[0]!.s;
  it('kapanışla yazılır; kod ve not doğrulanır; "iyi" özeti ulaşılamadı sonucuyla reddedilir', async () => {
    const id = await claimed();
    await chain.stepResult(id, 1, 'op-1', { result: 'REACHED', assessment: 'OK' });
    const close = (familySummary: unknown, outcome = 'OK') => chain.close(id, 'op-1', { outcome, familySummary });
    expect(await status(close({ code: 'F-SUM-X' }))).toBe(400);
    expect(await status(close({ code: 'F-SUM-OK', note: 'x'.repeat(201) }))).toBe(400);
    expect(await status(close({ code: 'F-SUM-OK' }, 'UNREACHABLE'))).toBe(400);
    expect((await events.get(id)).state).toBe('CONFIRMED_OK');
    await close({ code: 'F-SUM-OK', note: 'Akşam yine arayacağız' });
    expect(await summary(id)).toEqual({ code: 'F-SUM-OK', note: 'Akşam yine arayacağız' });
    const b = await claimed('pp-b');
    await chain.close(b, 'op-1', { outcome: 'FALSE_ALARM', note: 'Yanlışlıkla basmış' });
    expect(await summary(b)).toBeNull();
  });

  describe('özet zincirle uyuşmalı (aileye olmamış şey söylenmez)', () => {
    type Prep = (id: string) => Promise<unknown>;
    const step = (id: string, n: number, body: object) => chain.stepResult(id, n, 'op-1', body);
    const unreachedUntil = async (id: string, n: number) => {
      for (let i = 1; i < n; i++) await step(id, i, { result: 'NO_ANSWER' });
    };
    const none: Prep = () => Promise.resolve();
    const contactSays =
      (withPerson?: boolean): Prep =>
      async (id) => {
        await unreachedUntil(id, 4);
        await step(id, 4, { result: 'REACHED', assessment: 'OK', ...(withPerson ? { withPerson } : {}) });
      };
    const personOk: Prep = (id) => step(id, 1, { result: 'REACHED', assessment: 'OK' });
    const personBad: Prep = (id) => step(id, 1, { result: 'REACHED', assessment: 'EMERGENCY' });
    const called112: Prep = async (id) => {
      const r = await chain.escalate112(id, 'op-1', { reason: 'UNREACHABLE' });
      await step(id, r.chain!.current!, { result: 'REACHED' });
    };
    const n112 = { notified112: true };

    it.each<[string, string, string, Prep, object]>([
      ['F-SUM-OK', 'OK', 'kimseyle görüşülmedi', none, {}],
      ['F-SUM-OK', 'OK', 'yakını uzaktan "iyidir" dedi', contactSays(), {}],
      ['F-SUM-OK', 'OK', 'görüşüldü ama değerlendirme girilmedi', (id) => step(id, 1, { result: 'REACHED' }), {}],
      ['F-SUM-OK', 'EMERGENCY', 'acil', personBad, {}],
      ['F-SUM-112', 'EMERGENCY', '112 aranmadı', personBad, {}],
      ['F-SUM-112', 'UNREACHABLE', '112 aranmadı', none, {}],
      ['F-SUM-112', 'OK', 'sonuç iyi', personOk, n112],
      ['F-SUM-FALSE', 'OK', 'sonuç iyi', personOk, {}],
      ['F-SUM-FALSE', 'UNREACHABLE', 'ulaşılamadı', none, {}],
      ['F-SUM-FALSE', 'EMERGENCY', 'acil', personBad, {}],
      ['F-SUM-UNREACHABLE', 'OK', 'sonuç iyi', personOk, {}],
      ['F-SUM-UNREACHABLE', 'FALSE_ALARM', 'yanlış alarm', none, {}],
      ['F-SUM-UNREACHABLE', 'EMERGENCY', 'acil', personBad, {}],
    ])('%s + %s (%s) → 400, olay kapanmaz', async (code, outcome, _, prep, extra) => {
      const id = await claimed();
      await prep(id);
      await expect(chain.close(id, 'op-1', { outcome, ...extra, familySummary: { code } })).rejects.toMatchObject({
        status: 400,
        response: { code: 'O-ERR-SUMMARY-MISMATCH' },
      });
      expect((await events.get(id)).state).not.toBe('CLOSED');
      expect(await summary(id)).toBeNull();
    });

    it.each<[string, string, string, Prep, object]>([
      ['F-SUM-OK', 'OK', 'kişi iyi olduğunu söyledi', personOk, {}],
      ['F-SUM-OK', 'OK', 'yakını yanında', contactSays(true), {}],
      ['F-SUM-OK', 'FALSE_ALARM', 'kişi iyi olduğunu söyledi', personOk, {}],
      ['F-SUM-112', 'EMERGENCY', 'zincirde arandı', called112, {}],
      ['F-SUM-112', 'EMERGENCY', 'zincir dışında arandı', personBad, n112],
      ['F-SUM-112', 'UNREACHABLE', 'zincir dışında arandı', none, n112],
      ['F-SUM-FALSE', 'FALSE_ALARM', 'yanlış alarm', none, { note: 'Yanlışlıkla basmış' }],
      ['F-SUM-UNREACHABLE', 'UNREACHABLE', 'ulaşılamadı', none, {}],
    ])('%s + %s (%s) → yazılır', async (code, outcome, _, prep, extra) => {
      const id = await claimed();
      await prep(id);
      await chain.close(id, 'op-1', { outcome, ...extra, familySummary: { code } });
      expect(await summary(id)).toMatchObject({ code });
    });
  });
});

describe('konsola açık alanlar: emergencyConfirmed, personReached', () => {
  it('kuyruk satırında emergencyConfirmed: teyitten sonra true, kuyruğa dönse de sürer', async () => {
    const id = await claimed('pp-q1');
    const other = await claimed('pp-q2');
    const flag = async () => {
      const { items } = await events.queuePage({ limit: 50, offset: 0 });
      expect(items.find((i) => i.eventId === other)!.emergencyConfirmed).toBe(false);
      expect((await events.queueItem(id))!.emergencyConfirmed).toBe(
        items.find((i) => i.eventId === id)!.emergencyConfirmed,
      );
      return items.find((i) => i.eventId === id)!.emergencyConfirmed;
    };
    expect(await flag()).toBe(false);
    const n = (await chain.get(id)).chain!.current!;
    await chain.stepResult(id, n, 'op-1', { result: 'REACHED', assessment: 'EMERGENCY' });
    expect(await flag()).toBe(true);
    await events.unclaim(id, 'op-1', 'vardiya bitti');
    expect((await events.get(id)).state).toBe('OPERATOR_QUEUE');
    expect(await flag()).toBe(true);
  });

  it('personReached kapanış denetimiyle aynı: kişi cevap verdi ya da kendisi aradı; eşleşmemiş arayan sayılmaz', async () => {
    const id = await claimed('pp-r1');
    expect((await chain.get(id)).personReached).toBe(false);
    const call = (role: string | null) =>
      h.rows(
        `INSERT INTO telephony.inbound_call (id, provider, provider_call_id, event_id, caller_role, status, answered_at)
         VALUES (gen_random_uuid(), 'fake', gen_random_uuid()::text, $1, $2, 'completed', now())`,
        [id, role],
      );
    await call(null);
    expect((await chain.get(id)).personReached).toBe(false);
    expect(await status(chain.close(id, 'op-1', { outcome: 'OK' }))).not.toBe('ok'); // gerekçe ister
    await call('ELDER');
    expect((await chain.get(id)).personReached).toBe(true);
    expect(await status(chain.close(id, 'op-1', { outcome: 'OK' }))).toBe('ok');

    const other = await claimed('pp-r2');
    const n = (await chain.get(other)).chain!.current!;
    const res = await chain.stepResult(other, n, 'op-1', { result: 'REACHED', assessment: 'OK' });
    expect(res.personReached).toBe(true); // işlemin kendi cevabında da
  });
});

describe('ulaşılamayan alarm ve 112 (denetim bulgu 4)', () => {
  const alerts = async () =>
    (
      await h.rows<{ envelope: { payload: { code: string; eventId: string } } }>(
        "SELECT envelope FROM event.outbox WHERE topic = 'supervisor.alert' ORDER BY id",
      )
    ).map((r) => r.envelope.payload);
  const states = async (id: string) =>
    (
      await h.rows<{ to: string }>('SELECT to_state AS "to" FROM event.transition WHERE event_id = $1 ORDER BY at', [
        id,
      ])
    ).map((r) => r.to);

  it('SOS ulaşılamadı, 112 aranmadı → kapanır ama audit + amire O-CLOSE-UNREACHABLE-NO-112', async () => {
    const id = await claimed('pp-u1');
    await chain.close(id, 'op-1', { outcome: 'UNREACHABLE' });
    const [audit] = await h.rows<{ data: Record<string, unknown> }>(
      "SELECT data FROM audit.log WHERE action = 'event.closed_without_112' AND entity_id = $1",
      [id],
    );
    expect(audit!.data).toMatchObject({ type: 'SOS', outcome: 'UNREACHABLE' });
    expect(await alerts()).toContainEqual(expect.objectContaining({ code: 'O-CLOSE-UNREACHABLE-NO-112', eventId: id }));
    expect(await states(id)).not.toContain('DISPATCH');
  });

  it('112 sınırı olan hareketsizlik de uyarısız kapanmaz; sınırı olmayan P3’te uyarı yok', async () => {
    const quiet = await claimed('pp-u5', 'SOS');
    await h.rows("UPDATE event.event SET type = 'INACTIVITY', priority = 2 WHERE id = $1", [quiet]);
    await chain.close(quiet, 'op-1', { outcome: 'UNREACHABLE' });
    expect(await alerts()).toContainEqual(
      expect.objectContaining({ code: 'O-CLOSE-UNREACHABLE-NO-112', eventId: quiet }),
    );

    const low = await claimed('pp-u7', 'SOS');
    await h.rows("UPDATE event.event SET type = 'WATCH_OFF', priority = 3 WHERE id = $1", [low]);
    await chain.close(low, 'op-1', { outcome: 'UNREACHABLE' });
    expect((await alerts()).filter((a) => a.eventId === low)).toEqual([]);
  });

  it('tür ne olursa olsun 112 arandıysa süreç açılır: hareketsizlik ulaşılamadı + notified112 → DISPATCH', async () => {
    const id = await claimed('pp-u8', 'SOS');
    await h.rows("UPDATE event.event SET type = 'INACTIVITY', priority = 2 WHERE id = $1", [id]);
    await chain.close(id, 'op-1', { outcome: 'UNREACHABLE', notified112: true, familySummary: { code: 'F-SUM-112' } });
    expect(await states(id)).toEqual(expect.arrayContaining(['CONFIRMED_EMERGENCY', 'DISPATCH', 'CLOSED']));
  });

  it('FALL ulaşılamadı, 112 zincir dışında arandı → DISPATCH (ambulans takibi), sonuç UNREACHABLE, amir uyarısı yok', async () => {
    const id = await claimed('pp-u2', 'FALL');
    await chain.close(id, 'op-1', { outcome: 'UNREACHABLE', notified112: true });
    expect(await states(id)).toEqual(expect.arrayContaining(['CONFIRMED_EMERGENCY', 'DISPATCH', 'CLOSED']));
    const [ev] = await h.rows<{ confirmed_outcome: string }>(
      'SELECT confirmed_outcome FROM event.event WHERE id = $1',
      [id],
    );
    expect(ev!.confirmed_outcome).toBe('UNREACHABLE');
    expect((await alerts()).filter((a) => a.eventId === id)).toEqual([]);
  });

  it('alarm olmayan olayda (CALLBACK) ulaşılamadı → uyarı yok', async () => {
    const id = await claimed('pp-u3', 'CALLBACK_REQUEST');
    await chain.close(id, 'op-1', { outcome: 'UNREACHABLE' });
    expect((await alerts()).filter((a) => a.eventId === id)).toEqual([]);
  });
});

describe('112 şablonu', () => {
  it('kişi, yaş, tip ve konum dolar; bilinmeyen alanlar "bilinmiyor"; erişim audit’e içeriksiz', async () => {
    await h.pg.exec(
      `INSERT INTO profile.protected_person (id, display_name, birth_year) VALUES ('${PERSON}', 'Hatice K.', 1944)`,
    );
    const id = await claimed(PERSON, 'FALL', { location: { lat: 41.0123456, lng: 29.0654321 } });
    const s = await chain.dispatchScript(id, 'op-1', 'dispatch112');
    expect(s.fields).toEqual({
      type: 'Düşme',
      name: 'Hatice K.',
      age: String(new Date().getUTCFullYear() - 1944),
      address: '41.01235, 29.06543',
      conditions: 'bilinmiyor',
      medications: 'bilinmiyor',
      allergies: 'bilinmiyor',
      doorNote: 'bilinmiyor',
      city: null,
      location: '41.01235, 29.06543',
      homeAddress: null,
      away: false,
      locationAgeMin: 0,
      accuracyM: null,
      conscious: 'UNKNOWN',
      breathing: 'UNKNOWN',
    });
    expect(s.text).toContain('Kişi: Hatice K., 82 yaşında.');
    expect(s.text).not.toContain('bilinmiyor');
    expect(s.text).not.toMatch(/\{\w+\}/);
    const audit = await h.rows<{ data: unknown }>("SELECT data FROM audit.log WHERE action = 'event.script_viewed'");
    expect(audit.map((a) => a.data)).toEqual([{ kind: 'dispatch112' }]);
  });

  it('profil yoksa tüm kişi alanları "bilinmiyor"', async () => {
    const id = await claimed('pp-yok');
    const s = await chain.dispatchScript(id, 'op-1', 'dispatch112');
    expect(Object.values(s.fields).filter((v) => v === 'bilinmiyor')).toHaveLength(7);
  });

  describe('T-105 satırlar: sıra, evden uzak, boş alan', () => {
    const YEAR = new Date().getUTCFullYear();
    const HOME = { lat: 41.0, lng: 29.0 };
    const add = (cols: Record<string, unknown> = {}) => {
      const row = { id: PERSON, display_name: 'Ayşe Teyze', birth_year: YEAR - 80, ...cols };
      const k = Object.keys(row);
      return h.pg.query(
        `INSERT INTO profile.protected_person (${k.join(', ')}) VALUES (${k.map((_, i) => `$${i + 1}`).join(', ')})`,
        Object.values(row),
      );
    };
    const address = { address_line: 'Çınar Sk. 4 D:2', district: 'Selçuklu', city: 'Konya', ...HOME };
    const script = async (id: string) => (await chain.dispatchScript(id, 'op-1', 'dispatch112')).lines;
    const OPEN = 'Yanımda acil yardım servisinden arıyorum.';

    it('evde: il, adres, kişi, ne oldu — bilinmeyen satır yok', async () => {
      await add(address);
      const id = await claimed(PERSON, 'SOS', { location: { ...HOME, accuracyM: 10 } });
      expect(await script(id)).toEqual([
        { key: 'O-112-OPEN', text: `${OPEN} Konya ilindeki bir kişi için arıyorum, olay yerinde değilim.` },
        { key: 'O-112-ADDRESS', text: 'Adres: Çınar Sk. 4 D:2, Selçuklu, Konya.' },
        { key: 'O-112-PERSON', text: 'Kişi: Ayşe Teyze, 80 yaşında.' },
        { key: 'O-112-WHAT-SOS', text: 'Yardım düğmesine bastı, kendisine ulaşamadık.' },
      ]);
    });

    it('evden uzakta: konum önce, ev adresi ikinci; çok uzaktaysa kayıtlı il söylenmez', async () => {
      await add(address);
      const id = await claimed(PERSON, 'FALL', { location: { lat: 41.01, lng: 29.0, accuracyM: 20 } });
      expect((await script(id)).slice(0, 3)).toEqual([
        { key: 'O-112-OPEN', text: `${OPEN} Konya ilindeki bir kişi için arıyorum, olay yerinde değilim.` },
        {
          key: 'O-112-AWAY',
          text: 'Kişi evinde değil. Son konumu: 41.01000, 29.00000, yaklaşık 20 metre, 0 dakika önce.',
        },
        { key: 'O-112-HOME-REGISTERED', text: 'Kayıtlı ev adresi: Çınar Sk. 4 D:2, Selçuklu, Konya.' },
      ]);
      await h.pg.query('UPDATE event.event SET location = $2 WHERE id = $1', [
        id,
        JSON.stringify({ lat: 40, lng: 32, accuracyM: 20, at: new Date().toISOString() }),
      ]);
      expect((await script(id))[0]).toEqual({ key: 'O-112-OPEN-NO-CITY', text: `${OPEN} Olay yerinde değilim.` });
    });

    it('evden uzakta ama konum eskidi (cihaz sustu): yine önce konum, sonra kayıtlı ev adresi; adım atlanmaz', async () => {
      await add(address);
      const id = await claimed(PERSON, 'INACTIVITY');
      const at = (lat: number, accuracyM: number, min: number) =>
        h.pg.query('UPDATE event.event SET location = $2 WHERE id = $1', [
          id,
          JSON.stringify({ lat, lng: 29.0, accuracyM, at: new Date(Date.now() - min * 60_000 - 5_000).toISOString() }),
        ]);
      await at(41.03, 10, 14);
      expect((await chain.get(id)).location).toMatchObject({ state: 'UNKNOWN', ageMin: 14 }); // S5.5: şüphede atlama yok
      expect((await script(id)).slice(0, 3)).toEqual([
        { key: 'O-112-OPEN', text: `${OPEN} Konya ilindeki bir kişi için arıyorum, olay yerinde değilim.` },
        {
          key: 'O-112-LAST-LOCATION-ACC',
          text: 'Bilinen son konumu: 41.03000, 29.00000, yaklaşık 10 metre, 14 dakika önce.',
        },
        { key: 'O-112-HOME-REGISTERED', text: 'Kayıtlı ev adresi: Çınar Sk. 4 D:2, Selçuklu, Konya.' },
      ]);
      await at(42, 10, 14); // ~110 km: kayıtlı il söylenmez
      expect((await script(id))[0]!.key).toBe('O-112-OPEN-NO-CITY');
      await at(41.002, 60, 14); // hata payı düşülünce uzak değil: ev adresi önce
      expect((await script(id)).map((l) => l.key).slice(1, 3)).toEqual(['O-112-ADDRESS', 'O-112-LAST-LOCATION-ACC']);
      await h.pg.query(
        "UPDATE profile.protected_person SET hold_mode = 'TRAVEL', hold_until = now() + interval '1 day'",
      );
      await at(41.03, 10, 14);
      expect((await script(id)).map((l) => l.key).slice(0, 4)).toEqual([
        'O-112-OPEN-NO-CITY',
        'O-112-HOLD-TRAVEL',
        'O-112-LAST-LOCATION-ACC',
        'O-112-HOME-REGISTERED',
      ]);
    });

    it('konum kaba: ev adresi önce, bilinen son konum da okunur', async () => {
      await add(address);
      const id = await claimed(PERSON, 'INACTIVITY', { location: { lat: 41.05, lng: 29.0, accuracyM: 900 } });
      expect((await script(id)).map((l) => l.key)).toEqual([
        'O-112-OPEN',
        'O-112-ADDRESS',
        'O-112-LAST-LOCATION-ACC',
        'O-112-PERSON',
        'O-112-WHAT-INACTIVITY',
      ]);
    });

    it('seyahatte ve konum yok: uyarı + ev adresi; il söylenmez (S-B-134)', async () => {
      await add({ ...address, hold_mode: 'TRAVEL', hold_until: new Date(Date.now() + 86_400_000) });
      const lines = await script(await claimed(PERSON));
      expect(lines.slice(0, 3)).toEqual([
        { key: 'O-112-OPEN-NO-CITY', text: `${OPEN} Olay yerinde değilim.` },
        { key: 'O-112-HOLD-TRAVEL', text: 'Kişi seyahatte olabilir.' },
        { key: 'O-112-ADDRESS', text: 'Adres: Çınar Sk. 4 D:2, Selçuklu, Konya.' },
      ]);
    });

    it('görüşüldü: acil yardım istiyor, bilinç ve solunum cevaplardan; resmi ad varsa o okunur', async () => {
      await add(address);
      const id = await claimed(PERSON);
      await chain.stepResult(id, 1, 'op-1', {
        result: 'REACHED',
        assessment: 'EMERGENCY',
        triage: { conscious: 'YES', breathing: 'NO', bleedingOrPain: 'YES', fell: 'UNKNOWN' },
      });
      expect((await script(id)).slice(3)).toEqual([
        { key: 'O-112-WHAT-CONFIRMED', text: 'Kendisiyle görüştük, acil yardım istiyor.' },
        { key: 'O-112-CONSCIOUS-YES', text: 'Bilinci açık.' },
        { key: 'O-112-BREATHING-NO', text: 'Rahat nefes alamıyor.' },
        { key: 'O-112-BLEEDING', text: 'Kanaması ya da şiddetli ağrısı var.' },
      ]);
    });

    describe('"ne oldu" satırı yalnız söyleneni söyler', () => {
      const what = async (id: string) =>
        (await script(id)).filter((l) => l.key.startsWith('O-112-WHAT')).map((l) => l.key);
      const step = (id: string, n: number, body: object) => chain.stepResult(id, n, 'op-1', body);
      const toContact = async (id: string) => {
        for (const n of [1, 2, 3]) await step(id, n, { result: 'NO_ANSWER' });
      };

      it('kişi "iyiyim" dedi, sonra kızı 112 istedi: yakını istedi denir', async () => {
        const id = await claimed(PERSON, 'FALL');
        await step(id, 1, { result: 'REACHED', assessment: 'OK' });
        await chain.escalate112(id, 'op-1', { reason: 'CONTACT_REQUESTED' });
        expect(await what(id)).toEqual(['O-112-WHAT-CONTACT']);
      });

      it.each([
        ['kişi', async (id: string) => step(id, 1, { result: 'REACHED', assessment: 'OK' })],
        [
          'yanındaki yakını',
          async (id: string) => {
            await toContact(id);
            await step(id, 4, { result: 'REACHED', assessment: 'OK', withPerson: true });
          },
        ],
      ])('önce %s "iyi" dedi, sonra kötüleşti: ne "acil istiyor" ne "ulaşamadık"', async (_, ok) => {
        const id = await claimed(PERSON, 'FALL');
        await ok(id);
        await chain.escalate112(id, 'op-1', { reason: 'EMERGENCY_CONFIRMED' });
        expect((await script(id)).find((l) => l.key.startsWith('O-112-WHAT'))).toEqual({
          key: 'O-112-WHAT-AFTER-OK',
          text: 'Daha önce iyi olduğu bildirildi, şimdi acil yardım gerekiyor.',
        });
      });

      it('değerlendirme girilmediyse ya da yakını uzaktan "iyidir" dediyse olay türünün satırı', async () => {
        const id = await claimed(PERSON, 'FALL');
        await step(id, 1, { result: 'REACHED' });
        await step(id, 2, { result: 'NO_ANSWER' });
        await step(id, 3, { result: 'NO_ANSWER' });
        await step(id, 4, { result: 'REACHED', assessment: 'OK' });
        await chain.escalate112(id, 'op-1', { reason: 'UNREACHABLE' });
        expect(await what(id)).toEqual(['O-112-WHAT-FALL']);
      });

      it('yakını acil dedi: yakınıyla görüşüldü', async () => {
        const id = await claimed(PERSON);
        await toContact(id);
        await step(id, 4, { result: 'REACHED', assessment: 'EMERGENCY' });
        expect(await what(id)).toEqual(['O-112-WHAT-CONTACT']);
      });
    });

    it('saf: resmi ad, sağlık ve kapı satırları; kişi yoksa kişi ve yer satırı yok', () => {
      const person: PersonFacts = {
        displayName: 'Ayşe Teyze',
        fullName: 'Ayşe Yılmaz',
        birthYear: null,
        address: 'Çınar Sk. 4.',
        city: null,
        home: null,
        timezone: 'Europe/Istanbul',
        impaired: false,
        hold: null,
      };
      const base = {
        type: 'SOS' as const,
        confirmedBy: null,
        location: null,
        locationFirst: false,
        triage: latestTriage([]),
        year: YEAR,
      };
      const s = buildDispatchScript({
        ...base,
        person,
        medical: { conditions: ['KOAH'], medications: [], allergies: ['penisilin'] } as never,
        doorNote: 'Anahtar kapıcıda.',
      });
      expect(s.text).toBe(
        `${OPEN} Olay yerinde değilim. Adres: Çınar Sk. 4. Kişi: Ayşe Yılmaz. Yardım düğmesine bastı, kendisine ` +
          'ulaşamadık. Hastalıkları: KOAH. Alerjileri: penisilin. Kapı notu: Anahtar kapıcıda.',
      );
      const none = buildDispatchScript({ ...base, person: null, medical: null, doorNote: null });
      expect(none.lines.map((l) => l.key)).toEqual(['O-112-OPEN-NO-CITY', 'O-112-WHAT-SOS']);
    });
  });

  it('yalnız olayı yürüten operatör (409); bilinmeyen şablon 400; okundu zaman damgası adıma', async () => {
    const id = await claimed();
    expect(await status(chain.dispatchScript(id, 'op-2', 'dispatch112'))).toBe(409);
    expect(await status(chain.dispatchScript(id, 'op-1', 'baska'))).toBe(400);
    const at = new Date();
    const r = await chain.scriptRead(id, 7, 'op-1', at);
    expect(r.chain!.steps[6]).toMatchObject({ kind: 'CALL_112', scriptReadAt: at.toISOString() });
  });
});
