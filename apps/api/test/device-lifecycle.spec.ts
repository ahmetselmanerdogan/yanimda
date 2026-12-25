import type { Signal } from '@yanimda/contracts';
import { catalogs } from '@yanimda/messages';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { BridgedDeviceService } from '../src/modules/device/bridged.service';
import {
  CoverageAccess,
  type CoverageActor,
  CoverageController,
  DeviceManageController,
} from '../src/modules/device/coverage.controller';
import {
  DeviceLifecycleController,
  LocationSharingController,
} from '../src/modules/device/device-lifecycle.controller';
import { DeviceLifecycleService } from '../src/modules/device/device-lifecycle.service';
import { DevicePush } from '../src/modules/device/device-push';
import { type DevicePrincipal, EnrollmentService } from '../src/modules/device/enrollment.service';
import { PushWakeService } from '../src/modules/device/push-wake.service';
import { ProtectionService } from '../src/modules/event/protection.service';
import { loadRulePack, staticRules } from '../src/modules/event/rules.loader';
import { createHarness, type Harness, sig } from './support/harness';

/**
 * T-103 madde 5–6, S-C-088, E4: yeni cihazın eskisini devralması ve 24 saat içinde geri alma, kaldırma yetkisi ve
 * bildirimi, açık acil olayda kaldırma yasağı, yaşlının konum kararı, Galaxy Watch düşme algılama onayı.
 */
const PERSON = '00000000-0000-0000-0000-00000000e0c1';
const OTHER = '00000000-0000-0000-0000-00000000e0c2';
const D = (n: number) => `00000000-0000-0000-0000-00000000e${String(n).padStart(3, '0')}`;
const OLD = D(1);
const NEW = D(2);
const HOUR = 3600_000;
const KEY = 'k'.repeat(40);

let h: Harness;
let protection: ProtectionService;
let enrollment: EnrollmentService;
let lifecycle: DeviceLifecycleService;
let bridged: BridgedDeviceService;
let devices: DeviceManageController;
let persons: CoverageController;
let owner: DeviceLifecycleController;
beforeAll(async () => {
  h = await createHarness();
});
afterAll(() => h.close());
beforeEach(async () => {
  await h.reset();
  await h.pg.exec(`
    INSERT INTO profile.protected_person (id, display_name) VALUES ('${PERSON}', 'Deneme'), ('${OTHER}', 'Başka');
    INSERT INTO profile.family_member (id, protected_person_id, subject, role, relation) VALUES
      ('00000000-0000-0000-0000-00000000eb01', '${PERSON}', 'fam-owner', 'OWNER', 'kızı'),
      ('00000000-0000-0000-0000-00000000eb02', '${PERSON}', 'fam-member', 'MEMBER', NULL),
      ('00000000-0000-0000-0000-00000000eb03', '${OTHER}', 'fam-other', 'OWNER', NULL);`);
  protection = new ProtectionService(h.db, h.outbox);
  enrollment = new EnrollmentService(
    h.db,
    h.redis as never,
    protection,
    staticRules(loadRulePack()),
    'test-secret-0123456789abcdef0123456789',
    h.outbox,
  );
  bridged = new BridgedDeviceService(h.db, h.outbox, protection, KEY);
  lifecycle = new DeviceLifecycleService(h.db, h.outbox, protection, bridged);
  const access = new CoverageAccess(h.db, protection);
  devices = new DeviceManageController(
    h.db,
    enrollment,
    protection,
    access,
    undefined,
    undefined,
    undefined,
    lifecycle,
  );
  persons = new CoverageController(protection, access);
  owner = new DeviceLifecycleController(lifecycle, access);
});

const req = (a: CoverageActor) => ({ headers: {}, coverageActor: a }) as never;
const OWNER: CoverageActor = { kind: 'FAMILY', sub: 'fam-owner' };
const MEMBER: CoverageActor = { kind: 'FAMILY', sub: 'fam-member' };
const STRANGER: CoverageActor = { kind: 'FAMILY', sub: 'fam-other' };
const SUP: CoverageActor = { kind: 'OPS', sub: 'sup-1', supervisor: true };
const code = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'ok';
  } catch (e) {
    const r = (e as { getResponse?: () => { code?: string } }).getResponse?.();
    return `${(e as { status?: number }).status}:${r?.code}`;
  }
};
const pair = async (deviceId: string, kind = 'ANDROID_PHONE', now = new Date(), model?: string) => {
  const inv = await enrollment.createInvite(PERSON, now);
  return enrollment.enroll({ inviteCode: inv.code, deviceId, kind, model }, '1.1.1.1', now);
};
const notices = async () =>
  (
    await h.rows<{ code: string; vars: Record<string, string> | null }>(
      `SELECT envelope->'payload'->>'code' AS code, envelope->'payload'->'vars' AS vars FROM event.outbox
       WHERE topic = 'notify.requested' ORDER BY id`,
    )
  ).filter((r) => /^F-(DEVICE|LOC)/.test(r.code));
const active = async () =>
  (await h.rows<{ id: string }>('SELECT id::text AS id FROM device.device WHERE revoked_at IS NULL ORDER BY id')).map(
    (r) => r.id,
  );
const facts = async () => {
  const [r] = await h.rows<{ devices: Record<string, unknown> }>(
    'SELECT devices FROM event.coverage_state WHERE protected_person_id = $1',
    [PERSON],
  );
  return Object.keys(r!.devices).sort();
};
const openEvent = (priority: number, isTest = false, source: string[] = []) =>
  h.pg.query(
    `INSERT INTO event.event (id, protected_person_id, type, state, priority, is_test, created_at, source_device_ids)
     VALUES (gen_random_uuid(), $1, 'SOS', 'OPERATOR_CHECK', $2, $3, now(), $4)`,
    [PERSON, priority, isTest, source],
  );

describe('cihaz-13: yeni telefon eskisinin yerine geçer', () => {
  it('eski telefon ve BLE cihazları emekli, token 401, kapsamadan çıkar; aileye F-DEVICE-REPLACED', async () => {
    const old = await pair(OLD);
    const phone: DevicePrincipal = { deviceId: OLD, protectedPersonId: PERSON, kind: 'ANDROID_PHONE' };
    const ble = (await bridged.register(phone, { model: 'BLE_PENDANT', addressHash: 'a'.repeat(64) })).view.deviceId;
    await pair(D(3), 'WEAROS_WATCH');
    const r = await pair(NEW);
    expect(r.created).toBe(true);
    expect(await active()).toEqual([NEW, D(3)]);
    expect(await facts()).toEqual([NEW, D(3)]);
    expect(await code(enrollment.authenticate(`Bearer ${old.body.token}`))).toBe('401:P-ERR-TOKEN-INVALID');
    // Geri alma yalnız hesap sahibinde: eylemli metin ona, diğer üyelere eylemsiz metin.
    expect(
      await h.rows(`SELECT envelope->'payload'->>'code' AS code, envelope->'payload'->>'memberRole' AS role
                    FROM event.outbox WHERE envelope->'payload'->>'code' LIKE 'F-DEVICE-REPLACED%' ORDER BY id`),
    ).toEqual([
      { code: 'F-DEVICE-REPLACED', role: 'OWNER' },
      { code: 'F-DEVICE-REPLACED-MEMBER', role: 'MEMBER' },
    ]);
    expect(catalogs.tr['F-DEVICE-REPLACED']!.action).toBe('Geri al');
    expect(catalogs.tr['F-DEVICE-REPLACED-MEMBER']!.action).toBeUndefined();
    const audit = await h.rows<{ entity_id: string; data: unknown }>(
      `SELECT entity_id, data FROM audit.log WHERE action = 'device.replaced' AND actor_id = $1 ORDER BY entity_id`,
      [NEW],
    );
    expect(audit).toHaveLength(2);
    expect(audit).toContainEqual({ entity_id: ble, data: { by: NEW } });
    // Aile listesinde geri alınabilir (24 sa); BLE cihaz telefonla birlikte döner, tek başına değil.
    const removed = (await persons.devices(PERSON, req(OWNER), 'true')).filter((d) => d.removedAt);
    expect(removed.find((d) => d.id === OLD)!.restorableUntil).toEqual(expect.any(String));
    expect(removed.find((d) => d.id === ble)!.restorableUntil).toBeNull();
  });

  it('geri al: eskisi elindeki token ve push kaydıyla döner, yenisi emekli ve bu yolla geri dönemez', async () => {
    const old = await pair(OLD);
    const phone: DevicePrincipal = { deviceId: OLD, protectedPersonId: PERSON, kind: 'ANDROID_PHONE' };
    await enrollment.setPushToken(phone, { provider: 'FCM', token: 'push-1' });
    const ble = (await bridged.register(phone, { model: 'BLE_HR', addressHash: 'b'.repeat(64) })).view.deviceId;
    const fresh = await pair(NEW);
    expect(await code(owner.restore(PERSON, OLD, req(MEMBER)))).toBe('403:F-MEMBER-OWNER-ONLY');
    expect(await code(owner.restore(PERSON, OLD, req(STRANGER)))).toBe('404:F-ERR-PERSON-NOT-FOUND');
    expect(await code(owner.restore(PERSON, OLD, req(SUP)))).toBe('403:A-ERR-FORBIDDEN');
    expect(await code(owner.restore(PERSON, D(99), req(OWNER)))).toBe('404:F-ERR-DEVICE-NOT-FOUND');

    const s = await owner.restore(PERSON, OLD, req(OWNER));
    expect(s).toMatchObject({ id: OLD, removedAt: null });
    expect(await active()).toEqual([OLD, ble].sort());
    expect(await facts()).toEqual([OLD]);
    expect((await enrollment.authenticate(`Bearer ${old.body.token}`)).deviceId).toBe(OLD);
    expect(await code(enrollment.authenticate(`Bearer ${fresh.body.token}`))).toBe('401:P-ERR-TOKEN-INVALID');
    expect(await h.rows('SELECT push_token FROM device.device WHERE id = $1', [OLD])).toEqual([
      { push_token: 'push-1' },
    ]);
    expect((await owner.restore(PERSON, OLD, req(OWNER))).id).toBe(OLD); // yeniden deneme
    // Yenisi aile kaldırmış sayılır: kodla geri gelip eskisini düşüremez, "geri al" da sunulmaz.
    expect(await code(pair(NEW))).toBe('409:F-DEVICE-LIMIT');
    expect(await code(owner.restore(PERSON, NEW, req(OWNER)))).toBe('409:F-ERR-DEVICE-RESTORE-EXPIRED');
  });

  it('24 saat sonra geri alınamaz; ailenin kaldırdığı cihaz bu uçla dönmez', async () => {
    const now = new Date();
    await pair(OLD, 'ANDROID_PHONE', new Date(now.getTime() - 26 * HOUR));
    await pair(NEW, 'ANDROID_PHONE', new Date(now.getTime() - 25 * HOUR));
    expect(await code(owner.restore(PERSON, OLD, req(OWNER)))).toBe('409:F-ERR-DEVICE-RESTORE-EXPIRED');
    const old = (await persons.devices(PERSON, req(OWNER), 'true')).find((d) => d.id === OLD)!;
    expect(old.restorableUntil).toBeNull();
    await devices.remove(NEW, req(OWNER));
    expect(await code(owner.restore(PERSON, NEW, req(OWNER)))).toBe('409:F-ERR-DEVICE-RESTORE-EXPIRED');
  });

  it('S-C-088: açık P1 / P2 olayda devralma 409; eski telefonun token ve push kaydı durur, kod olay kapanınca geçer', async () => {
    const old = await pair(OLD);
    await openEvent(1, false, [OLD]);
    const inv = await enrollment.createInvite(PERSON);
    const enroll = () => enrollment.enroll({ inviteCode: inv.code, deviceId: NEW, kind: 'ANDROID_PHONE' }, '1.1.1.1');
    // Yaşlının telefonu gösterir: aileye yazılmış "cihaz kaldırılamaz" metni yerine eşleştirmenin kendi kodu.
    expect(await code(enroll())).toBe('409:P-ERR-PAIR-OPEN-EVENT');
    expect(await active()).toEqual([OLD]);
    expect(await facts()).toEqual([OLD]);
    expect((await enrollment.authenticate(`Bearer ${old.body.token}`)).deviceId).toBe(OLD);
    expect(await notices()).toEqual([]);
    await pair(D(3), 'WEAROS_WATCH'); // kimsenin yerine geçmeyen kayıt olay sürerken de olur
    await h.pg.exec(`UPDATE event.event SET state = 'CLOSED'`);
    expect(await code(enroll())).toBe('ok');
    expect(await active()).toEqual([NEW, D(3)]);
  });

  it('yanlış devralma olay açıkken de geri alınır; yalnız yeni cihaz olayın kaynağıysa 409', async () => {
    await pair(OLD);
    await pair(NEW);
    await openEvent(1, false, [NEW]);
    expect(await code(owner.restore(PERSON, OLD, req(OWNER)))).toBe('409:F-ERR-DEVICE-OPEN-EVENT');
    await h.pg.exec(`UPDATE event.event SET source_device_ids = ARRAY['${D(3)}']`);
    expect(await code(owner.restore(PERSON, OLD, req(OWNER)))).toBe('ok');
    expect(await active()).toEqual([OLD]);
  });

  it("devralınan telefona hiçbir push gitmez; geri alma süresi dolunca push token'ı silinir", async () => {
    await pair(OLD);
    const phone: DevicePrincipal = { deviceId: OLD, protectedPersonId: PERSON, kind: 'ANDROID_PHONE' };
    await enrollment.setPushToken(phone, { provider: 'FCM', token: 'push-old' });
    const sent: string[] = [];
    const push = new DevicePush(h.db, null, undefined, {
      send: async (m) => {
        sent.push(m.token);
        return { status: 'ok' as const, id: 'x' };
      },
    });
    const ring = () => push.deliver({ deviceId: OLD, priority: 'high', data: { type: 'RING' }, ttlSec: 60 });
    expect(await ring()).toBe('sent');
    await pair(NEW);
    expect(await ring()).toBe('no-token');
    expect(sent).toEqual(['push-old']);
    const wake = new PushWakeService(h.db, push);
    const token = async () =>
      (await h.rows<{ t: string | null }>('SELECT push_token AS t FROM device.device WHERE id = $1', [OLD]))[0]!.t;
    expect(await wake.clearRetiredTokens(new Date(Date.now() + 23 * HOUR))).toBe(0);
    expect(await token()).toBe('push-old');
    expect(await wake.clearRetiredTokens(new Date(Date.now() + 25 * HOUR))).toBe(1);
    expect(await token()).toBeNull();
  });

  it('art arda iki devralma: ilki geri alınınca zincirin sonundaki etkin telefon emekli olur', async () => {
    await pair(OLD);
    await pair(NEW);
    await pair(D(4));
    expect(await active()).toEqual([D(4)]);
    await owner.restore(PERSON, OLD, req(OWNER));
    expect(await active()).toEqual([OLD]);
  });

  it('ikinci saat birincisini düşürmez; dördüncü saat en uzun süredir görülmeyenin yerine geçer', async () => {
    for (const n of [11, 12, 13]) await pair(D(n), 'WEAROS_WATCH');
    expect(await active()).toEqual([D(11), D(12), D(13)]);
    await h.pg.query(`UPDATE device.device SET last_seen_at = now() - interval '1 min' WHERE id = ANY($1)`, [
      [D(11), D(13)],
    ]);
    await h.pg.query(`UPDATE device.device SET last_seen_at = now() - interval '9 days' WHERE id = $1`, [D(12)]);
    await pair(D(14), 'WEAROS_WATCH');
    expect(await active()).toEqual([D(11), D(13), D(14)]);
  });
});

describe('aile-14, S-C-088: kaldırma', () => {
  it('üye 403; hesap sahibi kaldırır, tüm üyelere kim kaldırdı; amir kaldırınca merkez yazar', async () => {
    await pair(OLD);
    await pair(D(3), 'WEAROS_WATCH');
    expect(await code(devices.remove(OLD, req(MEMBER)))).toBe('403:F-MEMBER-OWNER-ONLY');
    expect(await code(devices.remove(OLD, req(STRANGER)))).toBe('404:F-ERR-DEVICE-NOT-FOUND');
    await devices.remove(OLD, req(OWNER));
    await devices.remove(D(3), req(SUP));
    await devices.remove(D(3), req(SUP)); // yeniden: sessiz, ikinci bildirim yok
    expect(await notices()).toEqual([
      { code: 'F-DEVICE-REMOVED', vars: { actor: 'Kızı' } },
      { code: 'F-DEVICE-REMOVED', vars: { actor: 'Yanımda merkezi' } },
    ]);
    expect(await facts()).toEqual([]);
  });

  it('açık P1 / P2 olayda 409 (telefonun BLE kaldırması dahil); P3 ve deneme olayı engellemez', async () => {
    await pair(OLD);
    const phone: DevicePrincipal = { deviceId: OLD, protectedPersonId: PERSON, kind: 'ANDROID_PHONE' };
    const ble = (await bridged.register(phone, { model: 'BLE_PENDANT', addressHash: 'c'.repeat(64) })).view.deviceId;
    await openEvent(1, true); // deneme olayı
    await bridged.unbridge(phone, ble);
    await h.pg.exec('DELETE FROM event.event');
    await openEvent(3);
    await pair(D(3), 'WEAROS_WATCH');
    expect(await code(devices.remove(D(3), req(OWNER)))).toBe('ok');
    await h.pg.exec('DELETE FROM event.event');
    await openEvent(2);
    expect(await code(devices.remove(OLD, req(OWNER)))).toBe('409:F-ERR-DEVICE-OPEN-EVENT');
    expect(await code(devices.remove(OLD, req(SUP)))).toBe('409:F-ERR-DEVICE-OPEN-EVENT');
    const ble2 = (await bridged.register(phone, { model: 'BLE_PENDANT', addressHash: 'c'.repeat(64) })).view.deviceId;
    expect(await code(bridged.unbridge(phone, ble2))).toBe('409:F-ERR-DEVICE-OPEN-EVENT');
    await h.pg.exec(`UPDATE event.event SET state = 'CLOSED'`);
    expect(await code(devices.remove(OLD, req(OWNER)))).toBe('ok');
  });
});

describe('hukuk-11: yaşlının konum kararı', () => {
  it('kapatınca aile konumu görmez ve bir kez bildirilir; açınca yalnız aile ayarı belirler', async () => {
    await pair(OLD);
    await h.pg.query('UPDATE profile.protected_person SET location_sharing = true WHERE id = $1', [PERSON]);
    await h.pg.query(
      `INSERT INTO signal.signal (time, device_id, protected_person_id, kind, payload, idempotency_key)
       VALUES (now(), $1, $2, 'LOCATION', '{"location":{"lat":41,"lng":29}}', 'loc-key-1')`,
      [OLD, PERSON],
    );
    const ctl = new LocationSharingController(lifecycle);
    const r = { headers: {}, device: { deviceId: OLD, protectedPersonId: PERSON, kind: 'ANDROID_PHONE' } } as never;
    expect(await protection.locationOf(PERSON)).toMatchObject({ lat: 41 });
    await ctl.set(OLD, r, { enabled: false });
    await ctl.set(OLD, r, { enabled: false });
    expect(await protection.locationOf(PERSON)).toBeNull();
    const shown = async () => (await enrollment.config((r as { device: DevicePrincipal }).device)).body.locationSharing;
    expect(await shown()).toEqual({ familyCanSee: false, elderOptedOut: true });
    expect(await protection.locationHiddenBy(PERSON)).toBe('ELDER');
    expect(await notices()).toEqual([{ code: 'F-LOC-OFF', vars: null }]);
    await ctl.set(OLD, r, { enabled: true });
    expect(await protection.locationOf(PERSON)).toMatchObject({ lat: 41 });
    expect(await shown()).toEqual({ familyCanSee: true, elderOptedOut: false });
    expect(await protection.locationHiddenBy(PERSON)).toBeNull();
    await h.pg.query('UPDATE profile.protected_person SET location_sharing = false WHERE id = $1', [PERSON]);
    expect(await protection.locationOf(PERSON)).toBeNull(); // yaşlının izni ailenin ayarını açmaz
    expect(await shown()).toEqual({ familyCanSee: false, elderOptedOut: false }); // telefonda "Aç" gösterilmez
    expect(await protection.locationHiddenBy(PERSON)).toBe('FAMILY');
    expect(await notices()).toHaveLength(1);
    expect(await code(ctl.set(NEW, r, { enabled: true }))).toBe('403:P-ERR-OTHER-DEVICE');
  });
});

describe('E4: Galaxy Watch düşme algılama onayı', () => {
  const W = D(5);
  const beat = (at: Date) =>
    h.signals.accept([
      sig('HEARTBEAT', {
        deviceId: W,
        protectedPersonId: PERSON,
        occurredAt: at.toISOString(),
        device: { onWrist: true, batteryPct: 90, connectivity: 'LTE' },
        payload: { health: { fall: 'registered', missingPerms: [], freeMb: 900 } },
      }),
    ]);

  it('registered gelse de onaya kadar BASIC ve fallConfirmed=false; onay kapsamayı hemen FULL yapar', async () => {
    h.events();
    await h.pg.query(
      `INSERT INTO event.threshold (protected_person_id, sleep_start, sleep_end) VALUES ($1, '00:00', '00:00')`,
      [PERSON],
    );
    await pair(W, 'WEAROS_WATCH', new Date(), 'SM-L305F');
    await beat(new Date());
    await h.worker().drain();
    const card = async () => (await persons.devices(PERSON, req(OWNER)))[0]!;
    expect(await card()).toMatchObject({ fallConfirmed: false, health: { fall: 'registered' } });
    expect((await persons.coverage(PERSON, req(OWNER))).level).toBe('BASIC');
    expect(await code(owner.fallConfirm(PERSON, W, req(MEMBER)))).toBe('403:F-MEMBER-OWNER-ONLY');
    expect(await code(owner.fallConfirm(PERSON, W, req(SUP)))).toBe('403:A-ERR-FORBIDDEN');
    expect(await code(owner.fallConfirm(PERSON, D(98), req(OWNER)))).toBe('404:F-ERR-DEVICE-NOT-FOUND');
    expect(await owner.fallConfirm(PERSON, W, req(OWNER))).toMatchObject({ id: W, fallConfirmed: true });
    expect((await persons.coverage(PERSON, req(OWNER))).level).toBe('FULL');
    await beat(new Date()); // sonraki sinyal onayı silmez
    await h.worker().drain();
    expect((await persons.coverage(PERSON, req(OWNER))).level).toBe('FULL');
    expect(await h.rows('SELECT fall_confirmed_by FROM device.device WHERE id = $1', [W])).toEqual([
      { fall_confirmed_by: 'fam-owner' },
    ]);
  });

  it('onaysız saatten gelen düşme sinyali yine alınır (olay kaybı yok)', async () => {
    await pair(W, 'WEAROS_WATCH', new Date(), 'Galaxy Watch7');
    const fall = sig('FALL', { deviceId: W, protectedPersonId: PERSON }) as unknown as Signal;
    expect(await h.signals.accept([fall])).toMatchObject({ accepted: 1, rejected: [] });
  });
});
