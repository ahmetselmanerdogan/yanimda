import type { KafkaEnvelope, Signal } from '@yanimda/contracts';
import { describe, expect, it } from 'vitest';

import { OpenApiBody } from '../../src/common/openapi-body';
import {
  CoverageAccess,
  type CoverageActor,
  DeviceManageController,
} from '../../src/modules/device/coverage.controller';
import { RecordingPush } from '../../src/modules/device/push.port';
import { NotifyService } from '../../src/modules/notify/notify.service';
import { FakeProvider } from '../../src/modules/telephony/fake-cpaas';
import { CIHAZ, DK, dunya, KISI, kod, SN } from './g1-destek';

/** G1 pil ve şarj akışı (S-A-046 … S-A-049, S-A-051, S-A-052). */
const d = dunya();
const YOK: string[] = [];
const UYARI = ['W-BAT-20/ELDER'];
const KRITIK = ['F-BAT-10/FAMILY', 'W-BAT-10/ELDER'];
const pilBildirimleri = async () => (await d.bildirimler()).filter((b) => b.includes('-BAT-')).sort();
const ozet = async () => (await d.protection.coverage.devices(KISI)).find((x) => x.id === CIHAZ.saat)!;

describe('pil', () => {
  it.each([
    [21, YOK],
    [20, UYARI],
    [11, UYARI],
    [10, KRITIK],
    [5, KRITIK],
    [0, KRITIK],
  ])('S-A-046: %i → %j, olay açılmaz', async (value, beklenen) => {
    await d.gonder('saat', 'BATTERY', { value });
    expect(await pilBildirimleri()).toEqual(beklenen);
    expect(await d.olaylar()).toEqual([]);
  });

  it.each([
    [20.4, YOK],
    [10.5, UYARI],
    [10.4, UYARI],
    [101, YOK],
    // Karar H39: aralık dışı değer bildirim üretmez (eskiden -1 "pil bitti" sayılıp aileye F-BAT-10 giderdi).
    [-1, YOK],
    [-5, YOK],
    [null, YOK],
    [undefined, YOK],
  ])('S-A-047: value=%s → kabul, %j', async (value, beklenen) => {
    const r = await d.parti(d.govde('saat', 'BATTERY', value === undefined ? {} : { value }));
    expect(r).toMatchObject({ accepted: 1, rejected: [] });
    expect(await pilBildirimleri()).toEqual(beklenen);
  });

  // Karar H39: aralık dışı pil değeri alımda düşer; device.battery_pct'e ve kapsama olgusuna yazılmaz.
  it.each([-1, 101, 250])('S-A-047: value=%s → cihazın bilinen pili 0–100 dışına çıkmaz', async (value) => {
    await d.gonder('saat', 'BATTERY', { value: 80 });
    await d.gonder('saat', 'BATTERY', { value });
    const pil = (await ozet()).batteryPct;
    expect(pil).toBeGreaterThanOrEqual(0);
    expect(pil).toBeLessThanOrEqual(100);
  });

  // Karar H10: tek bozuk sinyal partinin kalanını durdurmaz (eskiden 503; arkadaki SOS hiç kabul edilmiyordu).
  it('S-A-047: bozuk pil değeri (1e12) aynı partideki SOS’u engellemez', async () => {
    await d.parti(d.govde('saat', 'BATTERY', { value: 1e12 }), d.govde('saat', 'SOS')).catch(() => undefined);
    expect((await d.olay()).type).toBe('SOS');
  });

  it.each([
    ['önceki CHARGE_START', true, {}, YOK],
    ['sinyalde charging', false, { device: { charging: true } }, YOK],
    ['ikisi de', true, { device: { charging: true } }, YOK],
    ['şarj bilgisi yok', false, {}, KRITIK],
    ['sinyalde charging=false', false, { device: { charging: false } }, KRITIK],
  ] as [string, boolean, object, string[]][])('S-A-048: %s → %j', async (_ad, sarjda, ek, beklenen) => {
    await d.gonder('saat', 'HEARTBEAT', { device: { batteryPct: 50 } });
    if (sarjda) await d.gonder('saat', 'CHARGE_START');
    await d.gonder('saat', 'BATTERY', { value: 8, ...ek });
    // CHARGE_START 'pil' dışı bildirim üretebilir; yalnız pil uyarıları sayılır.
    expect(await pilBildirimleri()).toEqual(beklenen);
  });

  it('S-A-048: şarjdan çıkınca pil uyarısı geri gelir', async () => {
    await d.gonder('saat', 'CHARGE_START');
    await d.gonder('saat', 'BATTERY', { value: 8 });
    await d.gonder('saat', 'CHARGE_END');
    await d.gonder('saat', 'BATTERY', { value: 8 });
    expect(await pilBildirimleri()).toEqual(KRITIK);
  });

  it.each([2, 5])('S-A-049: aynı pil sinyali %i kez teslim → her alıcıya tek bildirim satırı', async (kez) => {
    const cpaas = new FakeProvider({ stepMs: 1, talkMs: 1, transport: async () => undefined });
    const fcm = { send: async () => ({ status: 'ok' as const, id: 'm-1' }) };
    const notify = new NotifyService(d.h.db, new RecordingPush(), fcm, cpaas, { NOTIFY_SWEEP_MS: '0' });
    notify.subscribe();
    await d.h.pg.exec(`
      INSERT INTO profile.family_member (id, protected_person_id, subject, role)
        VALUES ('0190a0b0-0000-7000-8000-00000000f001', '${KISI}', 'fam-1', 'OWNER');
      INSERT INTO notify.push_target (id, subject, platform, token)
        VALUES ('0190a0b0-0000-7000-8000-00000000f002', 'fam-1', 'FCM', '${'x'.repeat(40)}');`);
    const s = await d.gonder('saat', 'BATTERY', { value: 9 });
    for (let i = 1; i < kez; i++) {
      await d.h.bus.deliver<Signal>('signal.received', {
        payload: { ...s, receivedAt: new Date().toISOString() },
      } as unknown as KafkaEnvelope<Signal>);
      await d.worker.drain();
    }
    await notify.settled();
    const anahtarlar = (
      await d.h.rows<{ k: string }>(
        `SELECT envelope->'payload'->>'dedupeKey' AS k FROM event.outbox WHERE topic = 'notify.requested'`,
      )
    ).map((r) => r.k);
    expect(anahtarlar.length).toBeGreaterThanOrEqual(2);
    expect(new Set(anahtarlar).size).toBe(2);
    // Yaşlı bildirimi kişinin her cihazına bir satırdır: alıcı ve kanal başına tekrar sayılır.
    const satirlar = await d.h.rows<{ code: string; n: number }>(
      `SELECT code, count(*)::int AS n FROM notify.notification WHERE code LIKE '%-BAT-10'
       GROUP BY code, channel, recipient_id`,
    );
    expect(satirlar.filter((x) => x.code === 'F-BAT-10')).toEqual([{ code: 'F-BAT-10', n: 1 }]);
    expect(satirlar.some((x) => x.code === 'W-BAT-10')).toBe(true);
    expect(satirlar.every((x) => x.n === 1)).toBe(true);
    notify.onModuleDestroy();
  });
});

describe('"şarj ediyorum"', () => {
  const AILE: CoverageActor = { kind: 'FAMILY', sub: 'fam-1' };
  const kur = async () => {
    await d.h.pg.exec(`
      INSERT INTO profile.family_member (id, protected_person_id, subject, role)
        VALUES ('0190a0b0-0000-7000-8000-00000000f001', '${KISI}', 'fam-1', 'OWNER');`);
    const access = new CoverageAccess(d.h.db, d.protection);
    const c = new DeviceManageController(d.h.db, null as never, d.protection, access);
    const govde = new OpenApiBody('chargingIntent');
    return async (body: unknown, actor: CoverageActor = AILE) =>
      c.chargingIntent(CIHAZ.saat, govde.transform(body), { headers: {}, coverageActor: actor } as never);
  };

  it.each([
    [0, 400],
    [1, 1],
    [90, 90],
    [240, 240],
    [241, 400],
    [1.5, 400],
    ['90', 400],
    [undefined, 90],
  ])('S-A-051: minutes=%j → %s', async (minutes, beklenen) => {
    const cagir = await kur();
    await d.gonder('saat', 'HEARTBEAT');
    const body = minutes === undefined ? {} : { minutes };
    if (beklenen === 400) return expect(await kod(cagir(body))).toBe(400);
    const r = await cagir(body);
    expect(Date.parse(String(r.until)) - Date.now()).toBe((beklenen as number) * DK);
  });

  it.each([
    ['operatör', { kind: 'OPS', sub: 'op-1', supervisor: false }, 403],
    ['başka aile', { kind: 'FAMILY', sub: 'fam-2' }, 404],
  ] as [string, CoverageActor, number][])('S-A-051: %s → %i', async (_ad, actor, beklenen) => {
    const cagir = await kur();
    expect(await kod(cagir({ minutes: 30 }, actor))).toBe(beklenen);
  });

  it('S-A-051: hatırlatma ve aile bildirimi susar, 120 dk operatör olayı susmaz', async () => {
    await d.gecePencerisiz();
    const cagir = await kur();
    await d.gonder('telefon', 'HEARTBEAT');
    await d.gonder('saat', 'CHARGE_START');
    await cagir({ minutes: 240 });
    const ilerle = async (dk: number) => {
      for (let i = 0; i < dk; i += 5) {
        await d.gec(5 * DK);
        await d.gonder('telefon', 'HEARTBEAT');
        await d.gonder('saat', 'HEARTBEAT', { device: { charging: true, batteryPct: 40 } });
        await d.events.sweepProtection(new Date());
      }
    };
    await ilerle(115);
    expect(await d.olaylar()).toEqual([]);
    expect((await d.bildirimler()).filter((b) => b.endsWith('/FAMILY'))).toEqual([]);
    await ilerle(10);
    expect(await d.olay()).toMatchObject({ type: 'COVERAGE_GAP', priority: 3 });
  });
});

describe('CHARGE_END kaybolur', () => {
  it('S-A-052: CHARGE_START → ON_BODY: şarj kapanır, saat takılı', async () => {
    await d.gonder('saat', 'CHARGE_START');
    expect(await ozet()).toMatchObject({ charging: true });
    await d.gec(30 * DK);
    await d.gonder('saat', 'ON_BODY');
    expect(await ozet()).toMatchObject({ charging: false, onBody: true, chargingSince: null });
    expect((await d.protection.status(KISI)).watch.onWrist).toBe(true);
    expect(await d.olaylar()).toEqual([]);
  });

  it.each([5 * SN, 20 * DK])(
    'S-A-052: ON_BODY sonrası %i ms eski CHARGE_START geç gelir → saat takılı kalır',
    async (yas) => {
      await d.gonder('saat', 'ON_BODY');
      await d.gonder('saat', 'CHARGE_START', { gecikme: yas });
      expect(await ozet()).toMatchObject({ charging: false, onBody: true });
      expect((await d.protection.status(KISI)).watch.onWrist).toBe(true);
      // Kaybolan şarj bilgisi sonraki düşmeyi susturmaz.
      await d.gonder('saat', 'FALL');
      expect((await d.olay()).type).toBe('FALL');
    },
  );
});
