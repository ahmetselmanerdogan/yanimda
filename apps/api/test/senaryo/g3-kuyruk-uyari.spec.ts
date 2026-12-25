import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { bus } from '../../src/common/bus';
import { FieldCipher } from '../../src/common/field-cipher';
import { RecordingPush } from '../../src/modules/device/push.port';
import type { RulePack } from '../../src/modules/event/rules.loader';
import { OncallService } from '../../src/modules/metrics/oncall.service';
import { NotifyService } from '../../src/modules/notify/notify.service';
import { FakeProvider } from '../../src/modules/telephony/fake-cpaas';
import { createHarness, type Harness } from '../support/harness';
import {
  ac,
  denetim,
  kur,
  type Kurulum,
  kuyrukGirisi,
  kuyrukta,
  operator,
  otomatikAtama,
  PACK,
  saniye,
  say,
  sonuc,
  uyarilar,
  yayin,
} from './g3-kurulum';

/** Kuyrukta bekleyen olayın uyarı merdiveni: üstlenme hedefi, 90 sn, 180 sn, 112 son sınırı. */
let h: Harness;
let k: Kurulum;
beforeAll(async () => {
  h = await createHarness();
});
beforeEach(async () => {
  await h.reset();
  await h.rows('DELETE FROM event.supervisor_flag');
  k = kur(h);
});
afterAll(async () => {
  await h.close();
});

/** Her iki tarama da verilen ana kadar `adim` saniyede bir çalışır. */
async function tara(t0: Date, bitisSn: number, adim = 5) {
  for (let s = 0; s <= bitisSn; s += adim) {
    await k.alerts.sweep(saniye(t0, s));
    await k.ladder.sweep(saniye(t0, s));
  }
}

describe('üstlenme hedefi (O-QUEUE-UNCLAIMED)', () => {
  it.each([
    [1, 'SOS', 10],
    [2, 'INACTIVITY', 30],
    [3, 'OFF_BODY', 120],
    [4, 'CALLBACK_REQUEST', 600],
  ])('S-B-006: P%i (%s) hedefi %i sn: bir saniye önce uyarı yok, dolunca tek uyarı', async (p, tur, hedef) => {
    const oglen = new Date(); // "saat çıkarıldı" gece bastırılır: son geçen İstanbul öğlesi
    oglen.setUTCHours(9, 0, 0, 0);
    if (oglen > new Date()) oglen.setTime(oglen.getTime() - 86_400_000);
    const id = await kuyrukta(k, tur, 'pp-1', p === 3 ? { occurredAt: oglen.toISOString() } : {});
    const ev = await k.events.get(id);
    expect([ev.state, ev.priority]).toEqual(['OPERATOR_QUEUE', p]);
    const t0 = await kuyrukGirisi(h, id);
    expect(await k.alerts.sweep(saniye(t0, hedef - 1))).toBe(0);
    expect(await k.alerts.sweep(saniye(t0, hedef + 5))).toBe(1);
    for (const s of [10, 60, 600]) await k.alerts.sweep(saniye(t0, hedef + s));
    expect(say(await uyarilar(h, id), 'O-QUEUE-UNCLAIMED')).toBe(1);
  });

  it('S-B-006: hedef dolmadan üstlenilen olayda uyarı yok', async () => {
    const id = await kuyrukta(k, 'SOS', 'pp-1');
    const t0 = await kuyrukGirisi(h, id);
    await k.chain.claim(id, 'op-1');
    await tara(t0, 40);
    expect(await uyarilar(h, id)).toEqual([]);
  });
});

describe('90 sn: O-P1-UNCLAIMED', () => {
  it.each(['SOS', 'FALL'])('S-B-007: %s 89 sn → yok, 90 sn → bir, 95 sn → yine bir', async (tur) => {
    const id = await kuyrukta(k, tur, 'pp-1');
    const t0 = await kuyrukGirisi(h, id);
    const sayi = async (s: number) => {
      await k.ladder.sweep(saniye(t0, s));
      return say(await uyarilar(h, id), 'O-P1-UNCLAIMED');
    };
    expect([await sayi(89), await sayi(90), await sayi(95)]).toEqual([0, 1, 1]);
  });

  it('S-B-007: TEST→SOS yükseltmesinde 90 sn yükseltme anından sayılır', async () => {
    const id = await kuyrukta(k, 'TEST', 'pp-1');
    await h.rows(`UPDATE event.transition SET at = at - interval '1 hour' WHERE event_id = $1`, [id]);
    expect(await ac(h, 'SOS', 'pp-1')).toBe(id);
    const ev = await k.events.get(id);
    expect(ev).toMatchObject({ type: 'SOS', priority: 1, isTest: false });
    const t0 = ev.escalatedAt!;
    await k.ladder.sweep(saniye(t0, 89));
    expect(say(await uyarilar(h, id), 'O-P1-UNCLAIMED')).toBe(0);
    await k.ladder.sweep(saniye(t0, 90));
    expect(say(await uyarilar(h, id), 'O-P1-UNCLAIMED')).toBe(1);
  });
});

describe('180 sn: aileye F-NO-OPERATOR (kurul kararıyla varsayılan açık)', () => {
  const haber = async (id: string) =>
    (await yayin(h, 'notify.requested', id)).filter((p) => p.code === 'F-NO-OPERATOR');

  it.each([
    [179, 0],
    [180, 1],
    [600, 1],
  ])('S-B-008: varsayılan paket, %i sn → %i haber', async (sn, adet) => {
    const id = await kuyrukta(k, 'SOS', 'pp-1');
    const t0 = await kuyrukGirisi(h, id);
    await tara(t0, sn, sn === 179 ? 179 : 60);
    expect(await haber(id)).toHaveLength(adet);
    expect(await denetim(h, 'ladder.no_operator_voice', id)).toHaveLength(adet);
    if (adet) expect((await haber(id))[0]).toMatchObject({ audience: 'FAMILY', protectedPersonId: 'pp-1' });
  });

  it.each([179, 180, 600])('S-B-008: bayrak kapalı, %i sn → aileye haber yok, amir uyarısı sürer', async (sn) => {
    const kapali: RulePack = {
      ...PACK,
      ladder: { ...PACK.ladder, unclaimedVoiceContact: { enabled: false, afterSec: 180, phrase: 'V-NO-OPERATOR' } },
    };
    k = kur(h, kapali);
    const id = await kuyrukta(k, 'SOS', 'pp-1');
    const t0 = await kuyrukGirisi(h, id);
    await k.ladder.sweep(saniye(t0, sn));
    expect(await haber(id)).toEqual([]);
    expect(await uyarilar(h, id)).toContain('O-P1-UNCLAIMED');
  });

  it.each([
    ['var', 1],
    ['yok', 0],
  ])('S-B-008: rehberde yakın %s → SMS ve ses satırı', async (yakin, beklenen) => {
    const PERSON = '0190b000-0000-7000-8000-00000000d3a1';
    await h.rows(`INSERT INTO profile.protected_person (id, display_name) VALUES ($1, 'Ayşe')`, [PERSON]);
    if (beklenen)
      await h.rows(
        `INSERT INTO profile.contact (id, protected_person_id, role, priority, phone_e164)
         VALUES ('0190b000-0000-7000-8000-00000000d3c1', $1, 'CONTACT', 1, '+905550000020')`,
        [PERSON],
      );
    const tel = new FakeProvider({ stepMs: 1, talkMs: 1, transport: async () => undefined });
    const bildirim = new NotifyService(h.db, new RecordingPush(), null, tel, { NOTIFY_SWEEP_MS: '0' });
    try {
      const id = await kuyrukta(k, 'SOS', PERSON);
      await h.worker().drain(); // olayın kendi bildirimleri bu testin dışında
      bildirim.subscribe(bus);
      await k.ladder.sweep(saniye(await kuyrukGirisi(h, id), 180));
      await h.worker().drain();
      await bildirim.settled();
      const satir = await h.rows<{ channel: string }>(
        `SELECT channel FROM notify.notification WHERE code = 'F-NO-OPERATOR' AND channel IN ('SMS', 'VOICE') ORDER BY channel`,
      );
      expect(satir.map((r) => r.channel)).toEqual(beklenen ? ['SMS', 'VOICE'] : []);
      // Yakın olmasa da olay sessiz kalmaz: amir çağrılmıştır.
      expect(await uyarilar(h, id)).toContain('O-P1-UNCLAIMED');
    } finally {
      await bildirim.settled();
      bildirim.onModuleDestroy();
    }
  });
});

describe('uzun bekleme', () => {
  it.each([
    [5, 4],
    [10, 9],
    [60, 59],
  ])(
    'S-B-009: P1 %i dk üstlenilmez → amir uyarısı dakikada bir yinelenir (%i kez), son dakikaya kadar susmaz',
    async (dk, enAz) => {
      const id = await kuyrukta(k, 'SOS', 'pp-1');
      const t0 = await kuyrukGirisi(h, id);
      await tara(t0, dk * 60, 10);
      const p1 = (await yayin(h, 'supervisor.alert', id)).filter((p) => p.code === 'O-P1-UNCLAIMED');
      expect(p1).toHaveLength(enAz);
      expect(new Date(p1.at(-1)!.at as string).getTime()).toBeGreaterThan(saniye(t0, dk * 60 - 60).getTime() - 1);
      const kodlar = await uyarilar(h, id);
      expect([say(kodlar, 'O-QUEUE-UNCLAIMED'), say(kodlar, 'O-112-DEADLINE')]).toEqual([1, 1]);
    },
    60_000,
  );

  it('S-B-009: hiç amir bağlı değilken uyarılar kaybolmaz: açık listede durur, "gördüm" kalıcı uyarıyı kapatmaz', async () => {
    k.alerts.subscribe(bus);
    const id = await kuyrukta(k, 'SOS', 'pp-1');
    await tara(await kuyrukGirisi(h, id), 300, 30);
    await h.worker().drain();
    const acik = (await k.alerts.list({ open: true })).filter((a) => a.eventId === id);
    expect(new Set(acik.map((a) => a.code))).toEqual(
      new Set(['O-QUEUE-UNCLAIMED', 'O-P1-UNCLAIMED', 'O-112-DEADLINE']),
    );
    const kalici = acik.find((a) => a.code === 'O-112-DEADLINE')!;
    await k.alerts.ack(kalici.id, 'amir');
    expect((await k.alerts.list({ open: true })).map((a) => a.id)).toContain(kalici.id);
  });
});

describe('nöbetçi amirin telefonu', () => {
  const sifre = new FieldCipher(`k1:${Buffer.alloc(32, 9).toString('base64')}`);
  const nobet = async (tel: string | null) => {
    const cpaas = new FakeProvider({ stepMs: 1, transport: async () => undefined });
    const n = new OncallService(h.db, cpaas, sifre);
    if (tel) await n.setPhone('amir-1', tel);
    return { n, cpaas };
  };
  const satirlar = (id: string) =>
    h.rows<{ code: string; status: string }>(
      'SELECT code, status FROM event.oncall_call WHERE event_id = $1 ORDER BY created_at',
      [id],
    );

  it('S-B-009: ilk O-P1-UNCLAIMED ve O-112-DEADLINE amirin nöbet numarasını arar; yinelenen uyarı yeniden aramaz', async () => {
    const { n, cpaas } = await nobet('+905320000001');
    const id = await kuyrukta(k, 'SOS', 'pp-1');
    const t0 = await kuyrukGirisi(h, id);
    await tara(t0, 85);
    expect(await satirlar(id)).toEqual([]);
    await tara(t0, 90, 90);
    expect(await satirlar(id)).toEqual([{ code: 'O-P1-UNCLAIMED', status: 'PENDING' }]);
    expect(await n.dial(saniye(t0, 91))).toBe(1);
    await tara(t0, 300, 30);
    expect(await n.dial(saniye(t0, 301))).toBe(1);
    expect((await satirlar(id)).map((r) => r.code)).toEqual(['O-P1-UNCLAIMED', 'O-112-DEADLINE']);
    expect((await satirlar(id)).some((r) => r.status === 'PENDING')).toBe(false);
    expect(cpaas.tts.map((c) => c.to)).toEqual(['+905320000001', '+905320000001']);
    expect(cpaas.tts[1]!.text).toContain('112');
    expect(JSON.stringify(await h.rows('SELECT data FROM audit.log'))).not.toContain('5320000001');
  });

  // Hiç nöbet numarası yoksa kimse aranmaz; arama "atlandı" diye denetime yazılır, uyarı konsolda ve listede kalır.
  // Canlı kapısı ve amir panosu numarası olan amir sayısını ayrıca gösterir (oncall.phones).
  it('S-B-009: hiç amir numarası yokken arama atlanır ve denetlenir; amir uyarıları yine yinelenir', async () => {
    const { n, cpaas } = await nobet(null);
    const id = await kuyrukta(k, 'SOS', 'pp-1');
    const t0 = await kuyrukGirisi(h, id);
    await tara(t0, 90, 90);
    expect(await n.dial(saniye(t0, 91))).toBe(0);
    expect(cpaas.tts).toEqual([]);
    expect(await satirlar(id)).toEqual([{ code: 'O-P1-UNCLAIMED', status: 'SKIPPED' }]);
    expect((await denetim(h, 'oncall.skipped', id)).map((d) => d.data)).toMatchObject([{ reason: 'NO_PHONE' }]);
    await tara(t0, 300, 30);
    expect(say(await uyarilar(h, id), 'O-P1-UNCLAIMED')).toBe(4);
  });
});

describe('kuyruğa yeniden giriş', () => {
  const dus = {
    'kilit doldu': async (id: string) => {
      await k.chain.claim(id, 'op-1');
      expect(await k.events.releaseExpiredLocks(new Date(Date.now() + 91_000))).toBe(1);
    },
    'amir geri aldı': async (id: string) => {
      await k.chain.claim(id, 'op-1');
      await k.events.unclaim(id, 'amir');
    },
  } as const;

  it.each([
    ['kilit doldu', 1],
    ['kilit doldu', 3],
    ['amir geri aldı', 1],
    ['amir geri aldı', 3],
  ] as const)('S-B-010: %s, %i kez → her girişte hemen yeni uyarı; saat ilk girişten işler', async (neden, kez) => {
    const id = await kuyrukta(k, 'SOS', 'pp-1');
    const t0 = await kuyrukGirisi(h, id);
    await k.alerts.sweep(saniye(t0, 10));
    for (let i = 0; i < kez; i++) {
      await dus[neden](id);
      expect((await k.events.get(id)).state).toBe('OPERATOR_QUEUE');
      await k.alerts.sweep(saniye(t0, 12)); // hedef ilk girişte aşılmıştı: yeni 10 sn beklenmez
    }
    expect(say(await uyarilar(h, id), 'O-QUEUE-UNCLAIMED')).toBe(1 + kez);
    // 90 sn'lik amir çağrısı da ilk girişten sayılır; kilit düşmesi süreyi başa sarmaz.
    await k.ladder.sweep(saniye(t0, 90));
    expect(say(await uyarilar(h, id), 'O-P1-UNCLAIMED')).toBe(1);
  });

  it.each([1, 3])(
    'S-B-010: otomatik atama %i kez cevapsız → tek üstlenme uyarısı, her kaçışta O-ASSIGN-MISSED',
    async (kez) => {
      await otomatikAtama(h);
      const id = await kuyrukta(k, 'SOS', 'pp-1');
      const t0 = await kuyrukGirisi(h, id);
      await operator(h, 'op-1', { now: saniye(t0, 60) });
      await k.alerts.sweep(saniye(t0, 10));
      for (let i = 0; i <= kez; i++) await k.assign().run(saniye(t0, 11 + i * 21));
      await k.alerts.sweep(saniye(t0, 11 + kez * 21 + 1));
      const kodlar = await uyarilar(h, id);
      expect(say(kodlar, 'O-ASSIGN-MISSED')).toBe(kez);
      expect(say(kodlar, 'O-QUEUE-UNCLAIMED')).toBe(1);
    },
  );
});

describe('test olayı', () => {
  it('S-B-011: TEST bir saat beklese de amir uyarısı, aile haberi ve cihaz çaldırma yok', async () => {
    const id = await kuyrukta(k, 'TEST', 'pp-1');
    await tara(await kuyrukGirisi(h, id), 3600, 60);
    expect(await k.ladder.onTransition({ eventId: id, from: 'ESCALATED', to: 'OPERATOR_QUEUE' })).toBe(0);
    expect(await uyarilar(h, id)).toEqual([]);
    expect(await denetim(h, 'ladder.ring_all', id)).toEqual([]);
    expect((await yayin(h, 'notify.requested', id)).map((p) => p.code)).not.toContain('F-NO-OPERATOR');
  });

  it('S-B-011: beklerken SOS gelirse test olmaktan çıkar ve uyarılar yükseltmeden sayılarak başlar', async () => {
    const id = await kuyrukta(k, 'TEST', 'pp-1');
    await tara(await kuyrukGirisi(h, id), 600, 60);
    await ac(h, 'SOS', 'pp-1');
    const t0 = (await k.events.get(id)).escalatedAt!;
    await tara(new Date(t0), 180, 10);
    const kodlar = await uyarilar(h, id);
    expect([say(kodlar, 'O-QUEUE-UNCLAIMED'), say(kodlar, 'O-P1-UNCLAIMED'), say(kodlar, 'O-112-DEADLINE')]).toEqual([
      1, 2, 1,
    ]);
  });
});

describe('P2 kuyrukta bekler', () => {
  const ac2 = async (tur: string) => {
    if (tur === 'INACTIVITY') return kuyrukta(k, 'INACTIVITY', 'pp-1');
    await k.events.raiseWelfare('pp-1', 'DEVICE_DROPPED', 'welfare:test', new Date());
    return (await k.events.all())[0]!.id;
  };
  it.each(['INACTIVITY', 'WELFARE_CHECK'])(
    'S-B-012: %s 31 sn → tek üstlenme uyarısı; 5 dk dolunca (T-113) O-P2-UNCLAIMED, 5 dk aralıkla yinelenir',
    async (tur) => {
      const id = await ac2(tur);
      expect(await k.events.get(id)).toMatchObject({ type: tur, priority: 2, state: 'OPERATOR_QUEUE' });
      const t0 = await kuyrukGirisi(h, id);
      await tara(t0, 31, 31);
      expect(await uyarilar(h, id)).toEqual(['O-QUEUE-UNCLAIMED']);
      await tara(t0, 299, 13);
      expect(await uyarilar(h, id)).toEqual(['O-QUEUE-UNCLAIMED']);
      await tara(t0, 599, 13);
      expect(await uyarilar(h, id)).toEqual(['O-QUEUE-UNCLAIMED', 'O-P2-UNCLAIMED']);
      await tara(t0, 600, 300);
      expect(say(await uyarilar(h, id), 'O-P2-UNCLAIMED')).toBe(2);
      await k.chain.claim(id, 'op-1');
      await tara(t0, 1190, 70);
      expect(say(await uyarilar(h, id), 'O-P2-UNCLAIMED')).toBe(2);
    },
  );

  it('S-B-012: INACTIVITY 20 dk → ikinci kademe: kalıcı O-112-DEADLINE (kurul kararı: P2 dahil)', async () => {
    const id = await ac2('INACTIVITY');
    const t0 = await kuyrukGirisi(h, id);
    await tara(t0, 1199, 1199);
    expect(await uyarilar(h, id)).not.toContain('O-112-DEADLINE');
    await k.ladder.sweep(saniye(t0, 1200));
    const son = (await yayin(h, 'supervisor.alert', id)).filter((p) => p.code === 'O-112-DEADLINE');
    expect(son).toMatchObject([{ persistent: true }]);
  });

  it('S-B-012: WELFARE_CHECK 20 dk üstlenilmez → ikinci kademe amir uyarısı', async () => {
    const id = await ac2('WELFARE_CHECK');
    await tara(await kuyrukGirisi(h, id), 1200, 30);
    expect(await uyarilar(h, id)).toEqual(['O-QUEUE-UNCLAIMED', ...Array<string>(4).fill('O-P2-UNCLAIMED')]);
    expect(await h.rows('SELECT code FROM event.oncall_call')).toEqual([]); // P2'de nöbetçi telefonu aranmaz
  });

  it('S-B-012: üstlenilen P2 uyarı üretmez; başkası üstlenmeye çalışırsa 409', async () => {
    const id = await ac2('INACTIVITY');
    await k.chain.claim(id, 'op-1');
    await k.alerts.sweep(saniye(await kuyrukGirisi(h, id), 60));
    expect(await uyarilar(h, id)).toEqual([]);
    expect(await sonuc(k.chain.claim(id, 'op-2'))).toBe('409 O-ERR-TAKEN');
  });
});
