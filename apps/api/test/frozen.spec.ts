import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { FieldCipher } from '../src/common/field-cipher';
import { InMemoryTimers } from '../src/common/timers/memory-timers';
import { AdminService } from '../src/modules/admin/admin.service';
import { defaultRegistry, DeviceService } from '../src/modules/device/device.service';
import { RecordingPush } from '../src/modules/device/push.port';
import type { EventService } from '../src/modules/event/event.service';
import { RecordingPartnerGateway } from '../src/modules/partner/partner.types';
import { PartnerHealthService } from '../src/modules/partner/partner-health.service';
import { PendantMaintenanceService } from '../src/modules/partner/pendant-maintenance.service';
import { VendorLinkService } from '../src/modules/partner/vendor-link.service';
import type { Actor } from '../src/modules/profile/contacts';
import { ProfileService } from '../src/modules/profile/profile.service';
import { WellnessService } from '../src/modules/wellness/wellness.service';
import { createHarness, type Harness } from './support/harness';

/** Dondurulmuş modüller (src/common/frozen.ts): bayrak yokken düzenli arama ve üretici ortaklığı çalışmaz. */
const OWNER: Actor = { kind: 'FAMILY', id: 'fam-owner' };
const code = (p: Promise<unknown>) =>
  p.then(
    () => 'ok',
    (e: { status?: number; response?: { code?: string } }) => `${e.status} ${e.response?.code}`,
  );

let h: Harness;
let events: EventService;
let profile: ProfileService;
const cipher = new FieldCipher(`k1:${Buffer.alloc(32, 7).toString('base64')}`);
beforeAll(async () => {
  h = await createHarness();
});
beforeEach(async () => {
  await h.reset();
  events = h.events(new InMemoryTimers());
  profile = new ProfileService(h.db, cipher, undefined, null);
  vi.stubEnv('WELLNESS_ENABLED', '');
  vi.stubEnv('PARTNER_ENABLED', '');
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});
afterAll(async () => {
  await h.close();
});
const person = async () => (await profile.create(OWNER, { displayName: 'Ayşe Y.', timezone: 'Europe/Istanbul' })).id;

describe('düzenli arama dondurulmuş', () => {
  it('plan açılamaz (409); var olan plan kapatılabilir, sıradaki zaman göstermez ve açılışta sayılır', async () => {
    const id = await person();
    const w = new WellnessService(h.db, h.outbox, events, profile);
    expect(await code(w.setPlan(OWNER, id, { frequency: 'DAILY' }))).toBe('409 A-ERR-WELLNESS-OFF');
    expect(await code(w.setPlan(OWNER, id, { enabled: true }))).toBe('409 A-ERR-WELLNESS-OFF');
    expect(await w.plan(OWNER, id)).toBeNull();

    vi.stubEnv('WELLNESS_ENABLED', 'true');
    expect((await w.setPlan(OWNER, id, { frequency: 'DAILY' })).nextDueAt).not.toBeNull();
    vi.stubEnv('WELLNESS_ENABLED', '');
    expect(await w.plan(OWNER, id)).toMatchObject({ enabled: true, nextDueAt: null });
    expect(await w.warnFrozenPlans()).toBe(1);
    expect(await w.setPlan(OWNER, id, { enabled: false })).toMatchObject({ enabled: false, nextDueAt: null });
    expect(await w.warnFrozenPlans()).toBe(0);
  });

  it.each([
    ['', 0],
    ['true', 1],
  ])('WELLNESS_ENABLED=%j: tarama %i kez başlar', async (v, n) => {
    vi.stubEnv('WELLNESS_ENABLED', v);
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const w = new WellnessService(h.db, h.outbox, events, profile);
    const sweep = vi.spyOn(w, 'sweep').mockResolvedValue(0);
    w.onModuleInit();
    vi.advanceTimersByTime(60_000);
    expect(sweep).toHaveBeenCalledTimes(n);
    w.onModuleDestroy();
  });

  it('yönetim paneli bayrağı bildirir', async () => {
    const admin = new AdminService(h.db);
    expect((await admin.analytics(7)).wellness).toMatchObject({ enabled: false, planned: 0 });
    expect((await admin.health()).wellness).toEqual({ enabled: false, missed24h: 0 });
    vi.stubEnv('WELLNESS_ENABLED', 'true');
    expect((await admin.health()).wellness.enabled).toBe(true);
  });
});

describe('üretici ortaklığı dondurulmuş', () => {
  it('cihaz bağlanamaz (404), ortak listesi boş, gecikme taraması başlamaz', async () => {
    const devices = new DeviceService(h.db, defaultRegistry(new RecordingPush(), new RecordingPartnerGateway()));
    const links = new VendorLinkService(h.db, h.outbox, devices, cipher);
    const body = {
      protectedPersonId: await person(),
      partner: 'FAKE_PENDANT',
      model: 'FAKE_PENDANT_CELL',
      vendorDeviceId: 'FP-1',
    };
    expect(await code(links.create(body, 'amir'))).toBe('404 O-ERR-PARTNER-NOT-FOUND');

    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const health = new PartnerHealthService(h.db, h.outbox, devices);
    const sweep = vi.spyOn(health, 'sweep').mockResolvedValue([]);
    health.onModuleInit();
    vi.advanceTimersByTime(60_000);
    expect(sweep).not.toHaveBeenCalled();
    health.onModuleDestroy();
    expect(await health.list()).toEqual([]);
    expect(await health.warnFrozenLinks()).toBe(0);

    // Önceden bağlanmış cihaz varsa açılışta sayılır.
    vi.stubEnv('PARTNER_ENABLED', 'true');
    await links.create(body, 'amir');
    vi.stubEnv('PARTNER_ENABLED', '');
    expect(await health.warnFrozenLinks()).toBe(1);
  });

  it('Bluetooth kolyenin pili yine iş emri açar (ortaklığa bağlı değil)', async () => {
    const id = await person();
    const deviceId = '00000000-0000-4000-8000-0000000000b1';
    await h.pg.query(
      `INSERT INTO device.device (id, protected_person_id, kind, category, tier, model_id)
       VALUES ($1, $2, 'BLE_PENDANT', 'PENDANT', 'A', 'BLE_PENDANT')`,
      [deviceId, id],
    );
    const m = new PendantMaintenanceService(h.db, h.outbox);
    await m.onSignal({
      kind: 'BATTERY',
      value: 5,
      deviceId,
      protectedPersonId: id,
      occurredAt: new Date().toISOString(),
      source: { category: 'PENDANT', tier: 'A', batteryLifeH: 4380 },
    } as never);
    expect(await m.list({ status: 'OPEN' })).toHaveLength(1);
  });
});
