import type { KafkaEnvelope, Signal } from '@yanimda/contracts';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { bus } from '../src/common/bus';
import { InMemoryTimers } from '../src/common/timers/memory-timers';
import { ChainService } from '../src/modules/chain/chain.service';
import { loadProcedures } from '../src/modules/chain/procedures';
import { cpaasSignature, verifySignature } from '../src/modules/telephony/cpaas';
import { FAKE_CPAAS_TOKEN, FakeProvider } from '../src/modules/telephony/fake-cpaas';
import { MemoryRecordingStore, S3RecordingStore } from '../src/modules/telephony/recording-store';
import { CpaasWebhookController } from '../src/modules/telephony/telephony.controller';
import {
  mapStatus,
  providerErrorOf,
  suggestionFor,
  TelephonyService,
  type WebhookKind,
} from '../src/modules/telephony/telephony.service';
import { TwilioProvider } from '../src/modules/telephony/twilio';
import { createHarness, type Harness, sig } from './support/harness';

/**
 * T-050 CPaaS giden arama ve kayıt (E-05). Kabul:
 *  - FakeProvider ile tam akış: Ara → çalıyor → görüşme → bitti → öneri REACHED → kayıt S3'te, sağlayıcıda yok
 *  - webhook imzası bozuksa 403
 *  - durum (meşgul / cevap yok / hatalı) adım sonucunu önerir
 *  - aranan tarafa kayıt anonsu; numara log/audit/call satırına yazılmaz
 * Twilio sandbox'ta gerçek arama hesap gerektirir (yapılmadı).
 */
const ENV = { CPAAS_WEBHOOK_BASE: 'https://api.test', CPAAS_AGENT_NUMBER: '+902120000000', COUNTRY_CODE: 'TR' };
const PERSON = 'pp-tel';
const NUM = { watch: '+905550000005', elder: '+905550000011', contact1: '+905550000020', neighbor: '+905550000039' };

let h: Harness;
let fake: FakeProvider;
let store: MemoryRecordingStore;
let tel: TelephonyService;
let chain: ChainService;
beforeAll(async () => {
  h = await createHarness();
});
beforeEach(async () => {
  await h.reset();
  store = new MemoryRecordingStore();
  // Sahte CPaaS webhook'ları doğrudan servise (imza denetleyici testinde ayrıca).
  fake = new FakeProvider({
    stepMs: 1,
    talkMs: 2,
    transport: async (url, params) => {
      const u = new URL(url);
      await tel.webhook(u.pathname.split('/').at(-1) as WebhookKind, u.searchParams.get('call')!, params);
    },
  });
  tel = new TelephonyService(h.db, h.outbox, fake, store, ENV);
  chain = new ChainService(h.db, h.events(new InMemoryTimers()), loadProcedures(), tel);
  await tel.setContacts(PERSON, [
    { role: 'WATCH', phone: NUM.watch },
    { role: 'ELDER', phone: NUM.elder },
    { role: 'CONTACT', priority: 1, displayName: 'Kızı', phone: NUM.contact1 },
    { role: 'NEIGHBOR', phone: NUM.neighbor },
  ]);
});
afterAll(async () => {
  await h.close();
});

async function claimed(person = PERSON) {
  await bus.deliver<Signal>('signal.received', {
    payload: sig('SOS', { protectedPersonId: person }),
  } as unknown as KafkaEnvelope<Signal>);
  const [{ id }] = await h.rows<{ id: string }>('SELECT id FROM event.event WHERE protected_person_id = $1', [person]);
  await chain.claim(id, 'op-1');
  return id;
}
const callsOf = async (id: string) => (await chain.get(id)).calls;

describe('webhook imzası (Twilio şeması)', () => {
  const url = 'https://api.test/v1/webhooks/cpaas/status?call=1';
  const p = { CallSid: 'CA1', CallStatus: 'ringing', To: '+905550000000' };
  it('imza doğrulanır; parametre sırası önemsiz; URL/parametre/anahtar değişirse geçersiz', () => {
    const s = cpaasSignature('tok', url, p);
    expect(verifySignature('tok', url, { CallStatus: 'ringing', To: p.To, CallSid: 'CA1' }, s)).toBe(true);
    expect(verifySignature('tok', `${url}0`, p, s)).toBe(false);
    expect(verifySignature('tok', url, { ...p, CallStatus: 'completed' }, s)).toBe(false);
    expect(verifySignature('baska', url, p, s)).toBe(false);
    expect(verifySignature('tok', url, p, undefined)).toBe(false);
  });

  it('denetleyici: bozuk imza 403, doğru imza 200 + TwiML anons', async () => {
    const ctl = new CpaasWebhookController(tel);
    const res = {
      headers: {} as Record<string, string>,
      setHeader(k: string, v: string) {
        this.headers[k] = v;
      },
    };
    const path = '/v1/webhooks/cpaas/announce?call=01a1c000-0000-7000-8000-000000000001';
    await expect(
      ctl.webhook('announce', '01a1c000-0000-7000-8000-000000000001', {}, 'bozuk', { originalUrl: path }, res),
    ).rejects.toMatchObject({ status: 403 });
    const good = cpaasSignature(FAKE_CPAAS_TOKEN, `https://api.test${path}`, {});
    const twiml = await ctl.webhook(
      'announce',
      '01a1c000-0000-7000-8000-000000000001',
      {},
      good,
      { originalUrl: path },
      res,
    );
    expect(twiml).toContain('<Say language="tr-TR" voice="Polly.Filiz">Bu görüşme kaydedilmektedir.</Say>');
    expect(res.headers['content-type']).toContain('text/xml');
  });
});

describe('durum → öneri', () => {
  it.each([
    ['completed', true, 'REACHED'],
    ['completed', false, 'NO_ANSWER'],
    ['busy', false, 'BUSY'],
    ['no-answer', false, 'NO_ANSWER'],
    ['failed', false, 'NO_ANSWER'], // T-113 (S-B-044): kapalı telefon ya da ağ hatası da "failed" gelir
    ['canceled', false, null],
    ['ringing', false, null],
  ] as const)('%s (açıldı=%s) → %s', (s, a, r) => expect(suggestionFor(s, a)).toBe(r));
  it.each([
    [{ ErrorCode: '21211' }, '21211', 'WRONG_NUMBER'],
    [{ DialSipResponseCode: '404' }, 'sip:404', 'WRONG_NUMBER'],
    [{ ErrorCode: '31005', SipResponseCode: '404' }, 'sip:404', 'WRONG_NUMBER'],
    [{ SipResponseCode: '480' }, 'sip:480', 'NO_ANSWER'],
    [{ ErrorCode: '21214' }, '21214', 'NO_ANSWER'],
    [{ ErrorCode: '+905550000001 geçersiz' }, null, 'NO_ANSWER'],
    [{}, null, 'NO_ANSWER'],
  ])('T-113: failed + %j → kod %s, öneri %s', (p, code, suggestion) => {
    expect(providerErrorOf(p as Record<string, string>)).toBe(code);
    expect(suggestionFor('failed', false, code)).toBe(suggestion);
  });
  it('Twilio durumları eşlenir', () => {
    expect(['initiated', 'ringing', 'answered', 'in-progress', 'x'].map(mapStatus)).toEqual([
      'queued',
      'ringing',
      'in-progress',
      'in-progress',
      null,
    ]);
  });
});

describe('sahte CPaaS ile tam akış', () => {
  it('Ara → çalıyor → görüşme → bitti: öneri REACHED; kayıt depoda, sağlayıcıdan silindi; numara hiçbir kayıtta yok', async () => {
    const id = await claimed();
    const r = await chain.call(id, 1, 'op-1');
    expect(r.event.state).toBe('CONTACT_CHAIN');
    expect(r.calls).toHaveLength(1);
    await fake.settled;
    const [c] = await callsOf(id);
    expect(c).toMatchObject({
      stepN: 1,
      status: 'completed',
      answered: true,
      suggestedResult: 'REACHED',
      recorded: true,
    });
    const key = `recordings/tr/${id}/${c!.id}.mp3`;
    expect(await store.exists(key)).toBe(true);
    expect(store.objects.get(key)!.contentType).toBe('audio/mpeg');
    expect(fake.recordings.size).toBe(0);
    expect(fake.deleted).toHaveLength(1);

    const everything = JSON.stringify([
      await h.rows('SELECT * FROM telephony.call'),
      await h.rows("SELECT data FROM audit.log WHERE action LIKE 'telephony.%' OR action LIKE 'profile.%'"),
      await h.rows("SELECT envelope FROM event.outbox WHERE topic = 'event.updated'"),
    ]);
    for (const n of Object.values(NUM)) expect(everything).not.toContain(n);
    const actions = (
      await h.rows<{ action: string }>("SELECT action FROM audit.log WHERE action LIKE 'telephony.%'")
    ).map((a) => a.action);
    expect(actions).toEqual(
      expect.arrayContaining(['telephony.call.started', 'telephony.call.status', 'telephony.recording.stored']),
    );
  });

  it('meşgul / cevap yok / arama başarısız adım sonucunu önerir; kayıt yok', async () => {
    await tel.setContacts(PERSON, [
      { role: 'WATCH', phone: '+905550000001' }, // 1 → meşgul
      { role: 'ELDER', phone: '+905550000000' }, // 0 → cevap yok
      { role: 'CONTACT', priority: 1, phone: '+905550000009' }, // 9 → failed
    ]);
    const id = await claimed();
    for (const [n, expected] of [
      [1, 'BUSY'],
      [2, 'NO_ANSWER'],
      [3, 'BUSY'], // T-087 en iyi cihaza yeniden: cihaz kaydı yok → saat numarası
      [4, 'NO_ANSWER'],
    ] as const) {
      await chain.call(id, n, 'op-1');
      await fake.settled;
      expect((await callsOf(id)).at(-1)).toMatchObject({ stepN: n, suggestedResult: expected, recorded: false });
      await chain.stepResult(id, n, 'op-1', { result: expected }); // operatör onaylar
    }
    expect(store.objects.size).toBe(0);
  });

  it('T-113: hata kodu ikinci webhook ile gelse de satıra yazılır ve öneriyi düzeltir; kod yoksa "cevap yok"', async () => {
    fake = new FakeProvider({ stepMs: 1, talkMs: 1, transport: async () => undefined });
    const quiet = new TelephonyService(h.db, h.outbox, fake, null, ENV);
    const ch = new ChainService(h.db, h.events(new InMemoryTimers()), loadProcedures(), quiet);
    const id = await claimed();
    const { calls } = await ch.call(id, 1, 'op-1');
    const last = async () => (await callsOf(id)).at(-1);
    await quiet.webhook('status', calls[0]!.id, { CallSid: 'leg', CallStatus: 'failed' });
    expect(await last()).toMatchObject({ status: 'failed', suggestedResult: 'NO_ANSWER', error: null });
    await quiet.webhook('dial', calls[0]!.id, { DialCallStatus: 'failed', DialSipResponseCode: '404' });
    expect(await last()).toMatchObject({ status: 'failed', suggestedResult: 'WRONG_NUMBER', error: 'sip:404' });
  });

  it('süren aramada tekrar "Ara" yeni arama açmaz; bittikten sonra yeniden aranabilir', async () => {
    const id = await claimed();
    const slow = new FakeProvider({
      stepMs: 30,
      talkMs: 30,
      transport: async (url, p) => {
        const u = new URL(url);
        await tel.webhook(u.pathname.split('/').at(-1) as WebhookKind, u.searchParams.get('call')!, p);
      },
    });
    tel = new TelephonyService(h.db, h.outbox, slow, store, ENV);
    chain = new ChainService(h.db, h.events(new InMemoryTimers()), loadProcedures(), tel);
    await chain.call(id, 1, 'op-1');
    await chain.call(id, 1, 'op-1');
    expect(await callsOf(id)).toHaveLength(1);
    await slow.settled;
    await chain.call(id, 1, 'op-1');
    await slow.settled;
    expect((await callsOf(id)).map((c) => c.status)).toEqual(['completed', 'completed']);
  });

  it('T-105: süren araması olan operatör başka adımı ya da başka olayı arayamaz; sonuç yazılınca arar', async () => {
    const id = await claimed();
    // Sağlayıcı araması hiç bitmez (webhook gelmez): satır "canlı" kalır.
    const stuck = new FakeProvider({ stepMs: 1, talkMs: 1, transport: async () => undefined });
    tel = new TelephonyService(h.db, h.outbox, stuck, store, ENV);
    chain = new ChainService(h.db, h.events(new InMemoryTimers()), loadProcedures(), tel);
    await chain.call(id, 1, 'op-1');
    await stuck.settled;
    await tel.setContacts('pp-diger', [{ role: 'WATCH', phone: '+905550000006' }]);
    const other = await claimed('pp-diger');
    await expect(chain.call(other, 1, 'op-1')).rejects.toMatchObject({ status: 409 });
    expect(await callsOf(other)).toEqual([]);
    // "Cevap yok" yazıldı: geç kalan durum bildirimi sıradaki aramayı bekletmez.
    await chain.stepResult(id, 1, 'op-1', { result: 'NO_ANSWER' });
    expect((await chain.call(id, 2, 'op-1')).calls).toHaveLength(2);
    await stuck.settled;
  });

  describe("T-105: webhook'u kaybolmuş arama operatörü kilitlemez", () => {
    /** 1. adımda görüşme bağlandı, `completed` bildirimi hiç gelmedi: satır "in-progress" kalır. */
    const lost = async () => {
      const id = await claimed();
      const silent = new FakeProvider({ stepMs: 1, talkMs: 1, transport: async () => undefined });
      tel = new TelephonyService(h.db, h.outbox, silent, store, ENV);
      chain = new ChainService(h.db, h.events(new InMemoryTimers()), loadProcedures(), tel);
      await chain.call(id, 1, 'op-1');
      await silent.settled;
      const [c] = await callsOf(id);
      await tel.webhook('status', c!.id, { CallSid: 'CA-leg', CallStatus: 'in-progress' });
      await tel.setContacts('pp-diger', [{ role: 'WATCH', phone: '+905550000006' }]);
      return { id, callId: c!.id, other: await claimed('pp-diger') };
    };
    const calls = async (id: string) => (await chain.call(id, 1, 'op-1')).calls;

    it.each([{ result: 'REACHED' }, { result: 'SILENT' }])(
      'adımına $result yazılmış arama engel sayılmaz',
      async (body) => {
        const { id, other } = await lost();
        await expect(chain.call(other, 1, 'op-1')).rejects.toMatchObject({ status: 409 });
        await chain.stepResult(id, 1, 'op-1', body);
        expect(await calls(other)).toHaveLength(1);
      },
    );

    it.each([
      ['kapanmış', "state = 'CLOSED'"],
      ['başka operatöre geçmiş', "operator_id = 'op-2'"],
    ])('olayı %s arama engel sayılmaz', async (_, set) => {
      const { id, other } = await lost();
      await h.pg.query(`UPDATE event.event SET ${set} WHERE id = $1`, [id]);
      expect(await calls(other)).toHaveLength(1);
    });

    it('sonuç yazılmasa da 15 dakikadan eski görüşme engel sayılmaz', async () => {
      const { callId, other } = await lost();
      const age = (min: number) =>
        h.pg.query('UPDATE telephony.call SET created_at = now() - make_interval(mins => $2) WHERE id = $1', [
          callId,
          min,
        ]);
      await age(14);
      await expect(chain.call(other, 1, 'op-1')).rejects.toMatchObject({ status: 409 });
      await age(16);
      expect(await calls(other)).toHaveLength(1);
    });

    it('"Kapat" satırı hemen bitirir; geç gelen bildirim yalnız süreyi tamamlar', async () => {
      const { id, callId, other } = await lost();
      expect(await tel.hangup(callId, 'op-1')).toMatchObject({ status: 'completed', suggestedResult: 'REACHED' });
      expect(await calls(other)).toHaveLength(1);
      await tel.webhook('status', callId, { CallStatus: 'completed', CallDuration: '42' });
      expect((await callsOf(id))[0]).toMatchObject({ status: 'completed', durationSec: 42 });
      await tel.webhook('status', callId, { CallStatus: 'completed', CallDuration: '99' });
      expect((await callsOf(id))[0]!.durationSec).toBe(42);
    });

    it('sağlayıcıda çoktan bitmiş arama (HTTP 400/404) da kapanır; başka hatada satır sürer', async () => {
      const { callId } = await lost();
      const down = (msg: string) => {
        tel.provider!.hangup = () => Promise.reject(new Error(msg));
      };
      down('Twilio HTTP 503');
      await expect(tel.hangup(callId, 'op-1')).rejects.toMatchObject({ status: 502 });
      down('Twilio HTTP 400');
      expect((await tel.hangup(callId, 'op-1')).status).toBe('completed');
    });

    it('geri açılan adım eski aramaya takılmaz: yeniden aranır', async () => {
      const { id, callId } = await lost();
      await chain.stepResult(id, 1, 'op-1', { result: 'SKIPPED', reason: 'yanlış tuş' });
      await chain.reopen(id, 1, 'op-1', { reason: 'saat geri geldi' });
      const list = (await chain.call(id, 1, 'op-1')).calls;
      expect(list).toHaveLength(2);
      expect(list.find((c) => c.id === callId)).toMatchObject({ status: 'failed', error: 'stale' });
    });
  });

  it('T-105 numarayı göster: yalnız yürüten operatöre, gerekçeyle; 112 adımında kişinin numarası; denetimde numara yok', async () => {
    const id = await claimed();
    const show = (n: number, body: unknown, op = 'op-1') => chain.revealNumber(id, n, op, body);
    await expect(show(4, {})).rejects.toMatchObject({ status: 400 });
    await expect(show(4, { reason: 'MERAK' })).rejects.toMatchObject({ status: 400 });
    await expect(show(4, { reason: 'CPAAS_DOWN' }, 'op-2')).rejects.toMatchObject({ status: 409 });
    expect(await show(4, { reason: 'CPAAS_DOWN' })).toEqual({ number: NUM.contact1, expiresInSec: 60 });
    expect(await show(1, { reason: 'CALL_FAILED' })).toMatchObject({ number: NUM.watch });
    expect(await show(6, { reason: 'OTHER', note: '112 hattı istedi' }).catch((e) => e.status)).toBe(409); // anahtar sahibi yok
    const r = await chain.escalate112(id, 'op-1', { reason: 'UNREACHABLE' });
    const n112 = r.chain!.current!;
    expect(await show(n112, { reason: 'ASKED_BY_112', note: 'geri arayacaklar' })).toMatchObject({ number: NUM.elder });
    expect((await chain.get(id, 'op-1')).chain!.steps.at(-1)!.note).toBe('geri arayacaklar');
    const audit = await h.rows<{ data: unknown }>(
      "SELECT data FROM audit.log WHERE action = 'contact.number_revealed' ORDER BY id",
    );
    expect(audit.map((a) => a.data)).toEqual([
      { n: 4, kind: 'CALL_CONTACT', reason: 'CPAAS_DOWN' },
      { n: 1, kind: 'CALL_WATCH', reason: 'CALL_FAILED' },
      { n: n112, kind: 'CALL_112', reason: 'ASKED_BY_112', note: true },
    ]);
  });

  it('webhook sırası bozuk gelirse durum geri gitmez; bilinmeyen arama sessizce yok sayılır', async () => {
    const id = await claimed();
    await chain.call(id, 1, 'op-1');
    await fake.settled;
    const [c] = await callsOf(id);
    await tel.webhook('status', c!.id, { CallStatus: 'ringing' });
    expect((await callsOf(id))[0]!.status).toBe('completed');
    expect(await tel.webhook('status', '01a1c000-0000-7000-8000-00000000dead', { CallStatus: 'ringing' })).toContain(
      '<Response/>',
    );
  });

  it('numara kayıtlı değilse ve 112 adımında CPaaS araması yok (yalnız arama zamanı)', async () => {
    const id = await claimed('pp-numarasiz');
    const r = await chain.call(id, 1, 'op-1');
    expect(r.calls).toEqual([]);
    expect(r.chain!.steps[0]!.calledAt).toBeDefined();

    const e = await claimed();
    await chain.escalate112(e, 'op-1', { reason: 'sessiz hat' });
    expect((await chain.call(e, 7, 'op-1')).calls).toEqual([]); // 112: masa hattından (T-052)
  });

  it('operatör hattı tanımlı değilse arama başarısız işaretlenir, olay akışı sürer', async () => {
    tel = new TelephonyService(h.db, h.outbox, fake, store, { ...ENV, CPAAS_AGENT_NUMBER: '', CPAAS_SOFTPHONE: 'off' });
    chain = new ChainService(h.db, h.events(new InMemoryTimers()), loadProcedures(), tel);
    const id = await claimed();
    const r = await chain.call(id, 1, 'op-1');
    expect(r.calls[0]).toMatchObject({ status: 'failed', error: expect.stringContaining('CPAAS_AGENT_NUMBER') });
    expect(r.event.state).toBe('CONTACT_CHAIN');
  });

  it('kayıt deposu yoksa kayıt sağlayıcıda bırakılır (silinmez)', async () => {
    tel = new TelephonyService(h.db, h.outbox, fake, null, ENV);
    chain = new ChainService(h.db, h.events(new InMemoryTimers()), loadProcedures(), tel);
    const id = await claimed();
    await chain.call(id, 1, 'op-1');
    await fake.settled;
    expect((await callsOf(id))[0]!.recorded).toBe(false);
    expect(fake.deleted).toEqual([]);
    expect(fake.recordings.size).toBe(1);
  });

  it('rehber doğrulaması: E.164, rol, en fazla 20', async () => {
    await expect(tel.setContacts(PERSON, [{ role: 'ELDER', phone: '05550000000' }])).rejects.toMatchObject({
      status: 400,
    });
    await expect(tel.setContacts(PERSON, [{ role: 'BOSS', phone: '+905550000000' }])).rejects.toMatchObject({
      status: 400,
    });
    await expect(
      tel.setContacts(PERSON, Array(21).fill({ role: 'CONTACT', phone: '+905550000000' })),
    ).rejects.toMatchObject({
      status: 400,
    });
  });
});

describe('asılı arama (webhook gelmedi / arama öncesi çökme)', () => {
  /** Satırı geçmişe çeker: `status`, son değişim `updatedSecAgo`, başlangıç `createdSecAgo` saniye önce. */
  const age = (callId: string, status: string, updatedSecAgo: number, createdSecAgo = updatedSecAgo) =>
    h.rows(
      `UPDATE telephony.call SET status = $2, answered = false, suggested_result = NULL,
         updated_at = now() - make_interval(secs => $3), created_at = now() - make_interval(secs => $4) WHERE id = $1`,
      [callId, status, updatedSecAgo, createdSecAgo],
    );

  it('"Ara": 2 dk’dan eski queued satır asılı sayılır → kapatılır (stale, audit) ve yeniden aranır', async () => {
    const id = await claimed();
    await chain.call(id, 1, 'op-1');
    await fake.settled;
    const [first] = await callsOf(id);
    await age(first!.id, 'queued', 90);
    await chain.call(id, 1, 'op-1');
    expect(await callsOf(id)).toHaveLength(1); // 90 sn: hâlâ kuruluyor sayılır, yeni arama yok

    await age(first!.id, 'queued', 121);
    await chain.call(id, 1, 'op-1');
    await fake.settled;
    const calls = await callsOf(id);
    expect(calls.map((c) => [c.status, c.error, c.suggestedResult])).toEqual([
      ['failed', 'stale', null],
      ['completed', null, 'REACHED'],
    ]);
    expect(
      await h.rows("SELECT data FROM audit.log WHERE action = 'telephony.call.stale' AND entity_id = $1", [id]),
    ).toEqual([{ data: { callId: first!.id, from: 'queued' } }]);
  });

  it('tarama: eski queued/ringing ve en uzun süreyi aşan in-progress kapanır; tazeler dokunulmaz', async () => {
    const id = await claimed();
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      await chain.call(id, 1, 'op-1');
      await fake.settled;
      ids.push((await callsOf(id)).at(-1)!.id);
    }
    await age(ids[0]!, 'queued', 600);
    await age(ids[1]!, 'ringing', 300);
    await age(ids[2]!, 'ringing', 30);
    await age(ids[3]!, 'in-progress', 600, 3 * 3600); // 3 saat > CALL_MAX_DURATION_SEC (2 saat)
    await age(ids[4]!, 'in-progress', 3000, 3600); // 1 saat: süren uzun görüşme
    expect(await tel.sweepStale()).toBe(3);
    expect(await tel.sweepStale()).toBe(0);
    const st = new Map((await callsOf(id)).map((c) => [c.id, [c.status, c.error]]));
    expect(ids.map((i) => st.get(i))).toEqual([
      ['failed', 'stale'],
      ['failed', 'stale'],
      ['ringing', null],
      ['failed', 'stale'],
      ['in-progress', null],
    ]);
    const audits = await h.rows<{ data: { from: string } }>(
      "SELECT data FROM audit.log WHERE action = 'telephony.call.stale' AND entity_id = $1 ORDER BY id",
      [id],
    );
    expect(audits.map((a) => a.data.from).sort()).toEqual(['in-progress', 'queued', 'ringing']);
    // Geç gelen webhook son durumu geri almaz.
    await tel.webhook('status', ids[0]!, { CallStatus: 'in-progress' });
    expect((await callsOf(id)).find((c) => c.id === ids[0])!.status).toBe('failed');
  });

  it('eşikler ortamdan (CALL_SETUP_STALE_SEC, CALL_MAX_DURATION_SEC)', async () => {
    tel = new TelephonyService(h.db, h.outbox, fake, store, {
      ...ENV,
      CALL_SETUP_STALE_SEC: '30',
      CALL_MAX_DURATION_SEC: '600',
    });
    chain = new ChainService(h.db, h.events(new InMemoryTimers()), loadProcedures(), tel);
    const id = await claimed();
    await chain.call(id, 1, 'op-1');
    await fake.settled;
    const [c] = await callsOf(id);
    await age(c!.id, 'in-progress', 60, 700);
    expect(tel.staleness).toEqual({ setupSec: 30, maxSec: 600 });
    expect(await tel.sweepStale()).toBe(1);
  });
});

describe('Twilio sağlayıcısı', () => {
  const calls: { url: string; init: RequestInit }[] = [];
  const http = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(JSON.stringify({ sid: 'CA123' }), { status: 201 });
  }) as unknown as typeof fetch;
  const tw = new TwilioProvider({ accountSid: 'AC1', authToken: 'tok', from: '+908500000000' }, http);
  const urls = new TelephonyService(h?.db, h?.outbox, null, null, ENV).urls('c1');

  it('operatör ucunu arar; TwiML: iki kanallı kayıt, aranana anons, durum geri çağrıları', async () => {
    const { providerCallId } = await tw.call({
      callId: 'c1',
      to: '+905551112233',
      agent: '+902120000000',
      timeoutSec: 15,
      urls,
    });
    expect(providerCallId).toBe('CA123');
    const { url, init } = calls[0]!;
    expect(url).toBe('https://api.twilio.com/2010-04-01/Accounts/AC1/Calls.json');
    expect((init.headers as Record<string, string>).authorization).toBe(
      `Basic ${Buffer.from('AC1:tok').toString('base64')}`,
    );
    const body = new URLSearchParams(init.body as URLSearchParams);
    expect(body.get('To')).toBe('+902120000000');
    const twiml = body.get('Twiml')!;
    expect(twiml).toContain('record="record-from-answer-dual"');
    expect(twiml).toContain('timeout="15"');
    expect(twiml).toContain(`<Number url="${urls.announce.replace(/&/g, '&amp;')}"`);
    expect(twiml).toContain('>+905551112233</Number>');
    expect(twiml).toContain(`recordingStatusCallback="${urls.recording}"`);
    expect(body.get('StatusCallback')).toBe(urls.agent);
  });

  it('kayıt indir (.mp3) ve sil', async () => {
    calls.length = 0;
    await tw.fetchRecording('RE1');
    await tw.deleteRecording('RE1');
    expect(calls.map((c) => [c.init.method ?? 'GET', c.url])).toEqual([
      ['GET', 'https://api.twilio.com/2010-04-01/Accounts/AC1/Recordings/RE1.mp3'],
      ['DELETE', 'https://api.twilio.com/2010-04-01/Accounts/AC1/Recordings/RE1.json'],
    ]);
  });
});

describe('S3 kayıt deposu', () => {
  it('SigV4 imzası AWS belgesindeki örnekle aynı (GET /test.txt, Range)', () => {
    const s3 = new S3RecordingStore(
      {
        endpoint: 'https://examplebucket.s3.amazonaws.com',
        bucket: 'examplebucket',
        region: 'us-east-1',
        accessKey: 'AKIAIOSFODNN7EXAMPLE',
        secretKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
        retentionDays: 0,
      },
      fetch,
      () => new Date('2013-05-24T00:00:00Z'),
    );
    const { headers } = s3.sign('GET', '/test.txt', { range: 'bytes=0-9' }, Buffer.alloc(0));
    expect(headers.authorization).toBe(
      'AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, ' +
        'SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, ' +
        'Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41',
    );
  });

  it('PUT nesne kilidi başlıkları (COMPLIANCE, saklama süresi) ve Content-MD5', async () => {
    const seen: { url: string; headers: Record<string, string> }[] = [];
    const s3 = new S3RecordingStore(
      {
        endpoint: 'http://minio:9000',
        bucket: 'recordings',
        region: 'us-east-1',
        accessKey: 'a',
        secretKey: 'b',
        retentionDays: 365,
      },
      (async (url: string, init: RequestInit) => {
        seen.push({ url, headers: init.headers as Record<string, string> });
        return new Response(null, { status: 200 });
      }) as unknown as typeof fetch,
      () => new Date('2026-11-09T10:00:00.123Z'),
    );
    await s3.put('recordings/tr/e1/c1.mp3', Buffer.from('ses'), 'audio/mpeg');
    expect(seen[0]!.url).toBe('http://minio:9000/recordings/recordings/tr/e1/c1.mp3');
    expect(seen[0]!.headers).toMatchObject({
      'x-amz-object-lock-mode': 'COMPLIANCE',
      'x-amz-object-lock-retain-until-date': '2027-11-09T10:00:00Z',
      'content-md5': '8rMr2oWlpKYT60f7AcV84w==',
      'content-type': 'audio/mpeg',
    });
    expect(seen[0]!.headers.authorization).toMatch(
      /SignedHeaders=content-md5;content-type;host;x-amz-content-sha256;x-amz-date;x-amz-object-lock-mode;x-amz-object-lock-retain-until-date,/,
    );
  });
});
