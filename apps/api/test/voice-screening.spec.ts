import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { KafkaEnvelope, Signal } from '@yanimda/contracts';
import { t } from '@yanimda/messages';
import Ajv2020 from 'ajv/dist/2020';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { bus } from '../src/common/bus';
import { FieldCipher } from '../src/common/field-cipher';
import { InMemoryTimers } from '../src/common/timers/memory-timers';
import { ChainService } from '../src/modules/chain/chain.service';
import { LadderService } from '../src/modules/chain/ladder.service';
import { loadProcedures } from '../src/modules/chain/procedures';
import type { EventService } from '../src/modules/event/event.service';
import { loadRulePack, type Rule, type RulePack } from '../src/modules/event/rules.loader';
import { ProfileService } from '../src/modules/profile/profile.service';
import { queueRows } from '../src/modules/queue/queue-view';
import { RULES_DIR } from '../src/modules/rules/rules.service';
import { classifyScreening, type ScreeningConfig } from '../src/modules/screening/classify';
import { ScreeningWebhookController } from '../src/modules/screening/screening.controller';
import { ScreeningService } from '../src/modules/screening/screening.service';
import { cpaasSignature, screenTwiml } from '../src/modules/telephony/cpaas';
import { FAKE_CPAAS_TOKEN, FakeProvider } from '../src/modules/telephony/fake-cpaas';
import { TelephonyService } from '../src/modules/telephony/telephony.service';
import { TwilioProvider } from '../src/modules/telephony/twilio';
import { createHarness, type Harness, sig } from './support/harness';

/**
 * T-072 (D-12) otomatik sesli ön eleme. INACTIVITY ve WATCH_OFF (asla SOS/FALL): sessiz soru / bekleme cevapsızsa
 * kişiye CPaaS TTS araması ("evet" deyin veya 1'e basın). "evet/iyiyim/1" → olay OK kapanır (SYSTEM);
 * anlaşılmaz / yardım / cevapsız → operatör kuyruğu. Her sonuç kayıtlı; öğrenme modunda (ilk ay) OK sonuçlarından
 * örneklem operatöre CALLBACK olarak düşer (yanlış pozitif ölçümü).
 * Kabul: FakeProvider ile 3 senaryo (iyiyim → kapanır; anlaşılmaz → kuyruk; cevapsız → kuyruk).
 * Gerçek STT'de "evet" tanıma ≥ %95 (10 deneme) Twilio hesabı gerektirir (yapılmadı).
 *
 * Sahte sağlayıcıda numaranın son hanesi: 0 cevap yok, 1 meşgul, 9 hatalı, 8 açar ama sessiz, 7 "yardım edin",
 * 6 anlaşılmaz konuşma, 5 tuş 1, 4 düşük güvenli "evet", diğerleri "evet iyiyim".
 */
const ENV = { CPAAS_WEBHOOK_BASE: 'https://api.test', COUNTRY_CODE: 'TR' };
const PERSON = 'pp-screen';
const phone = (last: string) => `+90555000001${last}`;
const KEYS = `k1:${randomBytes(32).toString('base64')}`;

let h: Harness;
let timers: InMemoryTimers;
let events: EventService;
let fake: FakeProvider;
let tel: TelephonyService;
let screening: ScreeningService;
let transport: 'direct' | 'drop';

const BASE = loadRulePack('TR');
/** tr.yaml'dan türetilmiş paket; kural değişikliği testleri için. */
function packWith(fn: (rules: Rule[]) => void): RulePack {
  const p = structuredClone(BASE);
  fn(p.rules);
  return p;
}
const rule = (rules: Rule[], type: string) => rules.find((r) => r.type === type)!;

function setup(pack: RulePack = BASE, provider: 'fake' | 'off' = 'fake') {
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
  tel = new TelephonyService(h.db, h.outbox, provider === 'fake' ? fake : null, null, ENV);
  screening = new ScreeningService(h.db, tel, events);
  screening.onModuleInit();
}

beforeAll(async () => {
  h = await createHarness();
});
beforeEach(async () => {
  await h.reset();
  transport = 'direct';
  setup();
});
afterEach(async () => {
  await fake.screensSettled; // sahte aramanın webhook'ları sonraki teste taşmasın
});
afterAll(async () => {
  await h.close();
});

const deliver = (s: ReturnType<typeof sig>) =>
  bus.deliver<Signal>('signal.received', { payload: s } as unknown as KafkaEnvelope<Signal>);
const contacts = (person: string, list: { role: string; phone: string }[]) => tel.setContacts(person, list);
async function only() {
  const all = await events.all();
  expect(all).toHaveLength(1);
  return events.get(all[0]!.id);
}
const rowOf = async (eventId: string) =>
  (
    await h.rows<Record<string, unknown>>(
      'SELECT status, input, matched, confidence, call_status, sampled, provider_call_id, reason FROM event.voice_screening WHERE event_id = $1',
      [eventId],
    )
  )[0];
/** INACTIVITY olayı açar ve sessiz soruyu cevapsız bırakır (ön elemeyi başlatır). */
async function inactivityUnanswered(last: string, person = PERSON) {
  await contacts(person, [{ role: 'ELDER', phone: phone(last) }]);
  await deliver(sig('INACTIVITY', { protectedPersonId: person }));
  const ev = await only();
  await timers.fire(ev.id, 'silent-ask-expire');
  return ev.id;
}
const settle = () => fake.screensSettled;

describe('Kabul: FakeProvider ile 3 senaryo', () => {
  it('1) "evet iyiyim" → olay OK kapanır (SYSTEM), sonuç kayıtlı, zamanlayıcı yok', async () => {
    const id = await inactivityUnanswered('2');
    // arama sürerken olay hâlâ cihaz sorusunda; ön eleme süresi kadar uzatıldı, süre zamanlayıcısı kurulu
    const during = await events.get(id);
    expect(during.state).toBe('DEVICE_PROMPT');
    expect(new Date(during.devicePromptUntil!).getTime()).toBeGreaterThan(Date.now() + 60_000);
    expect(timers.pendingIds()).toEqual([`${id}.voice-screen-expire`]);
    expect(fake.screens).toEqual([{ to: phone('2'), text: t('V-SCREEN-ASK') }]);

    await settle();
    const ev = await events.get(id);
    expect(ev.state).toBe('CLOSED');
    expect(ev.confirmedOutcome).toBe('OK');
    const ok = ev.transitions.find((x) => x.to === 'CANCELLED_BY_USER')!;
    expect(ok.actorKind).toBe('SYSTEM');
    expect(ok.note).toBe('sesli ön eleme: iyiyim (SPEECH)');
    expect(ev.transitions.find((x) => x.to === 'CLOSED')!.actorKind).toBe('SYSTEM');
    expect(await rowOf(id)).toMatchObject({
      status: 'OK',
      input: 'SPEECH',
      matched: 'iyiyim',
      call_status: 'completed',
    });
    expect(timers.pendingIds()).toEqual([]);
    // yanlış alarm sayacına (kullanıcı iptali) yazılmaz: kişi sesle "iyiyim" dedi, olay OK teyitli
    const fa = await h.rows("SELECT 1 FROM event.outbox WHERE topic = 'event.false_alarm'");
    expect(fa).toEqual([]);
  });

  it('2) anlaşılmaz cevap → operatör kuyruğu', async () => {
    const id = await inactivityUnanswered('6');
    await settle();
    const ev = await events.get(id);
    expect(ev.state).toBe('OPERATOR_QUEUE');
    expect(ev.transitions.find((x) => x.to === 'ESCALATED')!.note).toBe('sesli ön eleme: anlaşılmadı');
    expect(await rowOf(id)).toMatchObject({ status: 'UNCLEAR', input: 'SPEECH', matched: null });
    expect(timers.pendingIds()).toEqual([]);
  });

  it('3) cevapsız arama → operatör kuyruğu', async () => {
    const id = await inactivityUnanswered('0');
    await settle();
    const ev = await events.get(id);
    expect(ev.state).toBe('OPERATOR_QUEUE');
    expect(ev.transitions.find((x) => x.to === 'ESCALATED')!.note).toBe('sesli ön eleme: cevapsız');
    expect(await rowOf(id)).toMatchObject({ status: 'NO_ANSWER', call_status: 'no-answer', input: null });
  });
});

describe('Diğer sonuçlar', () => {
  it.each([
    ['5', 'OK', 'DTMF', 'CLOSED'],
    ['8', 'NO_ANSWER', null, 'OPERATOR_QUEUE'],
    ['7', 'HELP', 'SPEECH', 'OPERATOR_QUEUE'],
    ['4', 'UNCLEAR', 'SPEECH', 'OPERATOR_QUEUE'],
    ['3', 'UNCLEAR', 'SPEECH', 'OPERATOR_QUEUE'], // "Evet, buyurun": telefonu açma sözü, kabul değil
    ['1', 'NO_ANSWER', null, 'OPERATOR_QUEUE'],
    ['9', 'FAILED', null, 'OPERATOR_QUEUE'],
  ])('son hane %s → %s (%s) → %s', async (last, status, input, state) => {
    const id = await inactivityUnanswered(last);
    await settle();
    expect(await rowOf(id)).toMatchObject({ status, input });
    expect((await events.get(id)).state).toBe(state);
  });

  it('gather yanıtı sonuca göre katalogdan TwiML: OK teşekkür, diğerleri operatör arayacak', async () => {
    const id = await inactivityUnanswered('2');
    await settle();
    const [{ id: sid }] = await h.rows<{ id: string }>('SELECT id FROM event.voice_screening WHERE event_id = $1', [
      id,
    ]);
    const ok = await screening.webhook('gather', sid, { Digits: '1' });
    expect(ok).toContain(t('V-SCREEN-OK'));
    expect(ok).toContain('<Hangup/>');
    const help = await screening.webhook('gather', sid, { SpeechResult: 'yardım' });
    expect(help).toContain(t('V-SCREEN-HELP'));
    // tekrar teslim: ilk sonuç kalır
    expect(await rowOf(id)).toMatchObject({ status: 'OK', input: 'SPEECH' });
    expect((await events.get(id)).state).toBe('CLOSED');
  });

  it('bilinmeyen ön eleme kimliği → boş TwiML', async () => {
    expect(await screening.webhook('gather', '018f0000-0000-7000-8000-000000000000', { Digits: '1' })).toContain(
      '<Response/>',
    );
  });
});

describe('Güvenlik ağları (olay kaybı sıfır)', () => {
  it('webhook hiç gelmezse süre dolunca cevapsız → kuyruk, arama kapatılır', async () => {
    transport = 'drop';
    const id = await inactivityUnanswered('2');
    await timers.fire(id, 'voice-screen-expire');
    const ev = await events.get(id);
    expect(ev.state).toBe('OPERATOR_QUEUE');
    expect(ev.transitions.find((x) => x.to === 'ESCALATED')!.note).toBe('sesli ön eleme: cevapsız');
    expect(await rowOf(id)).toMatchObject({ status: 'NO_ANSWER', reason: 'TIMEOUT' });
    expect(fake.hungUp).toHaveLength(1);
    // geç gelen webhook olayı değiştirmez
    const [{ id: sid }] = await h.rows<{ id: string }>('SELECT id FROM event.voice_screening WHERE event_id = $1', [
      id,
    ]);
    await screening.webhook('gather', sid, { Digits: '1' });
    expect((await events.get(id)).state).toBe('OPERATOR_QUEUE');
  });

  it('arama başlatılamazsa hemen kuyruk (FAILED)', async () => {
    fake.screenCall = async () => {
      throw new Error('sağlayıcı 500');
    };
    const id = await inactivityUnanswered('2');
    expect((await events.get(id)).state).toBe('OPERATOR_QUEUE');
    expect(await rowOf(id)).toMatchObject({ status: 'FAILED' });
    expect((await events.get(id)).transitions.find((x) => x.to === 'ESCALATED')!.note).toBe(
      'sesli ön eleme: aranamadı',
    );
  });

  it('ön eleme sürerken saatten "iyiyim" → yanlış alarm kapanışı, ön eleme iptal, arama kapatılır', async () => {
    transport = 'drop';
    const id = await inactivityUnanswered('2');
    await deliver(sig('OK', { protectedPersonId: PERSON }));
    expect((await events.get(id)).state).toBe('CLOSED');
    expect(await rowOf(id)).toMatchObject({ status: 'CANCELLED' });
    expect(fake.hungUp).toHaveLength(1);
    expect(timers.pendingIds()).toEqual([]);
  });

  it('ön eleme sürerken SOS → P1 kuyruk, ön eleme iptal', async () => {
    transport = 'drop';
    const id = await inactivityUnanswered('2');
    await deliver(sig('SOS', { protectedPersonId: PERSON }));
    const ev = await events.get(id);
    expect(ev).toMatchObject({ state: 'OPERATOR_QUEUE', priority: 1 });
    expect(await rowOf(id)).toMatchObject({ status: 'CANCELLED' });
  });

  it('tarama: süre + pay geçince ön eleme bekleyen olay da yükseltilir', async () => {
    transport = 'drop';
    const id = await inactivityUnanswered('2');
    expect(await events.recoverOverdue(-10 * 60_000)).toBe(1);
    expect((await events.get(id)).state).toBe('OPERATOR_QUEUE');
  });

  it('olay başına bir ön eleme: aynı zamanlayıcı ikinci kez gelirse yeni arama yok', async () => {
    transport = 'drop';
    const id = await inactivityUnanswered('2');
    await timers.fire(id, 'silent-ask-expire');
    expect(fake.screens).toHaveLength(1);
    expect((await events.get(id)).state).toBe('DEVICE_PROMPT');
  });

  it('kişinin telefonu/saat numarası yoksa ön elemesiz kuyruk', async () => {
    await deliver(sig('INACTIVITY', { protectedPersonId: PERSON }));
    const ev = await only();
    await timers.fire(ev.id, 'silent-ask-expire');
    expect((await events.get(ev.id)).state).toBe('OPERATOR_QUEUE');
    expect(fake.screens).toEqual([]);
    expect(await rowOf(ev.id)).toBeUndefined();
  });

  it('telefon numarası yoksa saatin numarası aranır (LTE saat)', async () => {
    await contacts(PERSON, [{ role: 'WATCH', phone: phone('3') }]);
    await deliver(sig('INACTIVITY', { protectedPersonId: PERSON }));
    const ev = await only();
    await timers.fire(ev.id, 'silent-ask-expire');
    expect(fake.screens.map((s) => s.to)).toEqual([phone('3')]);
  });

  it('telefoni kapalıysa (CPAAS_PROVIDER=off) ön elemesiz kuyruk', async () => {
    setup(BASE, 'off');
    await contacts(PERSON, [{ role: 'ELDER', phone: phone('2') }]);
    await deliver(sig('INACTIVITY', { protectedPersonId: PERSON }));
    const ev = await only();
    await timers.fire(ev.id, 'silent-ask-expire');
    expect((await events.get(ev.id)).state).toBe('OPERATOR_QUEUE');
  });

  it('kuralda kapalıysa ön elemesiz kuyruk', async () => {
    setup(packWith((r) => (rule(r, 'INACTIVITY').autoVoiceScreening!.enabled = false)));
    const id = await inactivityUnanswered('2');
    expect((await events.get(id)).state).toBe('OPERATOR_QUEUE');
    expect(fake.screens).toEqual([]);
  });

  it('numara audit/outbox/ön eleme satırına yazılmaz', async () => {
    const id = await inactivityUnanswered('2');
    await settle();
    const dump = JSON.stringify([
      await h.rows('SELECT * FROM audit.log WHERE entity_id = $1', [id]),
      await h.rows('SELECT envelope FROM event.outbox'),
      await h.rows('SELECT * FROM event.voice_screening'),
    ]);
    expect(dump).not.toContain(phone('2'));
    expect(dump).toContain('event.voice_screening_started');
  });
});

describe('Asla SOS/FALL', () => {
  it('FALL: paket ön eleme açsa bile soru cevapsız → doğrudan kuyruk', async () => {
    setup(
      packWith((r) => {
        rule(r, 'FALL').autoVoiceScreening = { ...rule(r, 'INACTIVITY').autoVoiceScreening! };
      }),
    );
    await contacts(PERSON, [{ role: 'ELDER', phone: phone('2') }]);
    await deliver(sig('FALL', { protectedPersonId: PERSON }));
    const ev = await only();
    await timers.fire(ev.id, 'prompt-expire');
    expect((await events.get(ev.id)).state).toBe('OPERATOR_QUEUE');
    expect(fake.screens).toEqual([]);
  });

  it('SOS: doğrudan kuyruk, arama yok', async () => {
    await contacts(PERSON, [{ role: 'ELDER', phone: phone('2') }]);
    await deliver(sig('SOS', { protectedPersonId: PERSON }));
    expect((await only()).state).toBe('OPERATOR_QUEUE');
    expect(fake.screens).toEqual([]);
  });

  it("kural şeması SOS/FALL'da autoVoiceScreening'i reddeder; tr.yaml geçerli", () => {
    const ajv = new Ajv2020({ allErrors: true });
    const validate = ajv.compile(JSON.parse(readFileSync(join(RULES_DIR, 'schema.json'), 'utf8')));
    expect(validate(BASE)).toBe(true);
    const bad = packWith((r) => {
      rule(r, 'SOS').autoVoiceScreening = { ...rule(r, 'INACTIVITY').autoVoiceScreening! };
    });
    expect(validate(bad)).toBe(false);
    const badFall = packWith((r) => {
      rule(r, 'FALL').autoVoiceScreening = { ...rule(r, 'INACTIVITY').autoVoiceScreening! };
    });
    expect(validate(badFall)).toBe(false);
  });
});

describe('WATCH_OFF', () => {
  it('saat takılmadı → ön eleme; "evet" olayı KAPATMAZ: hatırlatma + bekleme uzar; ikinci dolumda operatör (bulgu 7)', async () => {
    await contacts(PERSON, [{ role: 'ELDER', phone: phone('2') }]);
    await deliver(sig('OFF_BODY', { protectedPersonId: PERSON, occurredAt: '2026-11-10T09:00:00.000Z' }));
    const ev = await only();
    expect(ev.type).toBe('WATCH_OFF');
    await timers.fire(ev.id, 'watch-off-operator');
    expect(fake.screens).toHaveLength(1);
    await settle();
    const waiting = await events.get(ev.id);
    expect(waiting).toMatchObject({ state: 'DEVICE_PROMPT' });
    expect(new Date(waiting.devicePromptUntil!).getTime()).toBeGreaterThan(Date.now() + 119 * 60_000);
    expect(timers.pendingIds()).toContain(`${ev.id}.watch-off-operator`);
    const codes = (
      await h.rows<{ envelope: { payload: { code: string; audience: string } } }>(
        "SELECT envelope FROM event.outbox WHERE topic = 'notify.requested'",
      )
    ).map((r) => `${r.envelope.payload.audience}:${r.envelope.payload.code}`);
    expect(codes).toContain('ELDER:P-WATCH-OFF-2H');

    // Uzatılan bekleme de dolarsa ikinci ön eleme yok → operatör kuyruğu.
    await timers.fire(ev.id, 'watch-off-operator');
    expect(fake.screens).toHaveLength(1);
    expect(await events.get(ev.id)).toMatchObject({ state: 'OPERATOR_QUEUE' });
  });

  it('ön eleme "evet" sonrası saat takılınca olay kendiliğinden kapanır', async () => {
    await contacts(PERSON, [{ role: 'ELDER', phone: phone('2') }]);
    await deliver(sig('OFF_BODY', { protectedPersonId: PERSON, occurredAt: '2026-11-10T09:00:00.000Z' }));
    const ev = await only();
    await timers.fire(ev.id, 'watch-off-operator');
    await settle();
    await deliver(sig('ON_BODY', { protectedPersonId: PERSON }));
    expect(await events.get(ev.id)).toMatchObject({ state: 'CLOSED', confirmedOutcome: 'OK' });
  });
});

describe('Öğrenme modu ve operatör örneklemesi (ilk ay)', () => {
  let profile: ProfileService;
  const person = async () =>
    (await profile.create({ kind: 'FAMILY', id: 'fam-1' }, { displayName: 'Ayşe Y.' }, new Date())).id;
  beforeEach(() => {
    profile = new ProfileService(h.db, new FieldCipher(KEYS), undefined, null);
  });

  it('öğrenme modunda önce 2. sessiz soru, sonra ön eleme', async () => {
    const id = await person();
    await contacts(id, [{ role: 'ELDER', phone: phone('6') }]);
    await deliver(sig('INACTIVITY', { protectedPersonId: id }));
    const ev = await only();
    await timers.fire(ev.id, 'silent-ask-expire');
    expect(fake.screens).toEqual([]);
    expect(timers.pendingIds()).toEqual([`${ev.id}.learning-ask-expire`]);
    await timers.fire(ev.id, 'learning-ask-expire');
    expect(fake.screens).toHaveLength(1);
    await settle();
    expect((await events.get(ev.id)).state).toBe('OPERATOR_QUEUE');
  });

  it('örnekleme oranı 1: OK sonucu operatöre CALLBACK (P4) olarak düşer; istatistikte görünür', async () => {
    setup(packWith((r) => (rule(r, 'INACTIVITY').autoVoiceScreening!.operatorSampleRate = 1)));
    const id = await person();
    await contacts(id, [{ role: 'ELDER', phone: phone('2') }]);
    await deliver(sig('INACTIVITY', { protectedPersonId: id }));
    const [first] = await events.all();
    await timers.fire(first!.id, 'silent-ask-expire');
    await timers.fire(first!.id, 'learning-ask-expire');
    await settle();
    expect((await events.get(first!.id)).state).toBe('CLOSED');
    expect(await rowOf(first!.id)).toMatchObject({ status: 'OK', sampled: true });
    const cb = await events.get((await events.all()).find((e) => e.type === 'CALLBACK')!.id);
    expect(cb).toMatchObject({ priority: 4, state: 'OPERATOR_QUEUE' });
    expect(cb.transitions[0]!.note).toBe('sesli ön eleme örneklemesi');

    // operatör geri arar, kişi aslında iyi değil → yanlış pozitif
    await events.claim(cb.id, 'op-1');
    await events.closeByOperator(cb.id, 'op-1', 'EMERGENCY');
    const s = await screening.stats(new Date(Date.now() - 3600_000));
    expect(s).toMatchObject({
      total: 1,
      byResult: { OK: 1 },
      sampled: 1,
      sampleReviewed: 1,
      sampleFalsePositive: 1,
    });
  });

  it('öğrenme modu dışında örneklem yok (oran 1 olsa da)', async () => {
    setup(packWith((r) => (rule(r, 'INACTIVITY').autoVoiceScreening!.operatorSampleRate = 1)));
    const id = await inactivityUnanswered('2');
    await settle();
    expect(await rowOf(id)).toMatchObject({ status: 'OK', sampled: false });
    expect((await events.all()).filter((e) => e.type === 'CALLBACK')).toEqual([]);
  });
});

describe('classifyScreening (saf)', () => {
  const cfg: ScreeningConfig = {
    // Tablo gerçek kural paketinin sözleriyle koşar.
    acceptIf: rule(BASE.rules, 'INACTIVITY').autoVoiceScreening!.acceptIf,
    helpIf: rule(BASE.rules, 'INACTIVITY').autoVoiceScreening!.helpIf!,
    acceptDigits: rule(BASE.rules, 'INACTIVITY').autoVoiceScreening!.acceptDigits!,
    helpDigits: rule(BASE.rules, 'INACTIVITY').autoVoiceScreening!.helpDigits!,
    harmlessWords: rule(BASE.rules, 'INACTIVITY').autoVoiceScreening!.harmlessWords!,
    minConfidence: rule(BASE.rules, 'INACTIVITY').autoVoiceScreening!.minConfidence!,
  };
  it('kural paketi: yalnız "iyiyim" kabul, güven 0,6; iki ön eleme aynı sözleri kullanır', () => {
    expect(cfg).toMatchObject({ acceptIf: ['iyiyim'], minConfidence: 0.6 });
    const vital = rule(BASE.rules, 'HEART_ANOMALY').autoVoiceScreening!;
    expect(vital).toMatchObject({ acceptIf: cfg.acceptIf, helpIf: cfg.helpIf, minConfidence: 0.6, speech: true });
    expect(vital.harmlessWords).toEqual(cfg.harmlessWords);
  });
  it('T-113: zararsız sözcük listesi yokken (dağıtımdan önce açılmış arama) yalnız kabul sözünün kendisi OK', () => {
    const old = { ...cfg, harmlessWords: undefined };
    const r = (SpeechResult: string) => classifyScreening({ SpeechResult, Confidence: '0.9' }, old).status;
    expect([r('İyiyim.'), r('iyiyim iyiyim'), r('evet iyiyim')]).toEqual(['OK', 'OK', 'UNCLEAR']);
  });
  it.each([
    [{ Digits: '1' }, 'OK', 'DTMF', '1'],
    [{ Digits: '2' }, 'HELP', 'DTMF', '2'], // "Yardım gerekiyorsa 2'ye basın."
    [{ Digits: '7' }, 'UNCLEAR', 'DTMF', null],
    [{ SpeechResult: 'EVET.', Confidence: '0.9' }, 'UNCLEAR', 'SPEECH', null],
    [{ SpeechResult: 'Evet, buyurun', Confidence: '0.95' }, 'UNCLEAR', 'SPEECH', null],
    [{ SpeechResult: 'Alo, efendim', Confidence: '0.95' }, 'UNCLEAR', 'SPEECH', null],
    [{ SpeechResult: 'İYİYİM', Confidence: '0.6' }, 'OK', 'SPEECH', 'iyiyim'],
    [{ SpeechResult: 'iyiyim', Confidence: '0.59' }, 'UNCLEAR', 'SPEECH', null],
    // E1: yardım sözü her zaman kabulden önce.
    [{ SpeechResult: 'evet düştüm', Confidence: '0.9' }, 'HELP', 'SPEECH', 'düştüm'],
    [{ SpeechResult: 'iyiyim ama düşdüm', Confidence: '0.9' }, 'HELP', 'SPEECH', 'düşdüm'],
    [{ SpeechResult: 'Ambulans çağırın', Confidence: '0.4' }, 'HELP', 'SPEECH', 'ambulans'],
    [{ SpeechResult: 'iyiyim göğsümde ağrı var', Confidence: '0.9' }, 'HELP', 'SPEECH', 'ağrı'],
    [{ SpeechResult: 'ağrım var', Confidence: '0.9' }, 'HELP', 'SPEECH', 'ağrı'],
    [{ SpeechResult: 'yerden kalkamıyorum', Confidence: '0.9' }, 'HELP', 'SPEECH', 'kalkamıyorum'],
    [{ SpeechResult: 'nefes alamıyorum', Confidence: '0.9' }, 'HELP', 'SPEECH', 'nefes'],
    [{ SpeechResult: 'çok fenayım', Confidence: '0.9' }, 'HELP', 'SPEECH', 'fena'],
    [{ SpeechResult: 'hastayım', Confidence: '0.9' }, 'HELP', 'SPEECH', 'hasta'],
    [{ SpeechResult: 'kan var', Confidence: '0.9' }, 'HELP', 'SPEECH', 'kan'],
    [{ SpeechResult: 'İyiyim kızım', Confidence: '0.8' }, 'OK', 'SPEECH', 'iyiyim'],
    [{ SpeechResult: 'Evet, çok iyiyim teşekkür ederim', Confidence: '0.8' }, 'OK', 'SPEECH', 'iyiyim'],
    // T-113 (S-B-102): listede olmayan her sözcük operatöre düşürür.
    [{ SpeechResult: 'iyiyim ama başım dönüyor', Confidence: '0.9' }, 'UNCLEAR', 'SPEECH', null],
    [{ SpeechResult: 'iyiyim diyemem', Confidence: '0.9' }, 'UNCLEAR', 'SPEECH', null],
    [{ SpeechResult: 'iyiyimdir', Confidence: '0.9' }, 'UNCLEAR', 'SPEECH', null],
    [{ SpeechResult: 'iyi değilim', Confidence: '0.9' }, 'HELP', 'SPEECH', 'değil'],
    [{ SpeechResult: 'evet ama yardım lazım', Confidence: '0.9' }, 'HELP', 'SPEECH', 'yardım'],
    [{ SpeechResult: 'Hayır', Confidence: '0.2' }, 'HELP', 'SPEECH', 'hayır'],
    [{ SpeechResult: 'evet', Confidence: '0.3' }, 'UNCLEAR', 'SPEECH', null],
    [{ SpeechResult: 'iyiyim' }, 'UNCLEAR', 'SPEECH', null], // güven değeri yok: kabul edilmez
    [{ SpeechResult: 'niyiyim', Confidence: '0.9' }, 'UNCLEAR', 'SPEECH', null],
    [{ SpeechResult: '' }, 'NO_ANSWER', null, null],
    [{}, 'NO_ANSWER', null, null],
  ])('%j → %s', (p, status, input, matched) => {
    expect(classifyScreening(p as Record<string, string>, cfg)).toMatchObject({ status, input, matched });
  });
});

describe('Webhook ucu ve Twilio', () => {
  it('imzasız/bozuk imza 403; geçerli imza işlenir', async () => {
    transport = 'drop';
    const id = await inactivityUnanswered('2');
    const [{ id: sid }] = await h.rows<{ id: string }>('SELECT id FROM event.voice_screening WHERE event_id = $1', [
      id,
    ]);
    const ctrl = new ScreeningWebhookController(screening, tel);
    const path = `/v1/webhooks/screening/gather?s=${sid}`;
    const body = { Digits: '1' };
    const res = { setHeader: () => undefined };
    await expect(ctrl.webhook('gather', sid, body, 'bozuk', { originalUrl: path }, res)).rejects.toMatchObject({
      status: 403,
    });
    const sigOk = cpaasSignature(FAKE_CPAAS_TOKEN, `${ENV.CPAAS_WEBHOOK_BASE}${path}`, body);
    await expect(ctrl.webhook('nope', sid, body, sigOk, { originalUrl: path }, res)).rejects.toMatchObject({
      status: 404,
    });
    const twiml = await ctrl.webhook('gather', sid, body, sigOk, { originalUrl: path }, res);
    expect(twiml).toContain(t('V-SCREEN-OK'));
    expect((await events.get(id)).state).toBe('CLOSED');
  });

  it('TwiML iki aşama: soru okunurken yalnız tuş, sonra konuşma + tuş; bir kez baştan, boşta da action çağrılır', () => {
    const x = screenTwiml({
      ask: t('V-SCREEN-ASK'),
      listen: t('V-SCREEN-LISTEN'),
      gatherUrl: 'https://api.test/v1/webhooks/screening/gather?s=1&x=2',
      hints: ['iyiyim', 'yardım'],
      digits: 1,
    });
    const g = x.match(/<Gather [^>]*>.*?<\/Gather>/g)!;
    expect(g.map((y) => /input="([^"]+)"/.exec(y)![1])).toEqual(['dtmf', 'dtmf speech', 'dtmf', 'dtmf speech']);
    // Soru, konuşma dinlenirken okunmaz: "iyiyim deyin" kendi sesimizden kabul sayılmasın.
    for (const y of g.filter((z) => z.includes('speech'))) {
      expect(y).not.toContain('iyiyim deyin');
      expect(y).toContain('Sizi dinliyorum.');
      expect(y).toContain('hints="iyiyim, yardım"');
      expect(y).toContain('language="tr-TR"');
    }
    expect(g[0]).toContain('iyiyim deyin');
    expect(x.match(/actionOnEmptyResult="true"/g)).toHaveLength(1);
    expect(g[3]).toContain('actionOnEmptyResult="true"');
    expect(g.every((y) => y.includes('numDigits="1"') && y.includes('s=1&amp;x=2'))).toBe(true);
    expect(x).toContain('1&apos;e basın');
  });

  it('speech: false → yalnız tuş dinlenir, soru "iyiyim deyin" demez', async () => {
    const x = screenTwiml({
      ask: 'soru',
      gatherUrl: 'https://api.test/g',
      hints: ['iyiyim'],
      digits: 1,
      speech: false,
    });
    expect(x.match(/<Gather /g)).toHaveLength(2);
    expect(x).not.toContain('speech');
    expect(x).not.toContain('hints');
    expect(x).toContain('actionOnEmptyResult="true"');

    setup(packWith((r) => (rule(r, 'INACTIVITY').autoVoiceScreening!.speech = false)));
    const id = await inactivityUnanswered('2');
    await settle();
    expect(fake.screens).toEqual([{ to: phone('2'), text: t('V-SCREEN-ASK-KEYS') }]);
    expect(await rowOf(id)).toMatchObject({ status: 'OK', input: 'DTMF', matched: '1' });
  });

  it('tuşlu soruda 2 → yardım istedi: operatör kartında ve istatistikte "anlaşılmadı" değil', async () => {
    setup(packWith((r) => (rule(r, 'INACTIVITY').autoVoiceScreening!.speech = false)));
    const id = await inactivityUnanswered('7'); // sahte sağlayıcı 2'ye basar
    await settle();
    const ev = await events.get(id);
    expect(ev.state).toBe('OPERATOR_QUEUE');
    expect(ev.transitions.find((x) => x.to === 'ESCALATED')!.note).toBe('sesli ön eleme: yardım istedi');
    expect(await rowOf(id)).toMatchObject({ status: 'HELP', input: 'DTMF', matched: '2' });
    expect((await screening.stats(new Date(Date.now() - 3600_000))).byResult.HELP).toBe(1);
  });

  it('TwilioProvider.screenCall: arama TwiML ile, durum geri çağrısı, numara gövdede yalnız To', async () => {
    const reqs: { url: string; body: URLSearchParams }[] = [];
    const http = (async (url: string, init: { body: URLSearchParams }) => {
      reqs.push({ url, body: init.body });
      return new Response(JSON.stringify({ sid: 'CA123' }), { status: 201 });
    }) as unknown as typeof fetch;
    const tw = new TwilioProvider({ accountSid: 'AC1', authToken: 'tok', from: '+902120000001' }, http);
    const r = await tw.screenCall({
      screeningId: 's1',
      to: '+905550000012',
      ask: 'soru',
      hints: ['evet'],
      digits: 1,
      ringTimeoutSec: 25,
      urls: { gather: 'https://api.test/g', status: 'https://api.test/s' },
    });
    expect(r).toEqual({ providerCallId: 'CA123' });
    const b = reqs[0]!.body;
    expect(reqs[0]!.url).toMatch(/\/Accounts\/AC1\/Calls\.json$/);
    expect(b.get('To')).toBe('+905550000012');
    expect(b.get('StatusCallback')).toBe('https://api.test/s');
    expect(b.getAll('StatusCallbackEvent')).toEqual(['initiated', 'ringing', 'answered', 'completed']);
    expect(b.get('Timeout')).toBe('25');
    expect(b.get('Twiml')).toContain('<Gather ');
  });
});

describe('T-102: kişi otomatik aramada yardım istedi → P1, kuyruğun başı, 112 süresi SOS gibi', () => {
  const raised = (id: string) =>
    h.rows<{ data: Record<string, unknown> }>(
      "SELECT data FROM audit.log WHERE entity_id = $1 AND action = 'event.priority_raised'",
      [id],
    );
  const queue = async () => queueRows((await events.queuePage({ limit: 50, offset: 0 })).items, BASE);
  /** WATCH_OFF beklemesi dolar, ön eleme araması başlar. */
  async function watchOff(last: string, person = PERSON) {
    await contacts(person, [{ role: 'ELDER', phone: phone(last) }]);
    await deliver(sig('OFF_BODY', { protectedPersonId: person, occurredAt: '2026-11-10T09:00:00.000Z' }));
    const ev = (await events.all()).find((e) => e.protectedPersonId === person)!;
    await timers.fire(ev.id, 'watch-off-operator');
    return ev.id;
  }

  it('hareketsizlik (P2): öncelik 1, neden HELP_ASKED, not operatöre görünür; 112 sınırı kuyruğa düşüşten 180 sn', async () => {
    const id = await inactivityUnanswered('7');
    await settle();
    const ev = await events.get(id);
    expect(ev).toMatchObject({ state: 'OPERATOR_QUEUE', priority: 1, headOfQueue: true, type: 'INACTIVITY' });
    expect(ev.notes.map((n) => n.code)).toEqual(['O-NOTE-HELP-ASKED']);
    expect((await raised(id)).map((r) => r.data)).toEqual([{ from: 2, to: 1, reason: 'HELP_ASKED' }]);
    const [row] = await queue();
    expect(Date.parse(row!.call112DeadlineAt!) - Date.parse(ev.escalatedAt!)).toBe(180_000);
  });

  it('kapsama ve saat olayında zincire 112 adımı ve otomatik cevap girer; "iyi" ve anlaşılmayan cevapta öncelik aynı', async () => {
    const id = await watchOff('7');
    await settle();
    expect(await events.get(id)).toMatchObject({ type: 'WATCH_OFF', priority: 1, state: 'OPERATOR_QUEUE' });
    const chain = new ChainService(h.db, events, loadProcedures());
    const r = await chain.claim(id, 'op-1');
    expect(r.chain!.steps.map((s) => s.kind)).toEqual(['CALL_PHONE', 'CALL_CONTACT', 'CALL_112']);
    expect(r.chain!.steps[0]!.autoAnswerSec).toBe(10);
    expect(r.ladder.call112DeadlineSec).toBe(180);

    const other = await watchOff('6', 'pp-other');
    await settle();
    expect(await events.get(other)).toMatchObject({ priority: 3, state: 'OPERATOR_QUEUE', notes: [] });
  });

  it('kuyrukta daha önce bekleyen SOS’un önünde; amir 112 uyarısı 180 sn sonra', async () => {
    await deliver(sig('SOS', { protectedPersonId: 'pp-sos' }));
    const id = await watchOff('7');
    await settle();
    expect((await queue())[0]!.eventId).toBe(id);
    const ladder = new LadderService(h.db, h.outbox);
    const codes = async () =>
      (
        await h.rows<{ code: string }>('SELECT code FROM event.supervisor_alert WHERE event_id = $1 ORDER BY code', [
          id,
        ])
      ).map((x) => x.code);
    const at = Date.parse((await events.get(id)).escalatedAt!);
    await ladder.sweep(new Date(at + 60_000));
    expect(await codes()).toEqual([]);
    await ladder.sweep(new Date(at + 181_000));
    expect(await codes()).toEqual(expect.arrayContaining(['O-112-DEADLINE', 'O-P1-UNCLAIMED']));
  });

  it('yardım istenen olay kendiliğinden kapanmaz: saat takıldı, sistem geri çekmesi', async () => {
    const id = await watchOff('7');
    await settle();
    await deliver(sig('ON_BODY', { protectedPersonId: PERSON }));
    expect(await events.closeBySystem(id, 'OK', 'kapsama geri geldi')).toBe(false);
    expect((await events.get(id)).state).toBe('OPERATOR_QUEUE');
  });

  it('ulaşılamadı diye 112 aranmadan kapatılırsa amir haberdar olur', async () => {
    const id = await watchOff('7');
    await settle();
    await events.claim(id, 'op-1');
    await events.closeByOperator(id, 'op-1', 'UNREACHABLE', 'açmadı');
    const alerts = await h.rows<{ envelope: { payload: { code: string } } }>(
      "SELECT envelope FROM event.outbox WHERE topic = 'supervisor.alert'",
    );
    expect(alerts.map((a) => a.envelope.payload.code)).toContain('O-CLOSE-UNREACHABLE-NO-112');
  });

  it('süre dolup olay kuyruğa düştükten sonra gelen "yardım" da yükseltir; saat o andan başlar, aileye acil bildirim', async () => {
    transport = 'drop';
    const id = await inactivityUnanswered('2');
    await timers.fire(id, 'voice-screen-expire');
    const old = new Date(Date.now() - 600_000);
    await h.rows('UPDATE event.event SET escalated_at = $2 WHERE id = $1', [id, old]);
    const [{ id: sid }] = await h.rows<{ id: string }>('SELECT id FROM event.voice_screening WHERE event_id = $1', [
      id,
    ]);
    for (let i = 0; i < 2; i++) await screening.webhook('gather', sid, { Digits: '2' });
    const ev = await events.get(id);
    expect(ev).toMatchObject({ priority: 1, headOfQueue: true });
    expect(Date.parse(ev.escalatedAt!)).toBeGreaterThan(old.getTime() + 500_000);
    expect(ev.notes).toHaveLength(1);
    expect(await raised(id)).toHaveLength(1);
    const notices = await h.rows<{ envelope: { payload: { code: string } } }>(
      "SELECT envelope FROM event.outbox WHERE topic = 'notify.requested'",
    );
    expect(notices.map((n) => n.envelope.payload.code)).toEqual(['F-EVT-SOS']);
    // SOS sonradan gelse de işleyen 112 süresi baştan başlamaz.
    await deliver(sig('SOS', { protectedPersonId: PERSON }));
    expect(await events.get(id)).toMatchObject({ type: 'SOS', escalatedAt: ev.escalatedAt });
  });
});

describe('T-092 değer olayları (S6.4, S8.5): P3 → V-VITAL-ASK ön eleme, P2 atlar', () => {
  const vital = async (
    type: 'HEART_ANOMALY' | 'SPO2_LOW',
    last: string | null,
    o: { priority?: 2 | 3; headOfQueue?: boolean } = {},
  ) => {
    if (last) await contacts(PERSON, [{ role: 'ELDER', phone: phone(last) }]);
    const id = await events.raiseVital(type, {
      protectedPersonId: PERSON,
      sourceId: `vital:${type}:${o.priority ?? 3}`,
      note: 'değer kuralı',
      priority: o.priority ?? 3,
      ...(o.headOfQueue ? { headOfQueue: true } : {}),
    });
    expect(id).toBeTruthy();
    return id!;
  };

  it('P3 düşük/yüksek nabız: önce kişiye V-VITAL-ASK; "evet iyiyim" → OK kapanır (SYSTEM)', async () => {
    const id = await vital('HEART_ANOMALY', '2');
    const during = await events.get(id);
    expect(during).toMatchObject({ state: 'DEVICE_PROMPT', priority: 3 });
    expect(timers.pendingIds()).toEqual([`${id}.voice-screen-expire`]);
    expect(fake.screens).toEqual([{ to: phone('2'), text: t('V-VITAL-ASK') }]);
    await settle();
    const ev = await events.get(id);
    expect(ev).toMatchObject({ state: 'CLOSED', confirmedOutcome: 'OK' });
    expect(ev.transitions.find((x) => x.to === 'CANCELLED_BY_USER')!.actorKind).toBe('SYSTEM');
    expect(await rowOf(id)).toMatchObject({ status: 'OK' });
  });

  it('P3 oksijen: "yardım edin" → operatör kuyruğu (merdiven sürer)', async () => {
    const id = await vital('SPO2_LOW', '7');
    await settle();
    const ev = await events.get(id);
    expect(ev.state).toBe('OPERATOR_QUEUE');
    expect(await rowOf(id)).toMatchObject({ status: 'HELP' });
  });

  it('P3 cevapsız → operatör kuyruğu', async () => {
    const id = await vital('HEART_ANOMALY', '0');
    await settle();
    expect((await events.get(id)).state).toBe('OPERATOR_QUEUE');
    expect(await rowOf(id)).toMatchObject({ status: 'NO_ANSWER' });
  });

  it('P2 kombinasyonu (oksijen + nabız ≥120) ve kuyruğun başına alınan → ön eleme yok, doğrudan kuyruk', async () => {
    const a = await vital('SPO2_LOW', '2', { priority: 2 });
    expect(await events.get(a)).toMatchObject({ state: 'OPERATOR_QUEUE', priority: 2 });
    await h.reset();
    setup();
    const b = await vital('HEART_ANOMALY', '2', { priority: 2, headOfQueue: true });
    expect(await events.get(b)).toMatchObject({ state: 'OPERATOR_QUEUE', headOfQueue: true });
    expect(fake.screens).toEqual([]);
    expect(await rowOf(b)).toBeUndefined();
  });

  it('kişinin telefonu yok / CPaaS kapalı → ön eleme yapılamaz, olay kaybolmaz: kuyruk', async () => {
    const a = await vital('HEART_ANOMALY', null);
    expect((await events.get(a)).state).toBe('OPERATOR_QUEUE');
    await h.reset();
    setup(BASE, 'off');
    const b = await vital('SPO2_LOW', '2');
    expect((await events.get(b)).state).toBe('OPERATOR_QUEUE');
  });

  it('ön eleme sürerken saatten gelen "iyiyim" olayı kapatmaz (soru kişiye sesle soruldu)', async () => {
    transport = 'drop'; // arama sonucu gelmesin
    const id = await vital('HEART_ANOMALY', '2');
    await deliver(sig('OK', { protectedPersonId: PERSON }));
    expect((await events.get(id)).state).toBe('DEVICE_PROMPT');
  });
});
