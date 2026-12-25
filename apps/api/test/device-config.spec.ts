import { catalogs } from '@yanimda/messages';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { type DevicePrincipal, EnrollmentService, operatorInfo } from '../src/modules/device/enrollment.service';
import { ProtectionService } from '../src/modules/event/protection.service';
import { loadRulePack, type RulePack, staticRules } from '../src/modules/event/rules.loader';
import { createHarness, type Harness } from './support/harness';

/** T-103 cihaz yapılandırması ekleri (plan S1): sesli yedek numaralar, canlılık, toplama, konum paylaşımı, bayraklar. */
const SECRET = 'test-secret-0123456789abcdef0123456789';
const PERSON = '00000000-0000-0000-0000-0000000000a1';
const DEV = '7c1e3f4a-2b5d-4e6f-8a9b-0c1d2e3f4a5b';
const phone: DevicePrincipal = { deviceId: DEV, protectedPersonId: PERSON, kind: 'ANDROID_PHONE' };
const watch: DevicePrincipal = { ...phone, kind: 'WEAROS_WATCH' };

let h: Harness;
const service = (pack: RulePack = loadRulePack()) =>
  new EnrollmentService(h.db, h.redis as never, new ProtectionService(h.db, h.outbox), staticRules(pack), SECRET);
const prev = { ...process.env };

beforeAll(async () => {
  h = await createHarness();
});
beforeEach(async () => {
  await h.reset();
  await h.pg.exec(`INSERT INTO profile.protected_person (id, display_name) VALUES ('${PERSON}', 'A')`);
  delete process.env.CPAAS_INBOUND_NUMBER;
  delete process.env.CPAAS_BACKUP_NUMBER;
});
afterEach(() => {
  process.env = { ...prev };
});
afterAll(async () => {
  await h.close();
});

describe('GET /devices/{id}/config — T-103 alanları', () => {
  it('emergency: numaralar ortamdan E.164; tanımsız veya bozuksa null; 112 ve süre kural paketinden', async () => {
    expect((await service().config(watch)).body.emergency).toEqual({
      serviceNumber: null,
      backupNumber: null,
      publicNumber: '112',
      afterSec: 20,
    });
    process.env.CPAAS_INBOUND_NUMBER = '0850 111 22 33';
    process.env.CPAAS_BACKUP_NUMBER = 'bozuk';
    const pack = loadRulePack();
    pack.ladder = { ...pack.ladder, deviceFallbackCallSec: 30 };
    expect((await service(pack).config(phone)).body.emergency).toEqual({
      serviceNumber: '+908501112233',
      backupNumber: null,
      publicNumber: '112',
      afterSec: 30,
    });
  });

  it('numara değişince ETag değişir', async () => {
    const a = await service().config(watch);
    process.env.CPAAS_INBOUND_NUMBER = '+908501112233';
    const b = await service().config(watch);
    process.env.CPAAS_BACKUP_NUMBER = '+908502223344';
    const c = await service().config(watch);
    expect(new Set([a.etag, b.etag, c.etag]).size).toBe(3);
    expect((await service().config(watch)).etag).toBe(c.etag);
  });

  it('heartbeat kural paketinden; paket vermezse 300 / 300', async () => {
    expect((await service().config(watch)).body.heartbeat).toEqual({ everySec: 300, maxHoldSec: 300 });
    const pack = loadRulePack();
    pack.coverage = { onlineMin: { A: 15, B: 30 }, heartbeat: { everySec: 240, maxHoldSec: 120 } };
    expect((await service(pack).config(watch)).body.heartbeat).toEqual({ everySec: 240, maxHoldSec: 120 });
    pack.coverage = { onlineMin: { A: 15, B: 30 } }; // eski paket
    expect((await service(pack).config(watch)).body.heartbeat).toEqual({ everySec: 300, maxHoldSec: 300 });
  });

  it('collect: koruma açıkken hepsi true; abonelik askıda / iptal iken üçü false', async () => {
    const on = { location: true, health: true, passive: true };
    const off = { location: false, health: false, passive: false };
    expect((await service().config(phone)).body.collect).toEqual(on); // abonelik dışı kişi
    await h.pg.exec(`INSERT INTO profile.subscription (id, protected_person_id, plan, status, started_at)
      VALUES (gen_random_uuid(), '${PERSON}', 'MONTHLY', 'ACTIVE', now())`);
    expect((await service().config(phone)).body.collect).toEqual(on);
    await h.pg.exec(
      `UPDATE profile.subscription SET status = 'PAST_DUE', past_due_since = now() - interval '9 days', grace_until = now() - interval '2 days'`,
    );
    const { body } = await service().config(phone);
    expect(body.subscription.protectionActive).toBe(false);
    expect(body.collect).toEqual(off);
  });

  it('collect.health: kişinin son sağlık cevabı "hayır" ise kapalı; öbür veriler ve sonraki "evet" etkilenmez', async () => {
    const collect = async () => (await service().config(watch)).body.collect;
    const say = (accepted: boolean, ago: string) =>
      h.pg.query(
        `INSERT INTO profile.consent (id, person_id, subject_kind, subject_id, purpose, text_version, text_hash, accepted, channel, at)
         VALUES (gen_random_uuid(), $1, 'ELDER', $2, 'HEALTH', 'v1', repeat('a', 64), $3, 'DEVICE', now() - $4::interval)`,
        [PERSON, phone.deviceId, accepted, ago],
      );
    await say(true, '2 days');
    expect(await collect()).toEqual({ location: true, health: true, passive: true });
    await say(false, '1 day'); // telefonda verilen cevap saat için de geçerli
    expect(await collect()).toEqual({ location: true, health: false, passive: true });
    await say(true, '1 hour');
    expect((await collect()).health).toBe(true);
  });

  it('locationSharing: aile ayarı ve yaşlının kararı birlikte; yeni kişide kapalı', async () => {
    const see = async () => (await service().config(phone)).body.locationSharing.familyCanSee;
    expect(await see()).toBe(false); // 0041: varsayılan kapalı
    await h.pg.exec(`UPDATE profile.protected_person SET location_sharing = true`);
    expect(await see()).toBe(true);
    await h.pg.exec(`UPDATE profile.protected_person SET elder_location_optout = true`);
    expect(await see()).toBe(false);
  });

  it('flags.hearingImpaired profildeki işitme / konuşma güçlüğü', async () => {
    expect((await service().config(watch)).body.flags).toEqual({ hearingImpaired: false });
    await h.pg.exec(`UPDATE profile.protected_person SET hearing_speech_impaired = true`);
    expect((await service().config(watch)).body.flags).toEqual({ hearingImpaired: true });
  });

  it('üretimde `dev: true` işaretli metin cihaza gitmez; geliştirmede gider', async () => {
    const cat = catalogs.tr as Record<string, { channel: string; text: string; dev?: boolean }>;
    cat['W-ZZ-DEV'] = { channel: 'watch', text: 'x', dev: true };
    try {
      process.env.NODE_ENV = 'production';
      const prod = (await service().config(watch)).body.messages;
      expect(prod['W-ZZ-DEV']).toBeUndefined();
      expect(prod['W-SOS-1']).toBeDefined();
      process.env.NODE_ENV = 'development';
      expect((await service().config(watch)).body.messages['W-ZZ-DEV']).toEqual({ text: 'x' });
    } finally {
      delete cat['W-ZZ-DEV'];
    }
  });
});

describe('operatorInfo', () => {
  it('merkez ve yedek numara arayan listesinde (geri arama tanınsın), tekil', () => {
    expect(
      operatorInfo({
        OPERATOR_CALLER_IDS: '+902120000000',
        CPAAS_AGENT_NUMBER: '+902120000000',
        CPAAS_INBOUND_NUMBER: '0850 111 22 33',
        CPAAS_BACKUP_NUMBER: '+908502223344',
      }).callerIds,
    ).toEqual(['+902120000000', '+908501112233', '+908502223344']);
  });
});
