import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { partnerSignature } from '../../src/modules/partner/partner.types';
import { type Dunya, kisi, olaylar, ORTAK_SIRRI, ozet, SN, type Uygulama, uygulama } from './g7-kurulum';

/** g7: ortak (kolye) webhook'u gerçek HTTP ile — imza, zaman penceresi, tekrar koruması (S-C-095 … S-C-098). */
let u: Uygulama;
let d: Dunya;
let p: string;
/** Sunucu saati; ortak saat kayması buradan kurulur. */
let saat: Date;
beforeAll(async () => {
  u = await uygulama();
});
beforeEach(async () => {
  saat = new Date(Math.floor(Date.now() / SN) * SN);
  d = await u.yenile({ saat: () => saat });
  p = await kisi(d);
  await d.links.create(
    { protectedPersonId: p, partner: 'FAKE_PENDANT', model: 'FAKE_PENDANT_CELL', vendorDeviceId: 'KOLYE-1' },
    'amir-1',
  );
});
afterAll(async () => {
  await u.kapat();
});

const olay = (type: string, at = saat) => ({
  id: `evt-${randomUUID()}`,
  type,
  device: 'KOLYE-1',
  at: at.toISOString(),
});
interface Teslim {
  farkSn?: number;
  nonce?: string;
  sir?: string;
  cikar?: string;
  ortak?: string;
}
const teslim = (events: unknown[], o: Teslim = {}) => {
  const ham = JSON.stringify({ events });
  const ts = saat.getTime() / SN + (o.farkSn ?? 0);
  const nonce = o.nonce ?? randomUUID();
  const basliklar: Record<string, string> = {
    'content-type': 'application/json',
    'x-partner-timestamp': String(ts),
    'x-partner-nonce': nonce,
    'x-partner-signature': partnerSignature(o.sir ?? ORTAK_SIRRI, ts, nonce, ham),
  };
  if (o.cikar) delete basliklar[o.cikar];
  return u.istek('POST', `/webhooks/partners/${o.ortak ?? 'FAKE_PENDANT'}`, { ham, basliklar });
};
const sinyaller = async () =>
  (await u.h.rows<{ kind: string }>('SELECT kind FROM signal.signal ORDER BY time, kind')).map((x) => x.kind);
const kuyrukta = async () => (await u.h.rows("SELECT 1 FROM event.outbox WHERE topic = 'signal.received'")).length;

describe('imzalı teslim', () => {
  it.each([
    ['SOS', 'OPERATOR_QUEUE'],
    ['FALL', null],
  ])('S-C-095: %s → 202, sinyal + outbox, P1 olay', async (tur, durum) => {
    const r = await teslim([olay(tur)]);
    expect([r.status, r.body]).toEqual([202, { accepted: 1, duplicates: 0, rejected: [] }]);
    expect(await sinyaller()).toEqual([tur]);
    expect(await kuyrukta()).toBe(1);
    await u.h.worker().drain();
    const [e] = await olaylar(u.h, p);
    expect([e!.type, e!.priority]).toEqual([tur, 1]);
    if (durum) expect(e!.state).toBe(durum);
    else expect(['DEVICE_PROMPT', 'OPERATOR_QUEUE']).toContain(e!.state);
  });

  it('S-C-095: iptal → 202; SOS olayı kendiliğinden kapanmaz, iptal kaydı operatöre kalır', async () => {
    await teslim([olay('SOS', new Date(saat.getTime() - 5 * SN))]);
    await u.h.worker().drain();
    expect((await teslim([olay('CANCEL')])).body).toMatchObject({ accepted: 1 });
    await u.h.worker().drain();
    expect(await sinyaller()).toEqual(['SOS', 'CANCEL']);
    const e = await olaylar(u.h, p);
    expect(e).toHaveLength(1);
    expect(e[0]!.state).not.toBe('CLOSED');
  });

  it.each<[string, Teslim, string]>([
    ['yanlış sır', { sir: 'baska-sir' }, '401:A-ERR-SIGNATURE'],
    ['imza başlığı yok', { cikar: 'x-partner-signature' }, '401:A-ERR-SIGNATURE'],
    ['nonce başlığı yok', { cikar: 'x-partner-nonce' }, '401:A-ERR-SIGNATURE-HEADERS'],
    ['zaman başlığı yok', { cikar: 'x-partner-timestamp' }, '401:A-ERR-SIGNATURE-HEADERS'],
    ['bilinmeyen ortak', { ortak: 'YOK' }, '404:O-ERR-PARTNER-NOT-FOUND'],
    ['küçük harfli ortak', { ortak: 'fake_pendant' }, '404:O-ERR-PARTNER-NOT-FOUND'],
  ])('S-C-096: %s → reddedilir, sinyal yazılmaz', async (_ad, o, beklenen) => {
    expect(ozet(await teslim([olay('SOS')], o))).toBe(beklenen);
    expect(await sinyaller()).toEqual([]);
  });

  it.each([
    [-299, true],
    [-300, true],
    [-301, false],
    [-3600, false],
    [299, true],
    [300, true],
    [301, false],
  ])('S-C-097: ortak zaman damgası %i sn → kabul: %s', async (farkSn, kabul) => {
    const r = await teslim([olay('SOS')], { farkSn });
    expect(ozet(r)).toBe(kabul ? '202' : '401:A-ERR-SIGNATURE-STALE');
    expect(await sinyaller()).toEqual(kabul ? ['SOS'] : []);
  });
  it('S-C-097: kesintiden 6 dk sonra eski imza 401, aynı olay yeni zaman ve imzayla 202 ve P1 olay', async () => {
    const e = olay('SOS');
    saat = new Date(saat.getTime() + 360 * SN);
    expect(ozet(await teslim([e], { farkSn: -360 }))).toBe('401:A-ERR-SIGNATURE-STALE');
    expect((await teslim([e])).status).toBe(202);
    await u.h.worker().drain();
    expect((await olaylar(u.h, p)).map((x) => [x.type, x.priority])).toEqual([['SOS', 1]]);
  });

  // Karar H56: imzası doğru ama süresi geçmiş teslim sessiz kalmaz; yanıt aynıdır (401, sinyal yazılmaz).
  it('S-C-097: süresi geçmiş geçerli imza → denetim ve amire saatte bir O-OEM-STALE', async () => {
    const say = async (action: string) =>
      (await u.h.rows('SELECT 1 FROM audit.log WHERE action = $1', [action])).length;
    const uyari = () => u.h.rows("SELECT event_id, event_type FROM event.supervisor_alert WHERE code = 'O-OEM-STALE'");
    const once = await say('partner.webhook_stale');
    for (let i = 0; i < 3; i++)
      expect(ozet(await teslim([olay('SOS')], { farkSn: -360 }))).toBe('401:A-ERR-SIGNATURE-STALE');
    expect(await say('partner.webhook_stale')).toBe(once + 3);
    expect(await uyari()).toEqual([{ event_id: 'partner:FAKE_PENDANT', event_type: 'PARTNER' }]);
    saat = new Date(saat.getTime() + 3600 * SN);
    await teslim([olay('SOS')], { farkSn: -360 });
    expect(await uyari()).toHaveLength(2);
    expect(await sinyaller()).toEqual([]);
  });
  it('S-C-097: imzası bozuk eski istek ve işlenmiş teslimin geç kopyası uyarı üretmez', async () => {
    const uyari = () => u.h.rows("SELECT 1 FROM event.supervisor_alert WHERE code = 'O-OEM-STALE'");
    expect(ozet(await teslim([olay('SOS')], { farkSn: -360, sir: 'baska-sir' }))).toBe('401:A-ERR-SIGNATURE-STALE');
    const e = olay('SOS');
    const nonce = randomUUID();
    expect((await teslim([e], { nonce })).status).toBe(202);
    saat = new Date(saat.getTime() + 360 * SN);
    expect(ozet(await teslim([e], { nonce, farkSn: -360 }))).toBe('401:A-ERR-SIGNATURE-STALE');
    expect(await uyari()).toEqual([]);
  });

  it('S-C-098: aynı nonce 409 ve denetim; aynı olay yeni nonce ile duplicates; tek olay', async () => {
    const e = olay('SOS');
    const nonce = randomUUID();
    const replay = async () =>
      (await u.h.rows("SELECT 1 FROM audit.log WHERE action = 'partner.webhook_replay'")).length;
    const once = await replay();
    expect((await teslim([e], { nonce })).status).toBe(202);
    expect(ozet(await teslim([e], { nonce }))).toBe('409:A-ERR-REPLAY');
    expect(await replay()).toBe(once + 1);
    expect((await teslim([e])).body).toEqual({ accepted: 0, duplicates: 1, rejected: [] });
    await u.h.worker().drain();
    expect(await olaylar(u.h, p)).toHaveLength(1);
  });
  it('S-C-098: aynı teslim 5 paralel istekle → tam biri 202, kalanı 409; tek sinyal', async () => {
    const e = olay('SOS');
    const nonce = randomUUID();
    const r = await Promise.all(Array.from({ length: 5 }, () => teslim([e], { nonce })));
    expect(r.map((x) => x.status).sort()).toEqual([202, 409, 409, 409, 409]);
    expect(await sinyaller()).toEqual(['SOS']);
  });
});
