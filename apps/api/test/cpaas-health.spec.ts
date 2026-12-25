import { NestFactory } from '@nestjs/core';
import { t } from '@yanimda/messages';
import { Registry } from 'prom-client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { AppModule } from '../src/app.module';
import { cpaasUp, registerAlarmMetrics } from '../src/common/alarm-metrics';
import {
  CPAAS_HEALTH,
  type CpaasHealth,
  CpaasHealthService,
  type CpaasProbe,
  probeFromEnv,
} from '../src/modules/telephony/cpaas-health.service';
import { FakeProvider } from '../src/modules/telephony/fake-cpaas';
import { InboundService } from '../src/modules/telephony/inbound.service';
import { OpsService } from '../src/modules/telephony/ops.service';
import { ProviderChain } from '../src/modules/telephony/provider-chain';
import { providerChainFromEnv } from '../src/modules/telephony/telephony.module';
import { CPAAS } from '../src/modules/telephony/telephony.service';
import { createHarness, type Harness } from './support/harness';

/** T-102 (sistem-10): telefon sağlayıcısının sağlığı, yedek sağlayıcı, modül bağlantısı. Gerçek servise istek yok. */
let h: Harness;
beforeAll(async () => {
  h = await createHarness();
});
beforeEach(() => h.reset());
afterEach(() => void vi.unstubAllEnvs());
afterAll(() => h.close());

const gauge = async () => (await cpaasUp.get()).values[0]!.value;
const alerts = () =>
  h.rows<{ event_id: string; event_type: string }>(
    "SELECT event_id, event_type FROM event.supervisor_alert WHERE code = 'O-CPAAS-DOWN'",
  );

describe('sağlayıcı yoklaması', () => {
  const at = (min: number) => new Date(Date.UTC(2026, 11, 25, 10, 0) + min * 60_000);
  const make = (probe: CpaasProbe | null) => new CpaasHealthService(h.db, h.outbox, { probe, everyMs: 0 });

  it('tek hata uyarı üretmez; ikincide "down", gösterge 0, amire bir uyarı; düzelince "up", yeni kesintide yeni uyarı', async () => {
    let ok = true;
    const s = make(async () => {
      if (!ok) throw new Error('HTTP 503');
    });
    expect(s.status()).toBe('unknown');
    expect(await s.check(at(0))).toBe('up');
    expect(await gauge()).toBe(1);
    ok = false;
    expect(await s.check(at(1))).toBe('up');
    expect(await alerts()).toEqual([]);
    expect(await s.check(at(2))).toBe('down');
    expect(s.status()).toBe('down');
    expect(await gauge()).toBe(0);
    for (const m of [3, 4, 30]) await s.check(at(m));
    expect(await alerts()).toEqual([{ event_id: 'partner:cpaas', event_type: 'PARTNER' }]);
    await s.check(at(63)); // kesinti sürüyor: saatte bir yinelenir
    expect(await alerts()).toHaveLength(2);
    ok = true;
    expect(await s.check(at(64))).toBe('up');
    ok = false;
    await s.check(at(80));
    await s.check(at(81));
    expect(await alerts()).toHaveLength(3);
    expect(t('O-CPAAS-DOWN')).toBe('Telefon sistemi çalışmıyor. Masa hattından arayın.');
  });

  it('iki API sunucusu aynı kesintide tek uyarı yazar; uyarı yazılamazsa sonraki turda yeniden denenir', async () => {
    const down: CpaasProbe = async () => {
      throw new Error('ECONNREFUSED');
    };
    const [a, b] = [make(down), make(down)];
    for (const s of [a, b]) for (const m of [1, 2]) await s.check(at(m));
    expect(await alerts()).toHaveLength(1);

    await h.reset();
    const c = make(down);
    const spy = vi.spyOn(h.outbox, 'publish').mockRejectedValueOnce(new Error('veritabanı'));
    await c.check(at(1));
    expect(await c.check(at(2))).toBe('down');
    expect(await alerts()).toEqual([]);
    spy.mockRestore();
    await c.check(at(3));
    expect(await alerts()).toHaveLength(1);
  });

  it('sağlayıcı kapalıysa bilinmiyor; sahte sağlayıcı hep çalışır', async () => {
    expect(probeFromEnv({ CPAAS_PROVIDER: 'off' })).toBeNull();
    expect(probeFromEnv({ NODE_ENV: 'production' })).toBeNull();
    expect(await make(null).check()).toBe('unknown');
    expect(await make(probeFromEnv({ CPAAS_PROVIDER: 'fake' })).check()).toBe('up');
  });

  it('Twilio: hesap kaydı okunur (arama yok); erişim hatası ve askıdaki hesap "çalışmıyor" sayılır', async () => {
    const env = {
      CPAAS_PROVIDER: 'twilio',
      TWILIO_ACCOUNT_SID: 'ACtest',
      TWILIO_AUTH_TOKEN: 'test-token',
      TWILIO_FROM_NUMBER: '+908500000001',
    };
    const http = vi.fn<typeof fetch>();
    const probe = probeFromEnv(env, http)!;
    http.mockResolvedValueOnce(Response.json({ status: 'active' }));
    await expect(probe()).resolves.toBeUndefined();
    const [url, init] = http.mock.calls[0]!;
    expect(url).toBe('https://api.twilio.com/2010-04-01/Accounts/ACtest.json');
    expect(init?.method ?? 'GET').toBe('GET');
    http.mockResolvedValueOnce(Response.json({ status: 'suspended' }));
    await expect(probe()).rejects.toThrow('hesap etkin değil');
    http.mockResolvedValueOnce(new Response('', { status: 401 }));
    await expect(probe()).rejects.toThrow('HTTP 401');
  });

  it('metrikler kayıt defterine bir kez eklenir', async () => {
    const r = new Registry();
    registerAlarmMetrics(r);
    registerAlarmMetrics(r);
    const text = await r.metrics();
    for (const n of ['yanimda_cpaas_up', 'yanimda_signal_side_effect_errors_total', 'yanimda_alarm_dlq_total'])
      expect(text).toContain(`# HELP ${n} `);
  });
});

describe('yedek sağlayıcı (CPAAS_PROVIDER_FALLBACK)', () => {
  it('SMS ve sesli bildirim birincil hata verince ikincilden gider; birincil çalışırken ikincil kullanılmaz', async () => {
    const [a, b] = [new FakeProvider({ stepMs: 1 }), new FakeProvider({ stepMs: 1 })];
    const chain = new ProviderChain(a, b);
    await chain.sendSms('+905550000001', 'x');
    expect([a.sms.length, b.sms.length]).toEqual([1, 0]);
    vi.spyOn(a, 'sendSms').mockRejectedValue(new Error('HTTP 503'));
    vi.spyOn(a, 'ttsCall').mockRejectedValue(new Error('HTTP 503'));
    const tts = vi.spyOn(b, 'ttsCall');
    await expect(chain.sendSms('+905550000001', 'y', 'https://cb')).resolves.toHaveProperty('providerId');
    expect(b.sms).toEqual([{ to: '+905550000001', body: 'y' }]);
    // Durum webhook'u ve tuş onayı da taşınır: yoksa açılan arama "ulaşmadı" sayılır (T-106).
    const opts = { statusUrl: 'https://cb/voice', ask: { prompt: '1', url: 'https://cb/key' } };
    await expect(chain.ttsCall('+905550000001', 'z', opts)).resolves.toHaveProperty('providerCallId');
    expect(tts).toHaveBeenCalledWith('+905550000001', 'z', opts);
  });

  it('ikisi de başarısızsa birincilin hatası; operatör araması yalnız birincilden; imza ikisiyle de geçerli', async () => {
    const [a, b] = [new FakeProvider({ stepMs: 1 }), new FakeProvider({ stepMs: 1 })];
    const chain = new ProviderChain(a, b);
    vi.spyOn(a, 'sendSms').mockRejectedValue(new Error('birincil'));
    vi.spyOn(b, 'sendSms').mockRejectedValue(new Error('ikincil'));
    await expect(chain.sendSms('+905550000001', 'x')).rejects.toThrow('birincil');
    vi.spyOn(a, 'call').mockRejectedValue(new Error('birincil'));
    const call = vi.spyOn(b, 'call');
    await expect(chain.call({} as never)).rejects.toThrow('birincil');
    expect(call).not.toHaveBeenCalled();
    vi.spyOn(a, 'verify').mockReturnValue(false);
    vi.spyOn(b, 'verify').mockReturnValue(true);
    expect(chain.verify('u', {}, 's')).toBe(true);
    expect(chain.name).toBe('fake');
  });

  it('ortamdan: boşsa zincir yok; birincille aynıysa ya da bilinmiyorsa açılışta hata; üretimde sahte yedek yok', () => {
    const twilio = {
      CPAAS_PROVIDER: 'twilio',
      TWILIO_ACCOUNT_SID: 'ACtest',
      TWILIO_AUTH_TOKEN: 'test-token',
      TWILIO_FROM_NUMBER: '+908500000001',
    };
    expect(providerChainFromEnv({ CPAAS_PROVIDER: 'fake' })).toBeInstanceOf(FakeProvider);
    expect(providerChainFromEnv({ CPAAS_PROVIDER: 'off', CPAAS_PROVIDER_FALLBACK: 'fake' })).toBeNull();
    const c = providerChainFromEnv({ ...twilio, CPAAS_PROVIDER_FALLBACK: 'fake' });
    expect(c).toBeInstanceOf(ProviderChain);
    expect(c!.name).toBe('twilio');
    expect(() => providerChainFromEnv({ ...twilio, CPAAS_PROVIDER_FALLBACK: 'twilio' })).toThrow('aynı olamaz');
    expect(() => providerChainFromEnv({ ...twilio, CPAAS_PROVIDER_FALLBACK: 'yok' })).toThrow('Bilinmeyen');
    const s3 = { S3_ENDPOINT: 'https://s3.test', S3_BUCKET: 'b', S3_ACCESS_KEY: 'k', S3_SECRET_KEY: 's' };
    expect(() =>
      providerChainFromEnv({ ...twilio, ...s3, NODE_ENV: 'production', CPAAS_PROVIDER_FALLBACK: 'fake' }),
    ).toThrow();
  });
});

describe('modül bağlantısı', () => {
  it('uygulama modülleri çözülür; CPAAS_HEALTH her modülden okunur (bağlantı kurulmaz)', async () => {
    vi.stubEnv('DATABASE_URL', 'postgres://test:test@127.0.0.1:9/test');
    vi.stubEnv('REDIS_URL', 'redis://127.0.0.1:9');
    vi.stubEnv('DB_MIGRATE_ON_START', 'false');
    // create() yalnız bağımlılıkları kurar; init (zamanlayıcı, yoklama, abonelik) çalışmaz.
    const app = await NestFactory.create(AppModule, { logger: false, abortOnError: false });
    expect(app.get(OpsService, { strict: false })).toBeInstanceOf(OpsService);
    const inbound = app.get(InboundService, { strict: false }) as unknown as Record<string, unknown>;
    for (const dep of ['events', 'chain', 'cipher', 'provider']) expect(inbound[dep]).toBeTruthy();
    expect(app.get(CPAAS, { strict: false })).toBeInstanceOf(FakeProvider);
    expect(app.get<CpaasHealth>(CPAAS_HEALTH, { strict: false }).status()).toBe('unknown');
  });
});
