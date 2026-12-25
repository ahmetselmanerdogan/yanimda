import type { Signal } from '@yanimda/contracts';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Tx } from '../src/db/client';
import { ChainService } from '../src/modules/chain/chain.service';
import { measuredAt } from '../src/modules/chain/person';
import { loadProcedures } from '../src/modules/chain/procedures';
import { RecordingPush } from '../src/modules/device/push.port';
import { ProtectionService } from '../src/modules/event/protection.service';
import { MetricsService } from '../src/modules/metrics/metrics.service';
import { NotifyService } from '../src/modules/notify/notify.service';
import { createHarness, type Harness, sig } from './support/harness';

/**
 * H10: partide tek bozuk sinyal kalanını (özellikle SOS'u) durdurmaz. Veri hatası yalnız o sinyali kalıcı reddeder;
 * alarm sinyali hiç kalıcı reddedilmez, bozuk ekleri atılarak yazılır. H13: tekillik cihaza göre.
 */
let h: Harness;
beforeAll(async () => {
  h = await createHarness();
});
beforeEach(() => h.reset());
afterAll(() => h.close());

const KISI = '0190c000-0000-7000-8000-0000000000e1';
const SAAT = '0190c000-0000-7000-8000-0000000000e2';
const NUL = String.fromCharCode(0);
const saat = () =>
  h.pg.exec(`INSERT INTO profile.protected_person (id, display_name) VALUES ('${KISI}', 'Deneme');
    INSERT INTO device.device (id, protected_person_id, kind) VALUES ('${SAAT}', '${KISI}', 'WEAROS_WATCH');`);
const s = (kind: string, extra: Record<string, unknown> = {}) =>
  sig(kind, { deviceId: SAAT, protectedPersonId: KISI, ...extra });
const kinds = async () =>
  (await h.rows<{ kind: string }>('SELECT kind FROM signal.signal ORDER BY time, kind')).map((r) => r.kind);
const outbox = async () =>
  (
    await h.rows<{ kind: string }>(
      "SELECT envelope #>> '{payload,kind}' AS kind FROM event.outbox WHERE topic = 'signal.received' ORDER BY id",
    )
  ).map((r) => r.kind);

/** Yazım belirli türlerde verilen hatayla düşer; diğerleri gerçekten yazılır. */
type Persist = (tx: Tx, sg: Signal, byKey?: boolean) => Promise<boolean>;
function failOn(hata: (sg: Signal) => unknown) {
  const hedef = h.signals as unknown as { persist: Persist };
  const asil = hedef.persist.bind(h.signals);
  return vi.spyOn(hedef, 'persist').mockImplementation(async (tx, sg, byKey) => {
    const e = hata(sg);
    if (e) throw e;
    return asil(tx, sg, byKey);
  });
}
const pg = (code: string) => Object.assign(new Error('Failed query'), { cause: { code } });

describe('H10: bozuk sinyal partiyi durdurmaz', () => {
  beforeEach(saat);

  it.each([
    ['payload içinde NUL (jsonb kabul etmez)', { payload: { not: `a${NUL}b` } }],
    ['anahtarda NUL (metin sütunu kabul etmez)', { idempotencyKey: `cihaz${NUL}:0001` }],
    ['payload içinde yarım Unicode çifti', { payload: { not: 'a\ud800' } }],
    ['kayıtlı olmayan takvim anı (artık saniye)', { occurredAt: '2026-06-30T23:59:60Z' }],
    ['yıl 0000', { occurredAt: '0000-01-01T00:00:00Z' }],
  ])('%s: HEARTBEAT kalıcı reddedilir, öncesi ve sonrası (SOS dahil) yazılır', async (_ad, bozuk) => {
    const r = await h.signals.accept([s('BATTERY', { value: 60 }), s('HEARTBEAT', bozuk), s('SOS'), s('CANCEL')]);
    expect(r).toMatchObject({ accepted: 3, duplicates: 0 });
    expect(r.rejected.map((x) => [x.index, x.reason])).toEqual([[1, 'SCHEMA_INVALID']]);
    expect((await kinds()).sort()).toEqual(['BATTERY', 'CANCEL', 'SOS']);
    expect(await outbox()).toEqual(['BATTERY', 'SOS', 'CANCEL']); // sıra korunur
  });

  it.each([
    ['payload içinde NUL', { payload: { platformSosFlow: true, not: `a${NUL}b` } }, true],
    ['anahtarda NUL', { idempotencyKey: `cihaz${NUL}:0001` }, true],
    ['yıl 0000', { occurredAt: '0000-01-01T00:00:00Z' }, false],
    ['artık saniye', { occurredAt: '2026-06-30T23:59:60Z' }, false],
  ])('%s taşıyan SOS reddedilmez: bozuk parça atılır, sinyal bir kez yazılır', async (_ad, bozuk, zamanKorunur) => {
    const sos = s('SOS', { location: { lat: 41, lng: 29 }, ...bozuk });
    expect(await h.signals.accept([sos])).toEqual({ accepted: 1, duplicates: 0, rejected: [] });
    // Yeniden gönderim (yanıt kaybolmuş, Redis boşalmış): ikinci satır yok.
    expect(await h.signals.accept([sos])).toMatchObject({ accepted: 0, duplicates: 1 });
    await h.redis.flushall();
    expect(await h.signals.accept([sos])).toMatchObject({ accepted: 0, duplicates: 1 });
    const [row] = await h.rows<{ time: Date; payload: Signal }>('SELECT time, payload FROM signal.signal');
    expect(row!.payload.location).toMatchObject({ lat: 41, lng: 29 }); // sağlam alan kaybolmaz
    if (zamanKorunur) expect(new Date(row!.time).toISOString()).toBe(sos.occurredAt);
    else expect(Date.now() - new Date(row!.time).getTime()).toBeLessThan(60_000);
    expect(await outbox()).toEqual(['SOS']);
  });

  it('cihaz kimliğinde NUL: yalnız o sinyal reddedilir, sorgu partiyi düşürmez', async () => {
    const r = await h.signals.accept([s('HEARTBEAT', { deviceId: `x${NUL}` }), s('SOS')]);
    expect(r).toMatchObject({ accepted: 1, rejected: [{ index: 0, reason: 'SCHEMA_INVALID' }] });
  });

  it('zamanı okunamayan CANCEL olay kapatmasın diye reddedilir; yanındaki SOS yazılır', async () => {
    const r = await h.signals.accept([s('CANCEL', { occurredAt: '0000-01-01T00:00:00Z' }), s('SOS')]);
    expect(r).toMatchObject({ accepted: 1 });
    expect(r.rejected.map((x) => x.index)).toEqual([0]);
  });

  it('partide yalnız bozuk sinyal: 400 + rejected (503 değil; cihaz sonsuza dek yeniden denemez), denetimde', async () => {
    const bozuk = s('HEARTBEAT', { payload: { not: NUL } });
    await expect(h.signals.accept([bozuk])).rejects.toMatchObject({
      status: 400,
      response: { code: 'P-ERR-SIGNAL-BATCH-REJECTED', rejected: [{ index: 0, reason: 'SCHEMA_INVALID' }] },
    });
    const [a] = await h.rows<{ data: unknown }>(
      "SELECT data FROM audit.log WHERE action = 'signal.rejected' ORDER BY id DESC LIMIT 1",
    );
    expect(a!.data).toEqual({ kind: 'HEARTBEAT', reason: 'DATA_INVALID' });
    // Ret kalıcıdır ama anahtar tutulmaz: düzeltilmiş sinyal aynı anahtarla yazılır.
    expect(await h.signals.accept([{ ...bozuk, payload: {} }])).toMatchObject({ accepted: 1 });
  });

  it.each([
    ['tanınmayan hata', () => new Error('beklenmeyen')],
    ['bağlantı hatası', () => pg('08006')],
  ])('%s: kalan alarm yine yazılır, yanıt 503; yeniden gönderimde çift yok', async (_ad, hata) => {
    const parti = [s('HEARTBEAT'), s('SOS')];
    const spy = failOn((x) => (x.kind === 'HEARTBEAT' ? hata() : undefined));
    await expect(h.signals.accept(parti)).rejects.toMatchObject({ status: 503 });
    expect(await kinds()).toEqual(['SOS']);
    spy.mockRestore();
    expect(await h.signals.accept(parti)).toMatchObject({ accepted: 1, duplicates: 1 });
    expect(await outbox()).toEqual(['SOS', 'HEARTBEAT']);
  });

  it('bağlantı yok: kalan alarmlar tek tek zaman aşımına bekletilmez, 503 çabuk döner', async () => {
    const spy = failOn(() => pg('ECONNREFUSED'));
    await expect(
      h.signals.accept([s('HEARTBEAT'), s('STEPS', { value: 5 }), s('SOS'), s('FALL'), s('SOS')]),
    ).rejects.toMatchObject({ status: 503 });
    expect(spy.mock.calls.map(([, x]) => x.kind)).toEqual(['HEARTBEAT', 'SOS']);
  });

  it('yavaş düşen yazım (sorgu zaman aşımı) da kesinti sayılır: parti sinyal sayısı kadar beklemez', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const spy = failOn(() => {
        vi.setSystemTime(Date.now() + 6_000);
        return pg('57014');
      });
      const parti = [s('HEARTBEAT'), s('STEPS', { value: 5 }), s('SOS'), s('FALL')];
      await expect(h.signals.accept(parti)).rejects.toMatchObject({ status: 503 });
      expect(spy.mock.calls.map(([, x]) => x.kind)).toEqual(['HEARTBEAT', 'SOS']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('SOS yazılamadıysa aynı partideki iptali de yazılmaz (iptal önce işlenip SOS sonra açık kalmasın)', async () => {
    const parti = [s('SOS'), s('CANCEL'), s('HEARTBEAT')];
    const spy = failOn((x) => (x.kind === 'SOS' ? new Error('beklenmeyen') : undefined));
    await expect(h.signals.accept(parti)).rejects.toMatchObject({ status: 503 });
    expect(await kinds()).toEqual(['HEARTBEAT']);
    spy.mockRestore();
    expect(await h.signals.accept(parti)).toMatchObject({ accepted: 2, duplicates: 1 });
    expect(await outbox()).toEqual(['HEARTBEAT', 'SOS', 'CANCEL']);
  });

  /**
   * "Alarmı partide öne al" önerisi uygulanmadı: SOS önce yazılırsa partideki daha eski OFF_BODY, CHARGE_START "eski
   * bilgi" sayılır ve cihaz takılı / pil dolu görünmeye devam eder. Bozuk sinyal zaten partiyi durdurmadığı için gerek yok.
   */
  it('parti olay sırasıyla yazılır: SOS’tan önceki OFF_BODY ve pil bilgisi kaybolmaz', async () => {
    const t = Date.now();
    const an = (sn: number) => ({ occurredAt: new Date(t - sn * 1000).toISOString() });
    await h.signals.accept([
      s('ON_BODY', { ...an(30), device: { batteryPct: 90 } }),
      s('OFF_BODY', { ...an(20), device: { batteryPct: 9 } }),
      s('SOS', an(10)),
    ]);
    await h.worker().drain();
    const [d] = await h.rows<{ on_wrist: boolean; battery_pct: number }>(
      'SELECT on_wrist, battery_pct FROM device.device',
    );
    expect(d).toMatchObject({ on_wrist: false, battery_pct: 9 });
  });
});

describe('H13: tekillik cihaza göre', () => {
  const ayni = { idempotencyKey: 'ortakanahtar01', occurredAt: new Date().toISOString() };
  it.each(['açık', 'boşalmış'])(
    'iki cihaz aynı anahtar + aynı an (Redis %s): iki satır; tekrarları yazılmaz',
    async (r) => {
      const a = sig('SOS', { ...ayni, deviceId: 'cihaz-a', protectedPersonId: 'pp-a' });
      const b = sig('SOS', { ...ayni, deviceId: 'cihaz-b', protectedPersonId: 'pp-b' });
      const c = sig('SOS', { ...ayni, deviceId: 'cihaz-c', protectedPersonId: 'pp-c' });
      for (const x of [a, b, c]) expect(await h.signals.accept([x])).toMatchObject({ accepted: 1 });
      if (r === 'boşalmış') await h.redis.flushall();
      for (const x of [a, b, c]) expect(await h.signals.accept([x])).toMatchObject({ accepted: 0, duplicates: 1 });
      expect(await outbox()).toEqual(['SOS', 'SOS', 'SOS']);
      const events = h.events();
      await h.worker().drain();
      for (const pp of ['pp-a', 'pp-b', 'pp-c'])
        expect((await events.all()).filter((e) => e.protectedPersonId === pp)).toHaveLength(1);
    },
  );

  it('eski kopyanın yazdığı anahtar (idem:<anahtar>) kararı vermez: veritabanı cihaza göre bakar', async () => {
    const x = sig('SOS', ayni);
    await h.redis.set(`idem:${x.idempotencyKey}`, 'done', 'EX', 60);
    expect(await h.signals.accept([x])).toMatchObject({ accepted: 1 }); // başka cihazın anahtarı olabilir: atılmaz
    await h.redis.flushall();
    await h.redis.set(`idem:${x.idempotencyKey}`, 'done', 'EX', 60);
    // Aynı cihazın eski kopyaya gitmiş sinyali: zaman kaymış olsa da tekrar sayılır.
    const kaymis = { ...x, occurredAt: new Date(Date.parse(x.occurredAt) + 5000).toISOString() };
    expect(await h.signals.accept([kaymis])).toMatchObject({ accepted: 0, duplicates: 1 });
  });

  describe('aynı anahtarı üreten başka kişinin sinyali okunmaz', () => {
    const DK = 60_000;
    const B = '0190c000-0000-7000-8000-0000000000b1';
    /** A'nın 10 dk önceki SOS'u ile B'nin şimdiki SOS'u aynı anahtarı taşır; B'nin olayı döner. */
    async function ikiSos() {
      const now = Date.now();
      const at = (ms: number) => new Date(now - ms).toISOString();
      const konum = { lat: 41, lng: 29, accuracyM: 20 };
      const events = h.events();
      await h.signals.accept([
        sig('SOS', {
          ...ayni,
          deviceId: 'cihaz-a',
          protectedPersonId: 'pp-a',
          occurredAt: at(10 * DK),
          location: konum,
          payload: { platformSosFlow: true },
        }),
      ]);
      await h.pg.query("UPDATE signal.signal SET received_at = $1 WHERE device_id = 'cihaz-a'", [at(10 * DK)]);
      await h.signals.accept([
        sig('SOS', { ...ayni, deviceId: 'cihaz-b', protectedPersonId: B, occurredAt: at(1000), location: konum }),
      ]);
      await h.worker().drain();
      const ev = (await events.all()).find((e) => e.protectedPersonId === B)!;
      return { events, ev, now };
    }

    it('konumun ölçüm anı, Apple akışı ve kuyruk süresi kişinin kendi sinyalinden', async () => {
      const { events, ev, now } = await ikiSos();
      expect(now - (await measuredAt(h.db, { ...ev, location: { lat: 41, lng: 29 } })).getTime()).toBe(1000);
      const v = await new ChainService(h.db, events, loadProcedures('TR')).get(ev.id);
      expect(v.ladder.platformSosFlow).toBe(false);
      const metrics = new MetricsService(h.db, events);
      await metrics.onTransition({ eventId: ev.id, from: 'ESCALATED', to: 'OPERATOR_QUEUE' });
      const text = await metrics.registry.metrics();
      const sum = /^signal_to_screen_seconds_sum\S* (\S+)$/m.exec(text);
      expect(sum, text).not.toBeNull();
      expect(Number(sum![1])).toBeLessThan(60);
    });

    it('ham olay kişinin kendi olayını döner', async () => {
      const events = h.events();
      const a = await events.raiseRaw('pp-a', 'SOS', 'ortak-kaynak', 'x');
      const b = await events.raiseRaw('pp-b', 'SOS', 'ortak-kaynak', 'x');
      expect((await events.get(a.eventId)).protectedPersonId).toBe('pp-a');
      expect((await events.get(b.eventId)).protectedPersonId).toBe('pp-b');
      await events.raiseRaw('pp-a', 'SOS', 'ortak-kaynak', 'x'); // yeniden teslim
      expect(await events.raiseRaw('pp-a', 'SOS', 'ortak-kaynak', 'x')).toEqual({ eventId: a.eventId, created: false });
    });

    describe('pil bildirimi', () => {
      let notify: NotifyService;
      beforeEach(async () => {
        await saat();
        await h.pg.exec(`INSERT INTO profile.protected_person (id, display_name) VALUES ('${B}', 'Deneme 2');
          INSERT INTO profile.family_member (id, protected_person_id, subject, role) VALUES
            (gen_random_uuid(), '${KISI}', 'evlat', 'OWNER'), (gen_random_uuid(), '${B}', 'evlat', 'OWNER');
          INSERT INTO notify.push_target (id, subject, platform, token)
            VALUES (gen_random_uuid(), 'evlat', 'FCM', '${'fcm-evlat-'.padEnd(40, 'x')}');`);
        h.events();
        notify = new NotifyService(h.db, new RecordingPush(), null, null, { NOTIFY_SWEEP_MS: '0' });
        notify.subscribe();
      });
      afterEach(async () => {
        await notify.settled();
        notify.onModuleDestroy();
      });
      const pil = (deviceId: string, protectedPersonId: string) =>
        sig('BATTERY', { ...ayni, deviceId, protectedPersonId, value: 9 });
      const alan = async () =>
        (
          await h.rows<{ p: string }>(
            "SELECT protected_person_id AS p FROM notify.notification WHERE code = 'F-BAT-10' ORDER BY 1 DESC",
          )
        ).map((r) => r.p);

      it('iki kişiye de bakan yakına aynı anahtarlı iki pil uyarısı da gider', async () => {
        await h.signals.accept([pil(SAAT, KISI)]);
        await h.signals.accept([pil('cihaz-b', B)]);
        await h.worker().drain();
        expect(await alan()).toEqual([KISI, B]);
      });

      it('eski sürümün planladığı uyarı, dağıtım anında yeniden teslim edilirse ikinci kez gitmez', async () => {
        const eski = `signal:${ayni.idempotencyKey}:F-BAT-10`;
        await notify.plan({ code: 'F-BAT-10', audience: 'FAMILY', protectedPersonId: KISI, dedupeKey: eski });
        await h.signals.accept([pil(SAAT, KISI)]);
        await h.signals.accept([pil('cihaz-b', B)]);
        await h.worker().drain();
        expect(await alan()).toEqual([KISI, B]);
      });
    });
  });
});

describe('H39: aralık dışı pil', () => {
  beforeEach(saat);
  it.each([-1, 100.4, 1e12])('value=%s saklanmaz; canlılık için sinyal yazılır, bildirim yok', async (value) => {
    await h.signals.accept([s('BATTERY', { value: 60 })]);
    await h.signals.accept([s('BATTERY', { value, occurredAt: new Date(Date.now() + 1000).toISOString() })]);
    const rows = await h.rows<{ value: number | null }>('SELECT value FROM signal.signal ORDER BY time');
    expect(rows.map((r) => r.value)).toEqual([60, null]);
    await h.worker().drain();
    const [d] = await new ProtectionService(h.db, h.outbox).coverage.devices(KISI);
    expect(d).toMatchObject({ batteryPct: 60 });
  });
});
