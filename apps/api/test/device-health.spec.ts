import type { DeviceCategory, Signal } from '@yanimda/contracts';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { CompanionService } from '../src/modules/device/companion.service';
import {
  fallUnverified,
  healthAlerts,
  mergeHealth,
  parseHealth,
  setupRequirementOf,
  type StoredHealth,
} from '../src/modules/device/device-health';
import { EnrollmentService } from '../src/modules/device/enrollment.service';
import { applySignal, computeCoverage, detectsFall, emptyFacts } from '../src/modules/event/coverage';
import { ProtectionService } from '../src/modules/event/protection.service';
import { DEFAULT_COVERAGE, loadRulePack, staticRules } from '../src/modules/event/rules.loader';
import { createHarness, type Harness, sig } from './support/harness';

/**
 * T-103 madde 3–4: canlılık alım anından ölçülür, kapsama satırı kayıt anında açılır, HEARTBEAT `payload.health`
 * saklanır ve durum kötüye dönünce aileye bir kez bildirilir. Alanı göndermeyen (eski) saatte davranış değişmez.
 */
const PERSON = '00000000-0000-0000-0000-00000000d001';
const WATCH = '00000000-0000-0000-0000-00000000d0a1';
const PHONE = '00000000-0000-0000-0000-00000000d0f1';
const T0 = new Date('2026-11-09T09:00:00Z'); // 12:00 İstanbul
const min = (n: number) => new Date(T0.getTime() + n * 60_000);

describe('sağlık bildirimi (saf)', () => {
  it('bozuk alan yok sayılır, sinyal reddedilmez; hiçbir geçerli alan yoksa bildirim sayılmaz', () => {
    expect(parseHealth(undefined)).toBeNull();
    expect(parseHealth('x')).toBeNull();
    expect(parseHealth([])).toBeNull();
    expect(parseHealth({ fall: 'maybe', freeMb: 'çok', ttsTr: 1 })).toBeNull();
    expect(
      parseHealth({
        fall: 'no-permission',
        missingPerms: ['B', 'A', 'A', 3, 'ad soyad ı', 'x'.repeat(200)],
        screenLock: true,
        ttsTr: 'evet',
        freeMb: 120.7,
        serial: 'saklanmaz',
      }),
    ).toEqual({ fall: 'no-permission', missingPerms: ['A', 'B'], screenLock: true, freeMb: 120 });
    expect(parseHealth({ missingPerms: [], freeMb: 10 })).toEqual({ missingPerms: [], freeMb: 10 });
  });

  it('gelmeyen isteğe bağlı alan son değerini korur; boş alan uyarısı 100 MB üstünde kapanır', () => {
    const a = mergeHealth(null, { missingPerms: [], fall: 'failed', freeMb: 40 });
    expect(a).toEqual({ missingPerms: [], fall: 'failed', freeMb: 40, storageLow: true });
    const b = mergeHealth(a, { missingPerms: ['X'], freeMb: 60 });
    expect(b).toEqual({ missingPerms: ['X'], fall: 'failed', freeMb: 60, storageLow: true }); // sınırda gidip gelme yok
    expect(mergeHealth(b, { missingPerms: [], freeMb: 150 }).storageLow).toBeUndefined();
    expect(mergeHealth(null, { missingPerms: [], freeMb: 60 }).storageLow).toBeUndefined();
  });

  it('bildirim yalnız geçişte; düşme, kilit ve ses yalnız saatte', () => {
    const ok: StoredHealth = { missingPerms: [], fall: 'registered', screenLock: false, ttsTr: true, freeMb: 900 };
    const bad: StoredHealth = {
      missingPerms: [],
      fall: 'failed',
      screenLock: true,
      ttsTr: false,
      freeMb: 20,
      storageLow: true,
    };
    const all = ['F-FALL-OFF', 'F-WATCH-LOCK', 'F-TTS-MISSING', 'F-STORAGE-LOW'];
    expect(healthAlerts(null, bad, 'WATCH')).toEqual(all);
    expect(healthAlerts(ok, bad, 'WATCH')).toEqual(all);
    expect(healthAlerts(bad, bad, 'WATCH')).toEqual([]);
    expect(healthAlerts({ ...bad, fall: 'no-permission' }, bad, 'WATCH')).toEqual([]); // hâlâ çalışmıyor
    // Saat desteklemiyorsa "izinleri kontrol edin" denmez; düzelebilir duruma geçerse F-FALL-OFF gider.
    expect(healthAlerts(ok, { ...ok, fall: 'unsupported' }, 'WATCH')).toEqual(['F-FALL-UNSUPPORTED']);
    expect(healthAlerts({ ...ok, fall: 'unsupported' }, { ...ok, fall: 'unsupported' }, 'WATCH')).toEqual([]);
    expect(healthAlerts({ ...ok, fall: 'unsupported' }, { ...ok, fall: 'failed' }, 'WATCH')).toEqual(['F-FALL-OFF']);
    expect(healthAlerts(null, ok, 'WATCH')).toEqual([]);
    expect(healthAlerts(null, { missingPerms: [] }, 'WATCH')).toEqual([]);
    expect(healthAlerts(null, bad, 'PHONE' as DeviceCategory)).toEqual(['F-STORAGE-LOW']);
  });

  it('Android izin adları kurulum eksiklerine eşlenir', () => {
    expect(setupRequirementOf('android.permission.ACCESS_BACKGROUND_LOCATION')).toBe('LOCATION_BACKGROUND');
    expect(setupRequirementOf('ACCESS_FINE_LOCATION')).toBe('LOCATION');
    expect(setupRequirementOf('android.permission.POST_NOTIFICATIONS')).toBe('NOTIFICATIONS');
    expect(setupRequirementOf('android.permission.ACTIVITY_RECOGNITION')).toBe('MOTION');
    expect(setupRequirementOf('android.permission.health.READ_HEART_RATE')).toBe('HEALTH');
    expect(setupRequirementOf('CALLS')).toBe('CALLS');
    expect(setupRequirementOf('android.permission.VIBRATE')).toBeNull();
  });

  it('Galaxy Watch (SM-R…, SM-L…) düşme algılaması aile onayına kadar doğrulanmamış', () => {
    for (const m of ['SM-R960', 'SM-L305F', 'Galaxy Watch7', 'samsung SM-R930'])
      expect(fallUnverified('WEAROS_WATCH', m, null)).toBe(true);
    expect(fallUnverified('WEAROS_WATCH', 'SM-R960', new Date())).toBe(false);
    for (const m of ['Google Pixel Watch 3', 'OPWWE231', null, ''])
      expect(fallUnverified('WEAROS_WATCH', m, null)).toBe(false);
    expect(fallUnverified('ANDROID_PHONE', 'SM-S918B', null)).toBe(false);
  });
});

describe('kapsama: düşme yeteneği ve canlılık (saf)', () => {
  const src = { adapter: 'WEAROS_WATCH', role: 'WATCH' as const };
  const hb = (at: Date, health?: unknown, extra: Partial<Signal> = {}) =>
    sig('HEARTBEAT', {
      deviceId: WATCH,
      protectedPersonId: PERSON,
      occurredAt: at.toISOString(),
      device: { batteryPct: 80, connectivity: 'LTE', onWrist: true },
      payload: health === undefined ? {} : { health },
      source: src,
      ...extra,
    }) as Signal;
  const ctx = { params: DEFAULT_COVERAGE, deadPct: 5, night: false };

  it('health.fall: hiç gelmediyse eski davranış, registered → TAM, diğerleri → TEMEL; sonraki HEARTBEAT korur', () => {
    let f = applySignal(emptyFacts(), hb(T0), T0);
    expect(computeCoverage(f, T0, ctx).level).toBe('FULL');
    for (const bad of ['unsupported', 'no-permission', 'failed']) {
      const g = applySignal(f, hb(min(1), { fall: bad, missingPerms: [] }), min(1));
      expect(computeCoverage(g, min(1), ctx)).toMatchObject({
        level: 'BASIC',
        capabilities: { sos: true, fall: false },
      });
      const later = applySignal(g, hb(min(2)), min(2)); // health'siz sinyal durumu silmez
      expect(detectsFall(later.devices[WATCH]!)).toBe(false);
    }
    f = applySignal(f, hb(min(1), { fall: 'registered', missingPerms: [] }), min(1));
    expect(computeCoverage(f, min(1), ctx).level).toBe('FULL');
  });

  it('Galaxy Watch: registered olsa da onaya kadar düşme sayılmaz', () => {
    const s = hb(T0, { fall: 'registered', missingPerms: [] }, { source: { ...src, fallUnverified: true } });
    const f = applySignal(emptyFacts(), s, T0);
    expect(computeCoverage(f, T0, ctx)).toMatchObject({
      level: 'BASIC',
      reasons: ['PHONE_OFFLINE', 'FALL_UNCONFIRMED'], // telefon kaydı yok
    });
    // Karar: gece de TAM sayılmaz, nedeni görünür.
    expect(computeCoverage(f, T0, { ...ctx, night: true })).toMatchObject({
      level: 'NIGHT',
      rawLevel: 'BASIC',
      reasons: ['PHONE_OFFLINE', 'FALL_UNCONFIRMED', 'NIGHT_WINDOW'],
    });
    // Asıl engel saatin kendisiyse (izin yok) onay nedeni gösterilmez.
    const broken = applySignal(
      f,
      hb(min(1), { fall: 'no-permission', missingPerms: [] }, { source: { ...src, fallUnverified: true } }),
      min(1),
    );
    expect(computeCoverage(broken, min(1), ctx).reasons).toEqual(['PHONE_OFFLINE']);
    const g = applySignal(f, hb(min(1), { fall: 'registered', missingPerms: [] }), min(1));
    expect(computeCoverage(g, min(1), ctx)).toMatchObject({ level: 'FULL', reasons: [] });
    expect(computeCoverage(g, min(1), { ...ctx, night: true }).level).toBe('FULL'); // onaylı saat gece de TAM
  });

  it('cihaz saati 40 dk geride: görülme alım anından, cihaz çevrimiçi', () => {
    const f = applySignal(emptyFacts(), hb(min(-40)), min(-40), T0);
    expect(f.devices[WATCH]).toMatchObject({ seenAt: T0.toISOString(), stateAt: min(-40).toISOString() });
    expect(computeCoverage(f, min(1), ctx).level).toBe('FULL');
  });

  it('tampondan geç gelen eski sinyal durumu değiştirmez ama cihazın canlı olduğunu gösterir', () => {
    let f = applySignal(emptyFacts(), hb(T0), T0, T0);
    const old = hb(min(-30), undefined, { device: { batteryPct: 3, connectivity: 'LTE', onWrist: false } });
    f = applySignal(f, old, min(-30), min(10));
    expect(f.devices[WATCH]).toMatchObject({
      seenAt: min(10).toISOString(),
      stateAt: T0.toISOString(),
      onBody: true,
      batteryPct: 80,
    });
  });
});

describe('uçtan uca', () => {
  let h: Harness;
  let protection: ProtectionService;
  let enrollment: EnrollmentService;
  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(() => h.close());
  beforeEach(async () => {
    await h.reset();
    await h.pg.exec(`INSERT INTO profile.protected_person (id, display_name) VALUES ('${PERSON}', 'Deneme');`);
    protection = new ProtectionService(h.db, h.outbox);
    enrollment = new EnrollmentService(
      h.db,
      h.redis as never,
      protection,
      staticRules(loadRulePack()),
      'test-secret-0123456789abcdef0123456789',
      h.outbox,
    );
  });
  const enroll = async (deviceId: string, kind: string, model?: string) => {
    const { code } = await enrollment.createInvite(PERSON, T0);
    await enrollment.enroll({ inviteCode: code, deviceId, kind, model }, '1.1.1.1', T0);
  };
  const beat = async (deviceId: string, at: Date, health?: unknown) => {
    const kind = deviceId === PHONE ? 'ANDROID_PHONE' : 'WEAROS_WATCH';
    await protection.applySignal(
      sig('HEARTBEAT', {
        deviceId,
        protectedPersonId: PERSON,
        occurredAt: at.toISOString(),
        device: { batteryPct: 80, connectivity: 'LTE', ...(deviceId === PHONE ? {} : { onWrist: true }) },
        payload: health === undefined ? {} : { health },
        source: { adapter: kind, role: deviceId === PHONE ? 'PHONE' : 'WATCH' },
      }) as Signal,
    );
  };
  const samsung = (at: Date, health: unknown) =>
    sig('HEARTBEAT', {
      deviceId: WATCH,
      protectedPersonId: PERSON,
      occurredAt: at.toISOString(),
      device: { batteryPct: 80, connectivity: 'LTE', onWrist: true },
      payload: { health },
      source: { adapter: 'WEAROS_WATCH', role: 'WATCH', fallUnverified: true },
    }) as Signal;
  const codes = async (prefix = '') =>
    (
      await h.rows<{ code: string }>(
        `SELECT envelope->'payload'->>'code' AS code FROM event.outbox
         WHERE topic = 'notify.requested' ORDER BY id`,
      )
    )
      .map((r) => r.code)
      .filter((c) => c.startsWith(prefix) && !c.startsWith('P-') && !c.includes('COV'));

  it('kayıt anında kapsama satırı açılır; hiç sinyal göndermeyen cihaz için "kapsama yok" işler', async () => {
    await enroll(WATCH, 'WEAROS_WATCH');
    const rows = await h.rows<{ level: string; devices: Record<string, { seenAt: string | null }> }>(
      `SELECT level, devices FROM event.coverage_state WHERE protected_person_id = $1`,
      [PERSON],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.level).toBe('NONE');
    expect(rows[0]!.devices[WATCH]).toMatchObject({ kind: 'WEAROS_WATCH', seenAt: null });
    // Taramalar hatırlatmayı ve operatör olayını başlatır (P-COV / F-COV + COVERAGE_GAP isteği).
    const events: string[] = [];
    for (let m = 5; m <= 240; m += 5)
      for (const u of await protection.sweep(min(m))) events.push(...u.events.map((e) => e.kind));
    expect(events).toContain('gap-event');
    const sent = await h.rows<{ n: number }>(
      `SELECT count(*)::int AS n FROM event.outbox WHERE topic = 'notify.requested'`,
    );
    expect(sent[0]!.n).toBeGreaterThan(0);
  });

  it('health saklanır, cihaz kartında özet; geçişte aileye bir kez; düzelip bozulursa yeniden', async () => {
    await enroll(WATCH, 'WEAROS_WATCH', 'Google Pixel Watch 3');
    await beat(WATCH, min(1), { fall: 'registered', missingPerms: [], screenLock: false, ttsTr: true, freeMb: 900 });
    expect(await codes()).toEqual([]);
    const bad = {
      fall: 'no-permission',
      missingPerms: ['android.permission.BODY_SENSORS'],
      screenLock: true,
      ttsTr: false,
      freeMb: 30,
    };
    await beat(WATCH, min(6), bad);
    await beat(WATCH, min(11), bad);
    // Düşme bildirimi izinleri de söyler: aynı anda ikinci (F-PERM-WATCH) bildirimi yok.
    expect(await codes()).toEqual(['F-FALL-OFF', 'F-WATCH-LOCK', 'F-TTS-MISSING', 'F-STORAGE-LOW']);
    const [d] = await protection.coverage.devices(PERSON, min(11));
    expect(d).toMatchObject({
      id: WATCH,
      fallConfirmed: true,
      health: { ...bad, at: min(11).toISOString() },
    });
    expect((await protection.coverage.view(PERSON, min(11))).level).toBe('BASIC');

    // Geciken eski bildirim durumu geri almaz.
    await beat(WATCH, min(3), { fall: 'registered', missingPerms: [], freeMb: 900 });
    expect((await protection.coverage.devices(PERSON, min(11)))[0]!.health).toMatchObject({ fall: 'no-permission' });

    await beat(WATCH, min(16), { fall: 'registered', missingPerms: [], screenLock: false, ttsTr: true, freeMb: 900 });
    expect((await protection.coverage.view(PERSON, min(16))).level).toBe('FULL');
    await beat(WATCH, min(21), { fall: 'registered', missingPerms: ['android.permission.POST_NOTIFICATIONS'] });
    expect((await codes()).slice(4)).toEqual(['F-PERM-WATCH']);
  });

  it('düşme bildirimiyle birlikte konum izni de eksikse ayrıca F-PERM-WATCH gider', async () => {
    await enroll(WATCH, 'WEAROS_WATCH', 'Google Pixel Watch 3');
    const bad = {
      fall: 'failed',
      missingPerms: ['android.permission.ACCESS_BACKGROUND_LOCATION', 'android.permission.BODY_SENSORS'],
    };
    await beat(WATCH, min(1), bad);
    await beat(WATCH, min(6), bad);
    expect(await codes()).toEqual(['F-FALL-OFF', 'F-PERM-WATCH']);
  });

  it('E4: onay isteği hesap sahibine kayıtta bir kez; eski kayıtta ilk sinyalde, gece ertelenir', async () => {
    const asks = () =>
      h.rows<{ at: string; role: string }>(
        `SELECT envelope->>'occurredAt' AS at, envelope->'payload'->>'memberRole' AS role FROM event.outbox
         WHERE envelope->'payload'->>'code' = 'F-FALL-CONFIRM' ORDER BY id`,
      );
    await enroll(WATCH, 'WEAROS_WATCH', 'SM-L305F');
    const ok = { fall: 'registered', missingPerms: [] };
    await protection.applySignal(samsung(min(1), ok));
    await protection.applySignal(samsung(min(6), ok));
    expect(await asks()).toEqual([{ at: T0.toISOString(), role: 'OWNER' }]);

    // Dağıtımdan önce kayıtlı saat: sorulmamış; gece gelen sinyal bekletir, sabah ilk sinyalde sorulur.
    await h.pg.exec(`UPDATE event.coverage_state SET devices = devices #- '{${WATCH},fallAsked}'`);
    const night = min(12 * 60); // 00:00 İstanbul
    await protection.applySignal(samsung(night, ok));
    expect(await asks()).toHaveLength(1);
    const morning = min(24 * 60);
    await protection.applySignal(samsung(morning, ok));
    await protection.applySignal(samsung(min(24 * 60 + 5), ok));
    expect((await asks()).map((a) => a.at)).toEqual([T0.toISOString(), morning.toISOString()]);
  });

  it('telefon: eksik izin F-PERM ve kurulum durumunda; bildirmeyen cihazda health null', async () => {
    await enroll(PHONE, 'ANDROID_PHONE');
    await enroll(WATCH, 'WEAROS_WATCH');
    await beat(PHONE, min(1), { missingPerms: ['android.permission.POST_NOTIFICATIONS'], freeMb: 500 });
    await beat(PHONE, min(6), { missingPerms: ['android.permission.POST_NOTIFICATIONS'], freeMb: 480 });
    await beat(WATCH, min(6));
    expect(await codes()).toEqual(['F-PERM']);
    const list = await protection.coverage.devices(PERSON, min(6));
    expect(list.find((d) => d.id === WATCH)!.health).toBeNull();
    const companion = new CompanionService(h.db, h.redis as never, h.outbox, enrollment);
    expect(await companion.setupStates(PERSON)).toEqual([
      expect.objectContaining({ deviceId: PHONE, missing: ['NOTIFICATIONS'], completed: true }),
    ]);
    await companion.setSetupState(
      { deviceId: PHONE, protectedPersonId: PERSON, kind: 'ANDROID_PHONE' },
      { step: 'BATTERY', completed: false, missing: ['BATTERY'] },
    );
    expect((await companion.setupStates(PERSON))[0]).toMatchObject({
      step: 'BATTERY',
      missing: ['BATTERY', 'NOTIFICATIONS'],
    });
  });

  it('kayıtsız / kaldırılmış cihazın sağlığı yazılmaz ve bildirilmez', async () => {
    await beat(WATCH, min(1), { fall: 'failed', missingPerms: [], freeMb: 10 });
    await enroll(WATCH, 'WEAROS_WATCH');
    await enrollment.revoke(WATCH, min(2));
    await beat(WATCH, min(3), { fall: 'failed', missingPerms: [], freeMb: 10 });
    expect(await codes()).toEqual([]);
    expect(await h.rows(`SELECT id FROM device.device WHERE health IS NOT NULL`)).toEqual([]);
  });
});
