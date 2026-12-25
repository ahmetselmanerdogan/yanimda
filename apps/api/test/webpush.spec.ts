import type { SupervisorAlert } from '@yanimda/contracts';
import { t } from '@yanimda/messages';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { type PushSender, WebPushService } from '../src/modules/webpush/webpush.service';
import { createHarness, type Harness } from './support/harness';

/** Personel web push: abonelik, amir uyarısı yalnız SUPERVISOR'a, yükte PII yok, 410 aboneliği siler. */
let h: Harness;
let sent: { endpoint: string; payload: string }[];
let fail: Record<string, number>;
let push: WebPushService;
beforeAll(async () => {
  h = await createHarness();
});
beforeEach(async () => {
  await h.reset();
  sent = [];
  fail = {};
  const sender: PushSender & { publicKey: string } = {
    publicKey: 'BPub',
    send: async (sub, payload) => {
      if (fail[sub.endpoint]) throw Object.assign(new Error('x'), { statusCode: fail[sub.endpoint] });
      sent.push({ endpoint: sub.endpoint, payload });
    },
  };
  push = new WebPushService(h.db, sender);
});
afterAll(async () => {
  await h.close();
});
const keys = { p256dh: 'p', auth: 'a' };
const alert: SupervisorAlert = {
  code: 'O-DISPATCH-NO-ARRIVAL',
  eventId: '0190a0b0-0000-7000-8000-0000000000e1',
  eventType: 'SOS',
  at: new Date().toISOString(),
};

describe('web push', () => {
  it('amir uyarısı yalnız SUPERVISOR aboneliğine; yük katalog metni, kişi adı yok; acil işaretli', async () => {
    await push.register('sup-1', ['SUPERVISOR'], { endpoint: 'https://push.example/s1', keys });
    await push.register('op-1', ['OPERATOR'], { endpoint: 'https://push.example/o1', keys });
    expect(await push.onAlert(alert)).toBe(1);
    expect(sent.map((s) => s.endpoint)).toEqual(['https://push.example/s1']);
    const p = JSON.parse(sent[0]!.payload) as { body: string; urgent: boolean; url: string };
    expect(p).toMatchObject({ urgent: true, url: `/konsol?event=${alert.eventId}` });
    expect(p.body).toContain('SOS');
  });

  it('T-104: güvenlik ağı uyarıları acil; olaysız ya da ortak uyarısı amir panosunu açar', async () => {
    await push.register('sup-1', ['SUPERVISOR'], { endpoint: 'https://push.example/s1', keys });
    const last = () => JSON.parse(sent.at(-1)!.payload) as { urgent: boolean; url: string; body: string };
    for (const code of ['O-P1-UNCLAIMED', 'O-112-DEADLINE', 'O-FIRST-CALL-LATE', 'O-EMERGENCY-NO-112']) {
      await push.onAlert({ ...alert, code });
      expect(last()).toMatchObject({ urgent: true, url: `/konsol?event=${alert.eventId}` });
      expect(last().body).not.toContain('{');
    }
    await push.onAlert({ ...alert, code: 'O-NO-OPERATOR', eventId: null, eventType: 'SYSTEM' });
    expect(last()).toMatchObject({ urgent: true, url: '/supervisor', body: 'Müsait operatör yok.' });
    await push.onAlert({ ...alert, code: 'O-OEM-LATENCY', eventId: 'partner:acme', eventType: 'PARTNER' });
    expect(last()).toMatchObject({ urgent: false, url: '/supervisor' });
    await push.onAlert({ ...alert, code: 'O-WELLNESS-MISSED' });
    expect(last().url).toBe('/yonetim');
  });

  it('acil uyarının yinelemesi yeni bildirimdir (sessizce değişmez); tekrar teslim aynı etiket; acil olmayan sabit', async () => {
    await push.register('sup-1', ['SUPERVISOR'], { endpoint: 'https://push.example/s1', keys });
    const tag = async (a: Partial<SupervisorAlert>) => {
      await push.onAlert({ ...alert, ...a });
      return (JSON.parse(sent.at(-1)!.payload) as { tag: string }).tag;
    };
    const at = (s: number) => new Date(Date.UTC(2026, 11, 1, 2, 0, s)).toISOString();
    const first = await tag({ code: 'O-P1-UNCLAIMED', at: at(0) });
    expect(await tag({ code: 'O-P1-UNCLAIMED', at: at(60) })).not.toBe(first);
    expect(await tag({ code: 'O-P1-UNCLAIMED', at: at(0) })).toBe(first);
    const quiet = await tag({ code: 'O-ASSIGN-MISSED', at: at(0) });
    expect(await tag({ code: 'O-ASSIGN-MISSED', at: at(20) })).toBe(quiet);
    // Olaysız uyarı: başka kişinin kaçan araması öncekini silmez.
    const missed = await tag({ code: 'O-WELLNESS-MISSED', eventId: null, at: at(0) });
    expect(await tag({ code: 'O-WELLNESS-MISSED', eventId: null, at: at(20) })).not.toBe(missed);
  });

  it('T-105: "ekip varmadı" uyarıları acil; başlık durumu ve olay türünü söyler', async () => {
    await push.register('sup-1', ['SUPERVISOR'], { endpoint: 'https://push.example/s1', keys });
    for (const code of ['O-DISPATCH-REMIND', 'O-DISPATCH-ESCALATE']) {
      await push.onAlert({ ...alert, code, eventType: 'FALL' });
      const p = JSON.parse(sent.at(-1)!.payload) as { title: string; body: string; urgent: boolean };
      expect(p).toMatchObject({ title: '112 süreci: Varış gecikti (Düşme)', urgent: true });
      expect(p.body).toBe(t(code, 'tr', { type: 'Düşme' }));
      expect(p.body).toMatch(/^112 ekibi .*\(Düşme\)\./);
    }
    await push.onAlert({ ...alert, code: 'O-DISPATCH-OPEN' });
    expect(JSON.parse(sent.at(-1)!.payload)).toMatchObject({ title: t('O-UI-SUP-TITLE'), urgent: false });
  });

  it('410 dönen abonelik silinir; geçersiz endpoint 400; bırakma', async () => {
    await push.register('sup-1', ['SUPERVISOR'], { endpoint: 'https://push.example/gone', keys });
    fail['https://push.example/gone'] = 410;
    expect(await push.onAlert(alert)).toBe(0);
    expect(await h.rows('SELECT 1 FROM identity.web_push_subscription')).toEqual([]);
    await expect(push.register('sup-1', ['SUPERVISOR'], { endpoint: 'http://x', keys })).rejects.toMatchObject({
      status: 400,
    });
    await push.register('sup-1', ['SUPERVISOR'], { endpoint: 'https://push.example/s2', keys });
    await push.unregister('sup-1', 'https://push.example/s2');
    expect(await h.rows('SELECT 1 FROM identity.web_push_subscription')).toEqual([]);
  });

  it('VAPID yoksa kapalı: gönderim yok', async () => {
    const off = new WebPushService(h.db, null);
    expect(off.enabled).toBe(false);
    expect(await off.onAlert(alert)).toBe(0);
  });
});
