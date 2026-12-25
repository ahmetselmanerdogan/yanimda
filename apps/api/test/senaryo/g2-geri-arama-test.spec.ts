import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { FieldCipher } from '../../src/common/field-cipher';
import type { InMemoryTimers } from '../../src/common/timers/memory-timers';
import { ChainService } from '../../src/modules/chain/chain.service';
import { loadProcedures } from '../../src/modules/chain/procedures';
import type { EventService } from '../../src/modules/event/event.service';
import { loadRulePack, staticRules } from '../../src/modules/event/rules.loader';
import type { Actor } from '../../src/modules/profile/contacts';
import { ProfileService } from '../../src/modules/profile/profile.service';
import { createHarness, type Harness, sig } from '../support/harness';
import {
  acik,
  denetim,
  durum,
  KISI,
  kisiEkle,
  kodlar,
  olaylar,
  SAAT,
  sayaclariKapat,
  TELEFON,
  teslim,
  yeniSayac,
} from './g2-destek';

/** g2 — geri arama, test çağrısı ve şarjdaki saatten alarm (S-A-055, 071 … 074, 077, 102 … 105). */
const AILE: Actor = { kind: 'FAMILY', id: 'fam-1' };
let h: Harness;
let timers: InMemoryTimers;
let events: EventService;
let chain: ChainService;
let profil: ProfileService;
beforeAll(async () => {
  h = await createHarness();
});
beforeEach(async () => {
  await h.reset();
  await kisiEkle(h);
  await h.pg.query(
    `INSERT INTO profile.family_member (id, protected_person_id, subject, role)
     VALUES ('0190c000-0000-7000-8000-0000000000f1', $1, 'fam-1', 'OWNER')`,
    [KISI],
  );
  timers = yeniSayac();
  events = h.events(timers);
  chain = new ChainService(h.db, events, loadProcedures('TR'), undefined, undefined, staticRules(loadRulePack()));
  profil = new ProfileService(
    h.db,
    new FieldCipher(`k:${Buffer.alloc(32, 1).toString('base64')}`),
    undefined,
    undefined,
    events,
  );
});
afterAll(async () => {
  await sayaclariKapat();
  await h.close();
});

const gonder = (kind: string, extra: Record<string, unknown> = {}) =>
  teslim(kind, { protectedPersonId: KISI, deviceId: 'saat', source: SAAT, ...extra });
const tek = async () => {
  const o = await olaylar(events);
  expect(o).toHaveLength(1);
  return o[0]!;
};

describe('Şarjdaki saat', () => {
  it.each([
    { tur: 'SOS', olay: 'SOS', oncelik: 1, durumu: 'OPERATOR_QUEUE' },
    { tur: 'INACTIVITY', olay: 'INACTIVITY', oncelik: 2, durumu: 'DEVICE_PROMPT' },
    { tur: 'CALLBACK_REQUEST', olay: 'CALLBACK', oncelik: 4, durumu: 'OPERATOR_QUEUE' },
  ])('S-A-055: şarjdaki saatten $tur → $olay P$oncelik $durumu', async ({ tur, olay, oncelik, durumu }) => {
    await gonder('CHARGE_START');
    await gonder(tur, { device: { charging: true } });
    expect(await tek()).toMatchObject({ type: olay, priority: oncelik, state: durumu });
  });
  it('S-A-055: karşılaştırma — şarjdaki saatten düşme yok sayılır (denetimde)', async () => {
    const anahtar = `g2-055:${Math.random()}`;
    await gonder('FALL', { device: { charging: true }, idempotencyKey: anahtar });
    expect(await olaylar(events)).toEqual([]);
    const d = await h.rows<{ data: { reason: string } }>(
      `SELECT data FROM audit.log WHERE action = 'signal.ignored' AND (entity_id = $1 OR data->>'idempotencyKey' = $1)`,
      [anahtar],
    );
    expect(d.map((x) => x.data.reason)).toEqual(['CHARGING_FALL']);
  });
});

describe('Geri arama isteği', () => {
  it.each([
    { ad: 'saat', src: SAAT },
    { ad: 'telefon', src: TELEFON },
  ])('S-A-071: $ad geri arama ister → P4, doğrudan kuyruk, 112 adımı yok', async ({ src }) => {
    await gonder('CALLBACK_REQUEST', { source: src });
    const e = await tek();
    expect(e).toMatchObject({ type: 'CALLBACK', priority: 4, state: 'OPERATOR_QUEUE', isTest: false });
    expect(e.transitions.map((x) => x.to)).not.toContain('DEVICE_PROMPT');
    const v = await chain.claim(e.id, 'op-1');
    expect(v.chain!.steps.length).toBeGreaterThan(0);
    expect(v.chain!.steps.map((s) => s.kind)).not.toContain('CALL_112');
  });

  it.each([
    { tur: 'FALL', oncelik: 1 },
    { tur: 'SOS', oncelik: 1 },
    { tur: 'INACTIVITY', oncelik: 2 },
  ])('S-A-072: geri arama kuyruktayken $tur → P$oncelik, soru yok, SLA alarmdan başlar', async ({ tur, oncelik }) => {
    await gonder('CALLBACK_REQUEST');
    const ilk = await tek();
    const eski = new Date(Date.now() - 30 * 60_000).toISOString();
    await h.pg.query('UPDATE event.event SET escalated_at = $2 WHERE id = $1', [ilk.id, eski]);
    const once = Date.now();
    await gonder(tur);
    const e = await tek();
    expect(e).toMatchObject({ id: ilk.id, type: tur, priority: oncelik, state: 'OPERATOR_QUEUE' });
    expect(Date.parse(e.escalatedAt!)).toBeGreaterThanOrEqual(once);
    expect(e.transitions.map((x) => x.to)).not.toContain('DEVICE_PROMPT');
    expect((await denetim(h, e.id, 'event.type_upgraded'))[0]).toMatchObject({ from: 'CALLBACK', to: tur });
  });

  it('S-A-073: düşme sorusu sürerken geri arama → eklenir, soru ve süresi değişmez; cevap yoksa kuyruk', async () => {
    await gonder('FALL');
    const ilk = await tek();
    await gonder('CALLBACK_REQUEST');
    const e = await tek();
    expect(e).toMatchObject({ type: 'FALL', priority: 1, state: 'DEVICE_PROMPT' });
    expect(e.sourceSignalIds).toHaveLength(2);
    expect(e.devicePromptUntil).toBe(ilk.devicePromptUntil);
    await timers.fire(e.id, 'prompt-expire');
    expect(await tek()).toMatchObject({ type: 'FALL', priority: 1, state: 'OPERATOR_QUEUE' });
  });
  it('S-A-073: ters sıra — önce geri arama, sonra düşme → hemen P1 kuyruk, 2 kaynak', async () => {
    await gonder('CALLBACK_REQUEST');
    await gonder('FALL');
    const e = await tek();
    expect(e).toMatchObject({ type: 'FALL', priority: 1, state: 'OPERATOR_QUEUE' });
    expect(e.sourceSignalIds).toHaveLength(2);
  });

  it.each([
    { sayi: 5, es: false },
    { sayi: 5, es: true },
    { sayi: 100, es: false },
    { sayi: 100, es: true },
  ])('S-A-074: $sayi geri arama isteği (eşzamanlı: $es) → tek P4 olay', async ({ sayi, es }) => {
    if (es) await Promise.all(Array.from({ length: sayi }, () => gonder('CALLBACK_REQUEST')));
    else for (let i = 0; i < sayi; i++) await gonder('CALLBACK_REQUEST');
    const e = await tek();
    expect(e).toMatchObject({ type: 'CALLBACK', priority: 4, state: 'OPERATOR_QUEUE' });
    expect(new Set(e.sourceSignalIds).size).toBe(sayi);
  });

  it.each([
    { tur: 'OK', onceKapali: false },
    { tur: 'CANCEL', onceKapali: false },
    { tur: 'OK', onceKapali: true },
    { tur: 'CANCEL', onceKapali: true },
  ])('S-A-077: açık olay yokken $tur (kapalı olay var: $onceKapali) → etkisiz', async ({ tur, onceKapali }) => {
    if (onceKapali) {
      await gonder('FALL');
      await gonder('CANCEL');
      expect((await tek()).state).toBe('CLOSED');
    }
    const once = await olaylar(events);
    const s = { protectedPersonId: KISI, deviceId: 'saat' };
    expect(await h.signals.accept([sig(tur, s)])).toEqual({ accepted: 1, duplicates: 0, rejected: [] });
    await h.worker().drain();
    expect(await olaylar(events)).toEqual(once);
    expect(await h.rows('SELECT 1 FROM event.outbox_dlq')).toEqual([]);
  });
});

describe('Test çağrısı', () => {
  it.each([
    { ad: 'yok', anahtar: undefined, ayni: false },
    { ad: '7 karakter', anahtar: 'k123456', ayni: false },
    { ad: '8 karakter', anahtar: 'k1abcdef', ayni: true },
    { ad: '100 karakter', anahtar: 'k'.repeat(100), ayni: true },
    { ad: '101 karakter', anahtar: 'k'.repeat(101), ayni: false },
  ])('S-A-102: Idempotency-Key $ad → aynı istek aynı olayı döner mi: $ayni', async ({ anahtar, ayni }) => {
    const r = await profil.testSos(AILE, KISI, anahtar);
    expect(await tek()).toMatchObject({ id: r.eventId, type: 'TEST', priority: 4, isTest: true });
    if (ayni) expect((await profil.testSos(AILE, KISI, anahtar)).eventId).toBe(r.eventId);
    else expect(await durum(profil.testSos(AILE, KISI, anahtar))).toBe(409); // geçersiz anahtar: açık olay kuralı
    await events.claim(r.eventId, 'op-1');
    await events.closeByOperator(r.eventId, 'op-1', 'TEST');
    // Farklı anahtarla 10 dk içinde ikinci test: 429; ikinci olay yok.
    expect(await durum(profil.testSos(AILE, KISI, 'baska-anahtar-1'))).toBe(429);
    await tek();
  });
  it('S-A-102: aynı anahtarlı istek olay kapandıktan sonra yinelenirse yeni olay açmaz', async () => {
    const r = await profil.testSos(AILE, KISI, 'k1abcdef');
    await events.claim(r.eventId, 'op-1');
    await events.closeByOperator(r.eventId, 'op-1', 'TEST');
    expect((await profil.testSos(AILE, KISI, 'k1abcdef')).eventId).toBe(r.eventId);
    expect((await tek()).state).toBe('CLOSED');
  });

  const ac: Record<string, () => Promise<unknown>> = {
    CALLBACK: () => gonder('CALLBACK_REQUEST'),
    SOS: () => gonder('SOS'),
    WATCH_OFF: () => gonder('OFF_BODY', { occurredAt: '2026-11-08T11:00:00Z' }), // 14:00, bekleme
    FOLLOW_UP: async () => {
      await gonder('FALL');
      await gonder('FALL', { deviceId: 'saat-2' });
      await gonder('CANCEL');
      const [e] = await olaylar(events);
      await timers.fire(e!.id, 'follow-up');
      await timers.idle();
    },
  };
  it.each([
    { tur: 'CALLBACK', durumu: 'OPERATOR_QUEUE' },
    { tur: 'SOS', durumu: 'OPERATOR_QUEUE' },
    { tur: 'WATCH_OFF', durumu: 'DEVICE_PROMPT' },
    { tur: 'FOLLOW_UP', durumu: 'OPERATOR_QUEUE' },
  ])('S-A-103: açık $tur varken test çağrısı → 409, olay değişmez', async ({ tur, durumu }) => {
    await ac[tur]!();
    const once = await acik(events);
    expect(once.map((e) => [e.type, e.state])).toEqual([[tur, durumu]]);
    const hata = (await profil.testSos(AILE, KISI, 'k1abcdef').catch((e: unknown) => e)) as {
      status: number;
      getResponse(): { code: string };
    };
    expect([hata.status, hata.getResponse().code]).toEqual([409, 'F-ERR-TEST-OPEN-EVENT']);
    expect(await acik(events)).toEqual(once);
  });

  it.each([{ durumu: 'OPERATOR_QUEUE' }, { durumu: 'OPERATOR_ASSIGNED' }, { durumu: 'CONTACT_CHAIN' }])(
    'S-A-104: test olayı $durumu iken gerçek SOS → SOS P1, test değil, aile bildirimi, 112 adımı',
    async ({ durumu }) => {
      await gonder('TEST');
      const e = await tek();
      expect(e.isTest).toBe(true);
      if (durumu !== 'OPERATOR_QUEUE') {
        const v = await chain.claim(e.id, 'op-1');
        if (durumu === 'CONTACT_CHAIN')
          await chain.stepResult(e.id, v.chain!.current!, 'op-1', { result: 'NO_ANSWER' });
      }
      expect((await tek()).state).toBe(durumu);
      await gonder('SOS');
      expect(await tek()).toMatchObject({ id: e.id, type: 'SOS', priority: 1, isTest: false, state: durumu });
      expect(await kodlar(h)).toContain('F-EVT-SOS');
      const v = await chain.claim(e.id, 'op-1');
      const bekleyen = v.chain!.steps.filter((s) => !s.result);
      expect(bekleyen.map((s) => s.kind)).toContain('CALL_112');
    },
  );

  it.each([{ tetik: undefined }, { tetik: 'MONTHLY' }, { tetik: 'OPERATOR' }])(
    'S-A-105: açık gerçek SOS varken TEST sinyali (tetik $tetik) → olay SOS P1 kalır',
    async ({ tetik }) => {
      await gonder('SOS');
      const once = await tek();
      await gonder('TEST', tetik ? { payload: { trigger: tetik } } : {});
      const e = await tek();
      expect(e).toMatchObject({ id: once.id, type: 'SOS', priority: 1, isTest: false, state: 'OPERATOR_QUEUE' });
      expect(e.escalatedAt).toBe(once.escalatedAt);
      expect(await kodlar(h)).not.toContain('F-TEST-QUEUED');
      const v = await chain.claim(e.id, 'op-1');
      expect(v.chain!.steps.map((s) => s.kind)).toContain('CALL_112');
    },
  );
});
