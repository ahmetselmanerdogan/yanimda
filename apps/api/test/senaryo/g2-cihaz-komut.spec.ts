import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { ChainService } from '../../src/modules/chain/chain.service';
import { loadProcedures } from '../../src/modules/chain/procedures';
import { CompanionService } from '../../src/modules/device/companion.service';
import { CoverageAccess, DeviceManageController } from '../../src/modules/device/coverage.controller';
import { defaultRegistry, DeviceService } from '../../src/modules/device/device.service';
import { type DevicePrincipal, EnrollmentService } from '../../src/modules/device/enrollment.service';
import { RecordingPush } from '../../src/modules/device/push.port';
import type { EventService } from '../../src/modules/event/event.service';
import { ProtectionService } from '../../src/modules/event/protection.service';
import { loadRulePack, staticRules } from '../../src/modules/event/rules.loader';
import { SignalController } from '../../src/modules/signal/signal.controller';
import { createHarness, type Harness, sig } from '../support/harness';
import {
  acik,
  cihazEkle,
  denetim,
  dk,
  durum,
  KISI,
  kisiEkle,
  kodlar,
  olaylar,
  sayaclariKapat,
  teslim,
  yeniSayac,
} from './g2-destek';

/** g2 — operatör komutları, cihaz sınırı, telefon köprüsü (S-A-079 … 081, 087, 088, 092). */
const BASKA = '0190c000-0000-7000-8000-0000000000a2';
const SAAT_ID = '0190c000-0000-7000-8000-00000000d0a1';
const TEL_ID = '0190c000-0000-7000-8000-00000000d0f1';
const no = (n: number) => `0190c000-0000-7000-8000-00000000e${String(n).padStart(3, '0')}`;
const SIR = 'g2-senaryo-test-sirri-en-az-32-karakter';

let h: Harness;
let events: EventService;
let push: RecordingPush;
let komut: DeviceManageController;
let chain: ChainService;
let kayit: EnrollmentService;
let esli: CompanionService;
beforeAll(async () => {
  h = await createHarness();
});
beforeEach(async () => {
  await h.reset();
  await kisiEkle(h);
  await kisiEkle(h, BASKA);
  events = h.events(yeniSayac());
  const koruma = new ProtectionService(h.db, h.outbox);
  const kurallar = staticRules(loadRulePack());
  push = new RecordingPush();
  komut = new DeviceManageController(
    h.db,
    undefined as never,
    koruma,
    new CoverageAccess(h.db, koruma),
    new DeviceService(h.db, defaultRegistry(push)),
  );
  chain = new ChainService(h.db, events, loadProcedures('TR'), undefined, undefined, kurallar);
  kayit = new EnrollmentService(h.db, h.redis as never, koruma, kurallar, SIR, h.outbox);
  esli = new CompanionService(h.db, h.redis as never, h.outbox, kayit, kurallar);
});
afterAll(async () => {
  await sayaclariKapat();
  await h.close();
});

const op = { headers: {}, coverageActor: { kind: 'OPS', sub: 'op-1', supervisor: false } } as never;
const al = async (kind: string, deviceId: string, extra: Record<string, unknown> = {}) => {
  await h.signals.accept([sig(kind, { protectedPersonId: KISI, deviceId, ...extra })]);
  await h.worker().drain();
};
const sosAc = async () => {
  await al('SOS', SAAT_ID);
  return (await acik(events))[0]!.id;
};

describe('Operatör komutları', () => {
  beforeEach(async () => {
    await cihazEkle(h, SAAT_ID);
    await cihazEkle(h, TEL_ID, 'ANDROID_PHONE');
  });
  const sorular = async (id: string) => (await chain.get(id)).ladder.prompts!;

  it.each([
    { cevap: 'OK', beklenen: 'OK' },
    { cevap: 'CANCEL', beklenen: 'OK' },
    { cevap: 'SOS', beklenen: 'HELP' },
    { cevap: null, beklenen: 'NO_ANSWER' },
  ])('S-A-079: operatör sorusuna cevap $cevap → $beklenen; olay operatörde kalır', async ({ cevap, beklenen }) => {
    const id = await sosAc();
    await events.claim(id, 'op-1');
    await komut.command(SAAT_ID, { type: 'PROMPT' }, op);
    if (cevap) await al(cevap, SAAT_ID, { payload: { eventId: id } });
    else await h.pg.exec("UPDATE event.device_prompt SET until = now() - interval '1 second'");
    const [s] = await sorular(id);
    expect(s).toMatchObject({ deviceId: SAAT_ID, answer: beklenen, delivered: true });
    const e = await events.get(id);
    expect(e).toMatchObject({ type: 'SOS', priority: 1, state: 'OPERATOR_ASSIGNED', operatorId: 'op-1' });
    expect(await acik(events)).toHaveLength(1);
    expect(await denetim(h, id, 'device.prompt_answered')).toHaveLength(cevap ? 1 : 0);
  });

  it.each(
    ['RING', 'PROMPT', 'LOCATE', 'TEST'].flatMap((type) => [
      { type, olay: false, kimlik: 'yok', sonuc: type === 'TEST' ? 'ok' : 409 },
      { type, olay: false, kimlik: 'yanlış', sonuc: 409 },
      { type, olay: true, kimlik: 'yok', sonuc: 'ok' },
      { type, olay: true, kimlik: 'yanlış', sonuc: 409 },
      { type, olay: true, kimlik: 'doğru', sonuc: 'ok' },
    ]),
  )('S-A-080: $type, açık olay $olay, eventId $kimlik → $sonuc', async ({ type, olay, kimlik, sonuc }) => {
    const id = olay ? await sosAc() : undefined;
    const eventId = kimlik === 'doğru' ? id : kimlik === 'yanlış' ? no(999) : undefined;
    const once = push.sent.length;
    expect(await durum(komut.command(SAAT_ID, { type, ...(eventId ? { eventId } : {}) }, op))).toBe(sonuc);
    expect(push.sent.slice(once).map((m) => m.data.type)).toEqual(sonuc === 'ok' ? [type] : []);
    if (!olay) expect(await olaylar(events)).toEqual([]);
  });

  it.each([
    { sn: 59, cevap: 'OK', beklenen: 'OK' },
    { sn: 60, cevap: 'OK', beklenen: 'OK' },
    { sn: 61, cevap: 'OK', beklenen: null },
    { sn: 61, cevap: 'SOS', beklenen: null },
  ])('S-A-081: operatör sorusuna $sn sn sonra $cevap → kayıt $beklenen', async ({ sn, cevap, beklenen }) => {
    const id = await sosAc();
    await komut.command(SAAT_ID, { type: 'PROMPT' }, op);
    const [soru] = await h.rows<{ sent_at: Date; until: Date }>('SELECT sent_at, until FROM event.device_prompt');
    expect(new Date(soru!.until).getTime() - new Date(soru!.sent_at).getTime()).toBe(60_000);
    const an = new Date(new Date(soru!.sent_at).getTime() + sn * 1000).toISOString();
    await teslim(cevap, { protectedPersonId: KISI, deviceId: SAAT_ID, occurredAt: an, receivedAt: an });
    const [r] = await h.rows<{ answer: string | null }>('SELECT answer FROM event.device_prompt');
    expect(r!.answer).toBe(beklenen);
    expect((await events.get(id)).state).toBe('OPERATOR_QUEUE');
    if (!beklenen) {
      await h.pg.exec("UPDATE event.device_prompt SET until = now() - interval '1 second'");
      expect((await sorular(id))[0]!.answer).toBe('NO_ANSWER');
    }
  });
});

describe('Cihaz sınırı (kurul kararı cihaz-13: aile koduyla gelen cihaz aynı türün en eskisinin yerine geçer)', () => {
  const T0 = new Date('2026-11-10T09:00:00Z');
  const ekle = async (n: number, kind: string, at = T0) => {
    const { code } = await kayit.createInvite(KISI, at);
    return durum(kayit.enroll({ inviteCode: code, deviceId: no(n), kind }, '127.0.0.1', at));
  };
  const etkin = async () =>
    (
      await h.rows<{ id: string }>(
        `SELECT id::text AS id FROM device.device WHERE protected_person_id = $1 AND revoked_at IS NULL AND retired_at IS NULL ORDER BY id`,
        [KISI],
      )
    ).map((r) => r.id);
  const gorulme = (n: number, at: Date) =>
    h.pg.query('UPDATE device.device SET last_seen_at = $2 WHERE id = $1', [no(n), at]);

  it.each([
    { ad: '3. saat', kind: 'WEAROS_WATCH', var_: 2, kalan: [1, 2, 9] },
    { ad: '4. saat → en eski görülen saat gider', kind: 'WEAROS_WATCH', var_: 3, kalan: [2, 3, 9] },
    { ad: '1. telefon', kind: 'ANDROID_PHONE', var_: 0, kalan: [9] },
    { ad: '2. telefon → eskisi gider', kind: 'ANDROID_PHONE', var_: 1, kalan: [9] },
    { ad: '2. telefon iPhone → Android gider', kind: 'IOS_PHONE', once: 'ANDROID_PHONE', var_: 1, kalan: [9] },
  ])('S-A-087: $ad', async ({ kind, once, var_, kalan }) => {
    for (let i = 1; i <= var_; i++) {
      await cihazEkle(h, no(i), once ?? kind);
      await gorulme(i, dk(T0, -100 + i)); // 1 en eski
    }
    expect(await ekle(9, kind)).toBe('ok');
    expect(await etkin()).toEqual(kalan.map(no));
  });

  it.each([
    { ad: '6. cihaz', var_: 5, sonuc: 'ok', bildirim: 0 },
    { ad: '7. cihaz, türünden yer açılamaz', var_: 6, sonuc: 409, bildirim: 1 },
  ])('S-A-087: $ad → $sonuc; kod tüketilmez, aile bildirimi $bildirim', async ({ var_, sonuc, bildirim }) => {
    // 6 etkin cihaz: giyilebilir alarm ve telefon sınırına takılmayan türler (kulaklık, yüzük).
    for (let i = 1; i <= var_; i++)
      await h.pg.query(
        `INSERT INTO device.device (id, protected_person_id, kind, category, tier, enrolled_at)
         VALUES ($1, $2, 'SIMULATOR', $3, $4, now())`,
        [no(i), KISI, i % 2 ? 'EARBUD' : 'RING', i % 2 ? 'B' : 'C'],
      );
    const { code } = await kayit.createInvite(KISI, T0);
    const dene = () => durum(kayit.enroll({ inviteCode: code, deviceId: no(9), kind: 'WEAROS_WATCH' }, 'ip', T0));
    expect(await dene()).toBe(sonuc);
    expect((await kodlar(h)).filter((k) => k === 'F-DEVICE-LIMIT')).toHaveLength(bildirim);
    if (sonuc === 409) {
      expect(await etkin()).toHaveLength(6);
      await h.pg.query('UPDATE device.device SET retired_at = now() WHERE id = $1', [no(1)]);
      expect(await dene()).toBe('ok'); // aynı kod hâlâ geçerli
    }
    expect(await etkin()).toHaveLength(6);
  });
});

describe('Telefon köprüsü', () => {
  const tel: DevicePrincipal = { deviceId: TEL_ID, protectedPersonId: KISI, kind: 'ANDROID_PHONE' };
  const post = (batch: unknown[]) => new SignalController(h.signals, esli).post(batch, { device: tel } as never);
  const s = (deviceId: string, kind: string, kisi = KISI) => sig(kind, { deviceId, protectedPersonId: kisi });
  beforeEach(async () => {
    await cihazEkle(h, TEL_ID, 'ANDROID_PHONE');
  });

  it.each(
    ['HEARTBEAT', 'FALL'].flatMap((saatSinyali) =>
      [
        { ad: 'kaldırılmış', kur: async () => (await cihazEkle(h, SAAT_ID), await kayit.revoke(SAAT_ID)) },
        { ad: 'kayıtsız', kur: async () => undefined },
        { ad: 'başka kişinin', kur: async () => await cihazEkle(h, SAAT_ID, 'WEAROS_WATCH', BASKA) },
      ].map((x) => ({ saatSinyali, ...x })),
    ),
  )('S-A-088: $ad saatin $saatSinyali sinyali reddedilir, telefonun SOS’u olay açar', async ({ saatSinyali, kur }) => {
    await kur();
    const parti = [s(SAAT_ID, saatSinyali), s(TEL_ID, 'SOS')];
    expect(await post(parti)).toEqual({
      accepted: 1,
      duplicates: 0,
      rejected: [{ index: 0, idempotencyKey: parti[0]!.idempotencyKey, reason: 'DEVICE_NOT_BRIDGED' }],
    });
    await h.worker().drain();
    expect(await h.rows('SELECT kind, device_id FROM signal.signal')).toEqual([{ kind: 'SOS', device_id: TEL_ID }]);
    expect((await olaylar(events)).map((e) => [e.type, e.priority, e.state])).toEqual([['SOS', 1, 'OPERATOR_QUEUE']]);
  });

  it.each([
    { ad: 'başka kişi adına SOS', kotu: () => s(TEL_ID, 'SOS', BASKA), neden: 'PERSON_MISMATCH' },
    { ad: 'başka kişi adına HEARTBEAT', kotu: () => s(TEL_ID, 'HEARTBEAT', BASKA), neden: 'PERSON_MISMATCH' },
    { ad: 'büyük harfli deviceId', kotu: () => s(TEL_ID.toUpperCase(), 'SOS'), neden: 'DEVICE_MISMATCH' },
  ])('S-A-092: $ad → tek başına 403 $neden; yanında kendi SOS’u yazılır', async ({ kotu, neden }) => {
    await expect(post([kotu()])).rejects.toMatchObject({
      status: 403,
      response: { rejected: [{ index: 0, reason: neden }] },
    });
    expect(await h.rows('SELECT 1 FROM signal.signal')).toEqual([]);
    expect(await post([kotu(), s(TEL_ID, 'SOS')])).toMatchObject({
      accepted: 1,
      rejected: [{ index: 0, reason: neden }],
    });
    await h.worker().drain();
    expect((await olaylar(events)).map((e) => [e.type, e.protectedPersonId])).toEqual([['SOS', KISI]]);
  });
});
