import type { KafkaEnvelope, Signal } from '@yanimda/contracts';
import { t } from '@yanimda/messages';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { bus } from '../../src/common/bus';
import { InMemoryTimers } from '../../src/common/timers/memory-timers';
import { AbsorbedSourceService } from '../../src/modules/event/absorbed-source.service';
import type { EventService } from '../../src/modules/event/event.service';
import { loadRulePack, type RulePack } from '../../src/modules/event/rules.loader';
import { ScreeningWebhookController } from '../../src/modules/screening/screening.controller';
import { ScreeningService } from '../../src/modules/screening/screening.service';
import { cpaasSignature } from '../../src/modules/telephony/cpaas';
import { FAKE_CPAAS_TOKEN, FakeProvider } from '../../src/modules/telephony/fake-cpaas';
import { TelephonyService } from '../../src/modules/telephony/telephony.service';
import { createHarness, type Harness, sig } from '../support/harness';

/**
 * S-B-101…107: sesli ön eleme. Sahte sağlayıcı aramayı yapar, cevabı test imzalı webhook ile verir
 * (`transport: 'drop'`); arama sonuçları (cevapsız, meşgul, hata) sağlayıcının kendi akışından gelir.
 */
const ENV = { CPAAS_WEBHOOK_BASE: 'https://api.test', COUNTRY_CODE: 'TR' };
const PERSON = 'pp-g5-eleme';
const phone = (last: string) => `+90555000001${last}`;

let h: Harness;
let timers: InMemoryTimers;
let events: EventService;
let fake: FakeProvider;
let tel: TelephonyService;
let screening: ScreeningService;
let transport: 'direct' | 'drop';

function setup(pack: RulePack = loadRulePack('TR')) {
  timers = new InMemoryTimers();
  events = h.events(timers, pack);
  fake = new FakeProvider({
    stepMs: 1,
    transport: async (url, params) => {
      if (transport === 'drop') return;
      const u = new URL(url);
      await screening.webhook(u.pathname.split('/').at(-1) as 'gather' | 'status', u.searchParams.get('s')!, params);
    },
  });
  tel = new TelephonyService(h.db, h.outbox, fake, null, ENV);
  screening = new ScreeningService(h.db, tel, events);
  screening.onModuleInit();
}

beforeAll(async () => {
  h = await createHarness();
});
beforeEach(async () => {
  await h.reset();
  transport = 'drop';
  setup();
});
afterEach(async () => {
  await fake.screensSettled;
});
afterAll(async () => {
  await h.close();
});

const deliver = (kind: string, extra: Record<string, unknown> = {}) =>
  bus.deliver<Signal>('signal.received', {
    payload: sig(kind, { protectedPersonId: PERSON, ...extra }),
  } as unknown as KafkaEnvelope<Signal>);
const rowOf = async (eventId: string) =>
  (await h.rows<Record<string, unknown>>('SELECT * FROM event.voice_screening WHERE event_id = $1', [eventId]))[0]!;

/** INACTIVITY açılır, sessiz soru cevapsız kalır, ön eleme araması başlar. */
async function started(last = '2') {
  await tel.setContacts(PERSON, [{ role: 'ELDER', phone: phone(last) }]);
  await deliver('INACTIVITY');
  const [ev] = await events.all();
  await timers.fire(ev!.id, 'silent-ask-expire');
  return ev!.id;
}

/** İmzalı webhook (denetleyici üzerinden). */
async function hook(kind: 'gather' | 'status', eventId: string, body: Record<string, string>) {
  const sid = (await rowOf(eventId)).id as string;
  const path = `/v1/webhooks/screening/${kind}?s=${sid}`;
  return new ScreeningWebhookController(screening, tel).webhook(
    kind,
    sid,
    body,
    cpaasSignature(FAKE_CPAAS_TOKEN, `${ENV.CPAAS_WEBHOOK_BASE}${path}`, body),
    { originalUrl: path },
    { setHeader: () => undefined },
  );
}
const noticeCodes = async () =>
  (
    await h.rows<{ code: string }>(
      "SELECT envelope->'payload'->>'audience' || ':' || (envelope->'payload'->>'code') AS code FROM event.outbox WHERE topic = 'notify.requested' ORDER BY id",
    )
  ).map((r) => r.code);

describe('S-B-101 yardım sözü', () => {
  it.each(
    ['hayır', 'yardım', 'imdat', 'iyi değilim', 'kötüyüm', 'evet ama yardım lazım'].flatMap((s) =>
      ['0.1', '0.9'].map((c) => [s, c] as const),
    ),
  )('S-B-101: "%s" (güven %s) → HELP, operatör kuyruğu', async (speech, confidence) => {
    const id = await started();
    const twiml = await hook('gather', id, { SpeechResult: speech, Confidence: confidence });
    expect(twiml).toContain(t('V-SCREEN-HELP'));
    // T-102 kararı: otomatik aramada yardım isteyen kişinin olayı P1 olur (event.service markHelpAsked).
    expect(await events.get(id)).toMatchObject({ state: 'OPERATOR_QUEUE', priority: 1 });
    expect((await events.queue()).map((e) => e.id)).toEqual([id]);
    expect(await rowOf(id)).toMatchObject({ status: 'HELP', input: 'SPEECH' });
  });
});

describe('S-B-102 kabul sözünün yanında başka içerik', () => {
  it.each([
    ['evet düştüm kalkamıyorum', 'HELP'],
    ['evet ambulans çağırın', 'HELP'],
    ['evet göğsüm ağrıyor', 'HELP'],
    ['evet ama başım dönüyor', 'UNCLEAR'],
    ['iyiyim ama nefes alamıyorum', 'HELP'],
  ])('S-B-102: "%s" → %s, operatöre düşer, kapanmaz', async (speech, status) => {
    const id = await started();
    const twiml = await hook('gather', id, { SpeechResult: speech, Confidence: '0.9' });
    expect(twiml).toContain(t('V-SCREEN-HELP'));
    expect(await rowOf(id)).toMatchObject({ status });
    expect(await events.get(id)).toMatchObject({ state: 'OPERATOR_QUEUE' });
  });

  // Kabul sözünün yanında zararsız sözcük listesinde (tr.yaml harmlessWords) olmayan bir söz varsa operatör sorar.
  it.each([['iyiyim diyemem'], ['iyiyim ama başım dönüyor'], ['iyiyim sayılmam'], ['iyiyim demek zor, gelin']])(
    'S-B-102: "%s" → operatöre düşmeli',
    async (speech) => {
      const id = await started();
      await hook('gather', id, { SpeechResult: speech, Confidence: '0.9' });
      expect((await events.get(id)).state).toBe('OPERATOR_QUEUE');
    },
  );
});

describe('S-B-103 güven eşiği ve tuşlar', () => {
  // Kurul kararı (icerik-10): "evet" artık kabul değil, eşik 0,6; güven değeri yoksa kabul edilmez.
  it.each([
    ['0', 'UNCLEAR'],
    ['0.49', 'UNCLEAR'],
    ['0.5', 'UNCLEAR'],
    ['0.59', 'UNCLEAR'],
    ['0.6', 'OK'],
    ['1', 'OK'],
    [undefined, 'UNCLEAR'],
    ['abc', 'UNCLEAR'],
    ['', 'UNCLEAR'],
  ])('S-B-103: "iyiyim", güven %s → %s', async (confidence, status) => {
    const id = await started();
    const twiml = await hook('gather', id, {
      SpeechResult: 'iyiyim',
      ...(confidence === undefined ? {} : { Confidence: confidence }),
    });
    expect(twiml).toContain(t(status === 'OK' ? 'V-SCREEN-OK' : 'V-SCREEN-HELP'));
    expect(await rowOf(id)).toMatchObject({ status });
    expect(await events.get(id)).toMatchObject(
      status === 'OK' ? { state: 'CLOSED', confirmedOutcome: 'OK' } : { state: 'OPERATOR_QUEUE' },
    );
  });

  it.each([['0.49'], ['0.5'], ['1'], [undefined]])(
    'S-B-103: yalnız "evet" (güven %s) kabul değil → operatör',
    async (confidence) => {
      const id = await started();
      await hook('gather', id, { SpeechResult: 'evet', ...(confidence ? { Confidence: confidence } : {}) });
      expect(await rowOf(id)).toMatchObject({ status: 'UNCLEAR' });
      expect((await events.get(id)).state).toBe('OPERATOR_QUEUE');
    },
  );

  it.each([
    ['1', 'OK', 'CLOSED'],
    ['2', 'HELP', 'OPERATOR_QUEUE'],
    ['11', 'UNCLEAR', 'OPERATOR_QUEUE'],
    ['#', 'UNCLEAR', 'OPERATOR_QUEUE'],
    ['0', 'UNCLEAR', 'OPERATOR_QUEUE'],
  ])('S-B-103: tuş %s → %s, olay %s', async (Digits, status, state) => {
    const id = await started();
    await hook('gather', id, { Digits });
    expect(await rowOf(id)).toMatchObject({ status, input: 'DTMF' });
    expect((await events.get(id)).state).toBe(state);
  });
});

describe('S-B-104 ulaşılamayan arama', () => {
  it.each([
    ['0', 'NO_ANSWER', 'CALL_NO_ANSWER'],
    ['1', 'NO_ANSWER', 'CALL_BUSY'],
    ['9', 'FAILED', 'CALL_FAILED'],
  ])('S-B-104: son hane %s → %s, hemen kuyruk', async (last, status, reason) => {
    transport = 'direct';
    const id = await started(last);
    const during = await events.get(id);
    expect(during.state).toBe('DEVICE_PROMPT');
    // Soru süresi ön eleme süresine (120 sn) uzadı.
    const left = Date.parse(during.devicePromptUntil!) - Date.now();
    expect(left).toBeGreaterThan(100_000);
    expect(left).toBeLessThanOrEqual(120_000);
    await fake.screensSettled;
    expect(await rowOf(id)).toMatchObject({ status, reason });
    expect((await events.get(id)).state).toBe('OPERATOR_QUEUE');
    expect(timers.pendingIds()).not.toContain(`${id}.voice-screen-expire`);
  });

  it.each([
    ['aradığınız kişiye şu anda ulaşılamıyor'],
    ['evet şu an telefona bakamıyorum sinyal sesinden sonra mesaj bırakın'],
    ['lütfen daha sonra tekrar deneyin'],
  ])('S-B-104: telesekreter "%s" → UNCLEAR, kuyruk', async (speech) => {
    const id = await started();
    await hook('gather', id, { SpeechResult: speech, Confidence: '0.95' });
    expect(await rowOf(id)).toMatchObject({ status: 'UNCLEAR' });
    expect((await events.get(id)).state).toBe('OPERATOR_QUEUE');
  });
});

describe('S-B-105 webhook hiç gelmez', () => {
  it('S-B-105: süre dolunca NO_ANSWER / TIMEOUT, kuyruk, arama kapatılır; geç gelen kabul olayı kapatmaz', async () => {
    const id = await started();
    expect(timers.delayOf(`${id}.voice-screen-expire`)).toBe(120_000);
    await timers.fire(id, 'voice-screen-expire');
    expect(await rowOf(id)).toMatchObject({ status: 'NO_ANSWER', reason: 'TIMEOUT' });
    expect((await events.get(id)).state).toBe('OPERATOR_QUEUE');
    expect(fake.hungUp).toHaveLength(1);
    await hook('gather', id, { Digits: '1' });
    expect((await events.get(id)).state).toBe('OPERATOR_QUEUE');
  });

  it('S-B-105: API yeniden başladı, zamanlayıcı sürdü → yeni süreç süre dolunca yükseltir', async () => {
    const id = await started();
    events.onModuleDestroy();
    setup(); // yeni süreç: yeni olay motoru, yeni ön eleme servisi, aynı veritabanı
    await timers.fire(id, 'voice-screen-expire');
    expect(await rowOf(id)).toMatchObject({ status: 'NO_ANSWER', reason: 'TIMEOUT' });
    expect((await events.get(id)).state).toBe('OPERATOR_QUEUE');
  });

  it('S-B-105: zamanlayıcı kayıp (Redis kapalı) → tarama süre + pay geçince yükseltir, önce değil', async () => {
    const id = await started();
    events.onModuleDestroy();
    setup();
    expect(timers.pendingIds()).toEqual([]);
    expect(await events.recoverOverdue()).toBe(0);
    expect((await events.get(id)).state).toBe('DEVICE_PROMPT');
    const until = (s: number) =>
      h.rows(`UPDATE event.event SET device_prompt_until = now() - make_interval(secs => ${s}) WHERE id = $1`, [id]);
    await until(10); // süre doldu ama pay (20 sn) dolmadı
    expect(await events.recoverOverdue()).toBe(0);
    await until(21);
    expect(await events.recoverOverdue()).toBe(1);
    expect((await events.get(id)).state).toBe('OPERATOR_QUEUE');
    // Kişi hâlâ telefonda "iyiyim" dese de operatördeki olay kapanmaz.
    await hook('gather', id, { Digits: '1' });
    expect((await events.get(id)).state).toBe('OPERATOR_QUEUE');
  });
});

describe('S-B-106 SOS ve düşme', () => {
  it.each([['ringing'], ['in-progress']])(
    'S-B-106: arama %s iken SOS → P1 kuyruk, ön eleme CANCELLED, arama kapatılır',
    async (callStatus) => {
      const id = await started();
      await hook('status', id, { CallStatus: callStatus });
      await deliver('SOS');
      expect(await events.get(id)).toMatchObject({ state: 'OPERATOR_QUEUE', priority: 1, type: 'SOS' });
      expect(await rowOf(id)).toMatchObject({ status: 'CANCELLED' });
      expect(fake.hungUp).toHaveLength(1);
      expect(await events.all()).toHaveLength(1);
    },
  );

  it.each([['sos-önce'], ['cevap-önce']])(
    'S-B-106: SOS ve "iyiyim" cevabı eşzamanlı (%s) → SOS operatör kuyruğunda P1 kalır',
    async (order) => {
      const id = await started();
      const sos = () => deliver('SOS');
      const ok = () => hook('gather', id, { Digits: '1' });
      await Promise.all(order === 'sos-önce' ? [sos(), ok()] : [ok(), sos()]);
      const open = (await events.all()).filter((e) => e.state !== 'CLOSED');
      expect(open).toMatchObject([{ type: 'SOS', state: 'OPERATOR_QUEUE', priority: 1 }]);
    },
  );

  it('S-B-106: cevapsız düşme sorusu → doğrudan kuyruk, ön eleme satırı ve arama yok (paket açsa bile)', async () => {
    const pack = structuredClone(loadRulePack('TR'));
    const of = (type: string) => pack.rules.find((r) => r.type === type)!;
    of('FALL').autoVoiceScreening = { ...of('INACTIVITY').autoVoiceScreening! };
    of('SOS').autoVoiceScreening = { ...of('INACTIVITY').autoVoiceScreening! };
    setup(pack);
    await tel.setContacts(PERSON, [{ role: 'ELDER', phone: phone('2') }]);
    await deliver('FALL');
    const [ev] = await events.all();
    await timers.fire(ev!.id, 'prompt-expire');
    expect(await events.get(ev!.id)).toMatchObject({ type: 'FALL', state: 'OPERATOR_QUEUE' });
    await deliver('SOS', { protectedPersonId: 'pp-g5-eleme-2' });
    expect(await h.rows('SELECT id FROM event.voice_screening')).toEqual([]);
    expect(fake.screens).toEqual([]);
  });
});

describe('S-B-107 saat takılmadı ön elemesi', () => {
  const WATCH = { deviceId: 'saat', source: { kind: 'WEAROS_WATCH', role: 'WATCH' } };
  const PHONE = { deviceId: 'telefon', source: { kind: 'ANDROID_PHONE', role: 'PHONE' } };
  /** 10 Kasım 2026, İstanbul duvar saati: kapsama sinyalin ve taramanın anıyla hesaplanır, testin saatiyle değil. */
  const at = (hhmm: string) => new Date(`2026-11-10T${hhmm}:00.000+03:00`);
  const on = (hhmm: string) => ({ occurredAt: at(hhmm).toISOString() });

  async function watchOffOk() {
    await tel.setContacts(PERSON, [{ role: 'ELDER', phone: phone('2') }]);
    await deliver('HEARTBEAT', { ...PHONE, ...on('12:00') });
    await deliver('OFF_BODY', { ...WATCH, ...on('12:00') });
    const [ev] = await events.all();
    expect(ev).toMatchObject({ type: 'WATCH_OFF' });
    await timers.fire(ev!.id, 'watch-off-operator');
    const twiml = await hook('gather', ev!.id, { Digits: '1' });
    expect(twiml).toContain(t('V-SCREEN-OK-WATCH'));
    const waiting = await events.get(ev!.id);
    expect(waiting.state).toBe('DEVICE_PROMPT');
    const min = (Date.parse(waiting.devicePromptUntil!) - Date.now()) / 60_000;
    expect(min).toBeGreaterThan(119);
    expect(min).toBeLessThanOrEqual(120);
    expect(await noticeCodes()).toContain('ELDER:P-WATCH-OFF-2H');
    return ev!.id;
  }

  it('S-B-107: "iyiyim" sonrası saat takılmazsa ikinci dolumda yeniden aranmaz → operatör', async () => {
    const id = await watchOffOk();
    await timers.fire(id, 'watch-off-operator');
    expect(await events.get(id)).toMatchObject({ state: 'OPERATOR_QUEUE' });
    expect(fake.screens).toHaveLength(1);
  });

  it('S-B-107: "iyiyim" sonrası saat takılır (ON_BODY) → kendiliğinden kapanır, zamanlayıcı kalmaz', async () => {
    const id = await watchOffOk();
    await deliver('ON_BODY', { ...WATCH, ...on('16:30') });
    expect(await events.get(id)).toMatchObject({ state: 'CLOSED', confirmedOutcome: 'OK' });
    expect(timers.pendingIds()).toEqual([]);
    expect(await events.queue()).toEqual([]);
  });

  // Eski beklenti yanlıştı, kod doğru: çıkarma 10 Kasım'da, şarj testin koştuğu günde bildiriliyor, telefon da hiç
  // bildirilmiyordu. Motor haftalardır hiçbir SOS yolu olmadığını görüp S4.7 olayını (60 dk) haklı olarak açıyordu.
  // Bu yola gerçekte girilmez: kapsama YOK'sa bekleyen WATCH_OFF 60. dakikada operatöre çıkar (aşağıdaki test).
  it('S-B-107: "iyiyim" sonrası saat şarja kondu (gündüz, plan dışı) → olay kapanır, boşluk ancak 120. dakikada açılır', async () => {
    const id = await watchOffOk();
    await deliver('HEARTBEAT', { ...PHONE, ...on('16:29') });
    await deliver('CHARGE_START', { ...WATCH, ...on('16:30') });
    expect(await events.get(id)).toMatchObject({ state: 'CLOSED', confirmedOutcome: 'OK' });
    expect(timers.pendingIds()).toEqual([]);
    const sweep = async (hhmm: string) => {
      await deliver('HEARTBEAT', { ...PHONE, ...on(hhmm) });
      await events.sweepProtection(at(hhmm));
      return (await events.all()).filter((e) => e.id !== id).map((e) => [e.type, e.priority, e.state]);
    };
    expect(await sweep('16:31')).toEqual([]);
    expect(await sweep('18:29')).toEqual([]);
    expect(await sweep('18:30')).toEqual([['COVERAGE_GAP', 3, 'DEVICE_PROMPT']]); // docs/07 S4.4: önce sesli ön eleme
  });

  it('S-B-107: telefon da yoksa (kapsama YOK) 60. dakikada operatöre; şarja konunca ön elemeli boşluk olarak sürer', async () => {
    await tel.setContacts(PERSON, [{ role: 'ELDER', phone: phone('2') }]);
    await deliver('OFF_BODY', { ...WATCH, ...on('12:00') });
    const [off] = await events.all();
    await events.sweepProtection(at('12:59'));
    expect((await events.get(off!.id)).state).toBe('DEVICE_PROMPT');
    await events.sweepProtection(at('13:00')); // S4.7
    expect((await events.get(off!.id)).state).toBe('OPERATOR_QUEUE');
    await deliver('CHARGE_START', { ...WATCH, ...on('13:05') });
    expect((await events.get(off!.id)).state).toBe('CLOSED');
    await new AbsorbedSourceService(h.db).onClosed(off!.id);
    await events.sweepProtection(at('13:06'));
    expect((await events.all()).filter((e) => e.state !== 'CLOSED')).toMatchObject([
      { type: 'COVERAGE_GAP', priority: 3, state: 'DEVICE_PROMPT' },
    ]);
  });
});
