import { generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { Logger, Module } from '@nestjs/common';
import { ModuleRef, NestFactory } from '@nestjs/core';
import type { EventState, EventType, KafkaEnvelope, Signal } from '@yanimda/contracts';
import { t } from '@yanimda/messages';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { bus } from '../src/common/bus';
import { InMemoryTimers } from '../src/common/timers/memory-timers';
import { CONSUMER_ACCOUNTS } from '../src/modules/billing/billing.service';
import { DevicePush } from '../src/modules/device/device-push';
import { RecordingPush } from '../src/modules/device/push.port';
import { FcmClient, type FcmMessage, type FcmResult } from '../src/modules/notify/fcm-client';
import { NotifyWebhookController } from '../src/modules/notify/notify.controller';
import { NotifyService } from '../src/modules/notify/notify.service';
import { ownerContactsFrom } from '../src/modules/notify/owner-contacts';
import { deliveryFor, familyNoticeFor } from '../src/modules/notify/policy';
import { cpaasSignature, EMPTY_TWIML, ttsTwiml } from '../src/modules/telephony/cpaas';
import { FAKE_CPAAS_TOKEN, FakeProvider } from '../src/modules/telephony/fake-cpaas';
import { TwilioProvider } from '../src/modules/telephony/twilio';
import { createHarness, type Harness, sig } from './support/harness';

/**
 * T-053 (D-08) bildirimler. Kabul:
 *  - her olay geçişi için beklenen bildirim kodu (tablo testi)
 *  - FCM hatasında SMS gönderilir
 *  - PII log'da yok
 * Ek: acilde push + SMS + sesli paralel; bilgi bildiriminde push, 10 sn teslim yoksa SMS; tekrar teslimde tek gönderim.
 */
const PERSON = '0190b000-0000-7000-8000-0000000000aa';
const NAME = 'Fatma Kaya';
const PHONES = { kizi: '+905550000021', oglu: '+905550000022' };
const TOKEN = 'fcm-token-'.padEnd(40, 'x');

class FakeFcm {
  readonly sent: FcmMessage[] = [];
  next: FcmResult['status'] = 'ok';
  async send(m: FcmMessage): Promise<FcmResult> {
    this.sent.push(m);
    if (this.next === 'ok') return { status: 'ok', id: `projects/p/messages/${this.sent.length}` };
    return { status: this.next, reason: this.next === 'invalid-token' ? 'UNREGISTERED' : 'UNAVAILABLE' } as FcmResult;
  }
}

let h: Harness;
let fcm: FakeFcm;
let cpaas: FakeProvider;
let devicePush: RecordingPush;
let notify: NotifyService;
beforeAll(async () => {
  h = await createHarness();
});
beforeEach(async () => {
  await h.reset();
  await h.pg.exec(`
    INSERT INTO profile.protected_person (id, display_name, address_line, district, city)
      VALUES ('${PERSON}', '${NAME}', 'Bağdat Cd. 1', 'Kadıköy', 'İstanbul');
    INSERT INTO profile.family_member (id, protected_person_id, subject, role)
      VALUES ('0190b000-0000-7000-8000-0000000000f1', '${PERSON}', 'fam-1', 'OWNER');
    INSERT INTO notify.push_target (id, subject, platform, token)
      VALUES ('0190b000-0000-7000-8000-0000000000b1', 'fam-1', 'FCM', '${TOKEN}');
    INSERT INTO profile.contact (id, protected_person_id, role, priority, phone_e164) VALUES
      ('0190b000-0000-7000-8000-0000000000c1', '${PERSON}', 'CONTACT', 1, '${PHONES.kizi}'),
      ('0190b000-0000-7000-8000-0000000000c2', '${PERSON}', 'CONTACT', 2, '${PHONES.oglu}'),
      ('0190b000-0000-7000-8000-0000000000c3', '${PERSON}', 'NEIGHBOR', 1, '+905550000039');
  `);
  fcm = new FakeFcm();
  cpaas = new FakeProvider({ stepMs: 1, talkMs: 1, transport: async () => undefined });
  devicePush = new RecordingPush();
  notify = new NotifyService(h.db, devicePush, fcm, cpaas, { NOTIFY_SWEEP_MS: '0' });
  notify.subscribe();
});
afterEach(async () => {
  await notify.settled();
  notify.onModuleDestroy();
});
afterAll(async () => {
  await h.close();
});

const rows = () =>
  h.rows<{ code: string; channel: string; status: string; recipient_id: string; error: string | null }>(
    'SELECT code, channel, status, recipient_id, error FROM notify.notification ORDER BY channel, recipient_id',
  );
const req = (code: string, audience: 'ELDER' | 'FAMILY' = 'FAMILY', key = `k:${code}`) => ({
  code,
  audience,
  protectedPersonId: PERSON,
  dedupeKey: key,
});

describe('kural tablosu (geçiş → aile bildirim kodu)', () => {
  const ev = (
    type: EventType,
    extra: Partial<{ isTest: boolean; confirmedOutcome: string; helpAsked: boolean; told: boolean }> = {},
  ) => ({
    id: 'e',
    type,
    isTest: false,
    confirmedOutcome: null,
    ...extra,
  });
  const T = (from: EventState | undefined, to: EventState) => ({ from, to });
  /** Operatörün kapattığı olay. */
  const C = (from: EventState) => ({ from, to: 'CLOSED' as const, actorKind: 'OPERATOR' });
  it.each([
    ['FALL', T('ESCALATED', 'OPERATOR_QUEUE'), {}, 'F-EVT-FALL'],
    ['SOS', T('CREATED', 'OPERATOR_QUEUE'), {}, 'F-EVT-SOS'],
    ['SOS', T(undefined, 'OPERATOR_QUEUE'), {}, 'F-EVT-SOS'],
    ['WATCH_OFF', T('CREATED', 'OPERATOR_QUEUE'), {}, 'F-WATCH-OFF-4H'],
    ['CONNECTION_LOST', T('CREATED', 'OPERATOR_QUEUE'), {}, null],
    ['INACTIVITY', T('ESCALATED', 'OPERATOR_QUEUE'), {}, 'F-EVT-INACTIVITY'],
    ['INACTIVITY', T('OPERATOR_ASSIGNED', 'OPERATOR_QUEUE'), {}, null],
    // Sesli ön elemede yardım isteyen kişi "sorumuza yanıt vermedi" diye anlatılmaz.
    ['INACTIVITY', T('ESCALATED', 'OPERATOR_QUEUE'), { helpAsked: true }, 'F-EVT-SOS'],
    ['WATCH_OFF', T('ESCALATED', 'OPERATOR_QUEUE'), { helpAsked: true }, 'F-EVT-SOS'],
    ['HEART_ANOMALY', T('ESCALATED', 'OPERATOR_QUEUE'), { helpAsked: true }, 'F-EVT-SOS'],
    ['HEART_ANOMALY', T('ESCALATED', 'OPERATOR_QUEUE'), {}, null],
    ['INACTIVITY', T('OPERATOR_ASSIGNED', 'OPERATOR_QUEUE'), { helpAsked: true }, null],
    ['INACTIVITY', T('CONFIRMED_OK', 'CLOSED'), { helpAsked: true, confirmedOutcome: 'OK' }, null],
    ['FALL', T('OPERATOR_ASSIGNED', 'OPERATOR_QUEUE'), {}, null], // kilit düştü: aile zaten biliyor
    ['FALL', T('CONTACT_CHAIN', 'OPERATOR_QUEUE'), {}, null], // amir geri aldı
    ['FALL', T('CONFIRMED_EMERGENCY', 'DISPATCH'), {}, 'F-EVT-112'],
    ['SOS', T('CONTACT_CHAIN', 'DISPATCH'), {}, 'F-EVT-112'],
    ['FALL', T('CANCELLED_BY_USER', 'CLOSED'), {}, 'F-EVT-OK'],
    ['SOS', T('CANCELLED_BY_USER', 'CLOSED'), {}, 'F-EVT-OK'],
    ['INACTIVITY', T('CANCELLED_BY_USER', 'CLOSED'), {}, null],
    // T-113: "operatörümüz bilgi aldı" yalnız operatör kapattıysa doğrudur.
    ['FOLLOW_UP', C('CONFIRMED_OK'), { confirmedOutcome: 'OK' }, 'F-FOLLOWUP'],
    ['FOLLOW_UP', T('CONFIRMED_OK', 'CLOSED'), { confirmedOutcome: 'OK' }, null],
    ['FOLLOW_UP', { ...C('CONFIRMED_OK'), actorKind: 'SYSTEM' }, { confirmedOutcome: 'OK' }, null],
    ['FOLLOW_UP', T('CONTACT_CHAIN', 'CLOSED'), { confirmedOutcome: 'UNREACHABLE' }, null],
    ['FALL', T('CONFIRMED_OK', 'CLOSED'), { confirmedOutcome: 'OK' }, null],
    ['FALL', T('DEVICE_PROMPT', 'ESCALATED'), {}, null],
    // Operatörün kapattığı alarmın sonucu (docs/07 S5.10).
    ['SOS', C('CONFIRMED_OK'), { confirmedOutcome: 'OK' }, 'F-EVT-RESOLVED'],
    ['FALL', C('CONFIRMED_OK'), { confirmedOutcome: 'FALSE_ALARM' }, 'F-EVT-FALSE'],
    ['FALL', C('CONTACT_CHAIN'), { confirmedOutcome: 'UNREACHABLE' }, 'F-EVT-UNREACHABLE'],
    ['SOS', C('CONFIRMED_EMERGENCY'), { confirmedOutcome: 'EMERGENCY' }, 'F-EVT-EMERGENCY'],
    ['INACTIVITY', C('CONFIRMED_OK'), { helpAsked: true, confirmedOutcome: 'OK' }, 'F-EVT-RESOLVED'],
    ['HEART_ANOMALY', C('CONTACT_CHAIN'), { helpAsked: true, confirmedOutcome: 'UNREACHABLE' }, 'F-EVT-UNREACHABLE'],
    ['INACTIVITY', C('CONTACT_CHAIN'), { confirmedOutcome: 'UNREACHABLE' }, 'F-EVT-UNREACHABLE'],
    ['WELFARE_CHECK', C('CONTACT_CHAIN'), { confirmedOutcome: 'UNREACHABLE' }, 'F-EVT-UNREACHABLE'],
    ['WELFARE_CHECK', C('CONFIRMED_EMERGENCY'), { confirmedOutcome: 'EMERGENCY' }, 'F-EVT-EMERGENCY'],
    ['INACTIVITY', C('CONFIRMED_OK'), { confirmedOutcome: 'OK' }, null],
    ['WELFARE_CHECK', C('CONFIRMED_OK'), { confirmedOutcome: 'OK' }, null],
    // T-113: aileye "hareketsiz, yanıt vermedi" gittiyse iyi sonuç da gider (gitmediyse yukarıdaki satır).
    ['INACTIVITY', C('CONFIRMED_OK'), { told: true, confirmedOutcome: 'OK' }, 'F-EVT-RESOLVED'],
    ['INACTIVITY', C('CONFIRMED_OK'), { told: true, confirmedOutcome: 'FALSE_ALARM' }, 'F-EVT-FALSE'],
    ['INACTIVITY', C('DISPATCH'), { told: true, confirmedOutcome: 'OK' }, null],
    ['INACTIVITY', { ...C('CONFIRMED_OK'), actorKind: 'SYSTEM' }, { told: true, confirmedOutcome: 'OK' }, null],
    ['WATCH_OFF', C('CONTACT_CHAIN'), { confirmedOutcome: 'UNREACHABLE' }, null],
    // T-113: aileye "saat takılı değil, operatörümüz arayacak" gittiyse sonuç da gider; kötü sonuç dahil.
    ['WATCH_OFF', C('CONFIRMED_OK'), { told: true, confirmedOutcome: 'OK' }, 'F-EVT-RESOLVED'],
    ['WATCH_OFF', C('CONFIRMED_OK'), { told: true, confirmedOutcome: 'FALSE_ALARM' }, 'F-EVT-FALSE'],
    ['WATCH_OFF', C('CONTACT_CHAIN'), { told: true, confirmedOutcome: 'UNREACHABLE' }, 'F-EVT-UNREACHABLE'],
    ['WATCH_OFF', C('CONFIRMED_EMERGENCY'), { told: true, confirmedOutcome: 'EMERGENCY' }, 'F-EVT-EMERGENCY'],
    ['WATCH_OFF', C('CONFIRMED_OK'), { confirmedOutcome: 'OK' }, null],
    ['WATCH_OFF', { ...C('CONFIRMED_OK'), actorKind: 'SYSTEM' }, { told: true, confirmedOutcome: 'OK' }, null],
    ['HEART_ANOMALY', C('CONTACT_CHAIN'), { confirmedOutcome: 'UNREACHABLE' }, 'F-VITAL-RESULT'],
    // T-113: 112 süreci açıldıysa "lütfen kendisini arayın" denmez; sistemin kapattığı değer olayı sonuç değildir.
    ['HEART_ANOMALY', C('DISPATCH'), { confirmedOutcome: 'EMERGENCY' }, null],
    ['SPO2_LOW', { ...C('CONTACT_CHAIN'), actorKind: 'SYSTEM' }, { confirmedOutcome: 'UNREACHABLE' }, null],
    // 112 süreci açıldı: F-EVT-112 ve F-112-* anlatır, yinelenmez.
    ['SOS', C('DISPATCH'), { confirmedOutcome: 'EMERGENCY' }, null],
    ['SOS', C('DISPATCH'), { confirmedOutcome: 'UNREACHABLE' }, null],
    // Sistem kapattı (yeni alarm eskisinin yerine geçti): "durum iyi" denmez.
    ['SOS', { ...C('CONFIRMED_OK'), actorKind: 'SYSTEM' }, { confirmedOutcome: 'OK' }, null],
    ['TEST', C('CONTACT_CHAIN'), { isTest: true, confirmedOutcome: 'UNREACHABLE' }, 'F-TEST-FAILED'],
    ['SOS', C('CONFIRMED_OK'), { isTest: true, confirmedOutcome: 'OK' }, 'F-TEST-DONE'],
    // T-063 test olayı: yalnız test kodları, acil bildirim yok
    ['TEST', T('CREATED', 'OPERATOR_QUEUE'), { isTest: true }, 'F-TEST-QUEUED'],
    ['TEST', T('OPERATOR_ASSIGNED', 'OPERATOR_QUEUE'), { isTest: true }, null],
    ['TEST', T('CONTACT_CHAIN', 'CLOSED'), { isTest: true, confirmedOutcome: 'TEST' }, 'F-TEST-DONE'],
    ['TEST', T('CONTACT_CHAIN', 'CLOSED'), { isTest: true, confirmedOutcome: 'OK' }, 'F-TEST-DONE'],
    // T-106: ulaşılamayan / kapatılan testte "test tamamlandı, koruma çalışıyor" denmez.
    ['TEST', T('CONTACT_CHAIN', 'CLOSED'), { isTest: true, confirmedOutcome: 'UNREACHABLE' }, 'F-TEST-FAILED'],
    ['TEST', T('OPERATOR_QUEUE', 'CLOSED'), { isTest: true }, 'F-TEST-FAILED'],
    ['TEST', T('CONTACT_CHAIN', 'DISPATCH'), { isTest: true }, null],
  ] as const)('%s %j %j → %s', (type, t, extra, code) => {
    expect(familyNoticeFor(ev(type, extra), t)).toBe(code);
  });

  it('teslim biçimi: acil paralel, bilgi 10 sn yedekli, akış yalnız push', () => {
    expect(deliveryFor('F-EVT-FALL')).toMatchObject({ urgency: 'URGENT', parallelSmsVoice: true });
    expect(deliveryFor('F-EVT-112')).toMatchObject({ urgency: 'URGENT', parallelSmsVoice: true });
    expect(deliveryFor('F-BAT-10')).toMatchObject({ urgency: 'INFO', smsFallbackSec: 10 });
    expect(deliveryFor('F-EVT-OK')).toMatchObject({ urgency: 'INFO', smsFallbackSec: null });
    // T-103: 24 saatlik geri alma — yüksek öncelikli push, sesli arama yok; SMS yedeği yalnız sahibinkinde.
    expect(deliveryFor('F-DEVICE-REPLACED')).toEqual({
      urgency: 'URGENT',
      parallelSmsVoice: false,
      smsFallbackSec: 10,
    });
    expect(deliveryFor('F-DEVICE-REPLACED-MEMBER')).toMatchObject({ urgency: 'URGENT', smsFallbackSec: null });
    for (const c of ['F-EVT-UNREACHABLE', 'F-EVT-EMERGENCY'])
      expect(deliveryFor(c)).toMatchObject({ urgency: 'URGENT', parallelSmsVoice: true });
    for (const c of ['F-EVT-RESOLVED', 'F-EVT-FALSE'])
      expect(deliveryFor(c)).toMatchObject({ urgency: 'INFO', parallelSmsVoice: false, goodNews: true });
    expect(deliveryFor('F-EVT-INACTIVITY')).toMatchObject({ urgency: 'INFO', smsFallbackSec: 10 });
    expect(deliveryFor('F-CANCEL-MEMBERS')).toMatchObject({ urgency: 'INFO', smsFallbackSec: null });
    for (const c of ['F-NO-OPERATOR', 'V-NO-OPERATOR'])
      expect(deliveryFor(c)).toMatchObject({ urgency: 'URGENT', parallelSmsVoice: true, voiceFallbackSec: 60 });
    for (const c of ['F-SUB-PAY', 'F-SUB-SUSPENDED', 'F-CANCEL-CONFIRM', 'F-CANCEL-CONFIRM-NOW', 'F-SETUP-INCOMPLETE'])
      expect(deliveryFor(c).ownerOnly, c).toBe(true);
    // T-113: SMS yedeği ilk yakına gitmez (yanlış çıkan numara onunki olabilir).
    expect(deliveryFor('F-NUMBER-WRONG-CONTACT')).toMatchObject({ urgency: 'INFO', ownerOnly: true });
    expect(deliveryFor('F-BAT-10').ownerOnly).toBeUndefined();
  });

  it('memberRole: yalnız o roldeki üyelerin uygulamasına (T-103)', async () => {
    await h.pg.exec(`
      INSERT INTO profile.family_member (id, protected_person_id, subject, role)
        VALUES ('0190b000-0000-7000-8000-0000000000f2', '${PERSON}', 'fam-2', 'MEMBER');
      INSERT INTO notify.push_target (id, subject, platform, token)
        VALUES ('0190b000-0000-7000-8000-0000000000b2', 'fam-2', 'FCM', '${'fcm-member-'.padEnd(40, 'y')}');`);
    await notify.plan({ ...req('F-DEVICE-REPLACED'), memberRole: 'OWNER' });
    await notify.plan({ ...req('F-DEVICE-REPLACED-MEMBER'), memberRole: 'MEMBER' });
    await notify.plan(req('F-BAT-10'));
    await notify.settled();
    const by = (code: string) =>
      rows().then((r) => r.filter((x) => x.code === code && x.channel === 'PUSH').map((x) => x.recipient_id.slice(-2)));
    expect(await by('F-DEVICE-REPLACED')).toEqual(['b1']);
    expect(await by('F-DEVICE-REPLACED-MEMBER')).toEqual(['b2']);
    expect(await by('F-BAT-10')).toEqual(['b1', 'b2']);
    expect(fcm.sent.find((m) => m.data.code === 'F-DEVICE-REPLACED')!.priority).toBe('high');
  });
});

describe('uçtan uca: olay geçişi → aile', () => {
  it('SOS kuyruğa düşünce: push + tüm yakınlara SMS + ilk yakına sesli; metin katalogdan, ad profilden', async () => {
    const events = h.events(new InMemoryTimers());
    await bus.deliver<Signal>('signal.received', {
      payload: sig('SOS', { protectedPersonId: PERSON }),
    } as unknown as KafkaEnvelope<Signal>);
    await h.worker().drain(); // outbox → bus → notify planlar
    await notify.settled();
    expect((await rows()).map((r) => [r.code, r.channel, r.status])).toEqual([
      ['F-EVT-SOS', 'PUSH', 'sent'],
      ['F-EVT-SOS', 'SMS', 'sent'],
      ['F-EVT-SOS', 'SMS', 'sent'],
      ['F-EVT-SOS', 'VOICE', 'sent'],
    ]);
    const text = `${NAME} yardım istedi. Operatörümüz şimdi kendisini arayacak.`;
    expect(fcm.sent).toHaveLength(1);
    expect(fcm.sent[0]).toMatchObject({ token: TOKEN, body: text, priority: 'high' });
    // T-061: aile uygulaması bildirime dokununca olay ekranını açar (kişi + olay).
    expect(fcm.sent[0]!.data).toMatchObject({
      type: 'NOTICE',
      code: 'F-EVT-SOS',
      protectedPersonId: PERSON,
      eventId: expect.any(String),
    });
    expect(cpaas.sms.map((s) => s.to).sort()).toEqual([PHONES.kizi, PHONES.oglu]);
    // Her kanalın kendi metni: SMS kısa ve servis adıyla, ses iki kez okunur.
    expect(cpaas.sms[0]!.body).toBe(`Yanımda: ${NAME} yardım istedi. Operatörümüz şimdi arayacak.`);
    expect(cpaas.tts).toEqual([
      {
        to: PHONES.kizi,
        text: `Yanımda acil yardım servisinden arıyoruz. ${text} Tekrar ediyorum: ${text}`,
      },
    ]);
    // Komşu (NEIGHBOR) aile bildirimi almaz.
    expect(cpaas.sms.some((s) => s.to === '+905550000039')).toBe(false);

    // Outbox'un yeniden teslimi (en az bir kez) ikinci gönderim yapmaz.
    const [ev] = await h.rows<{ id: string }>('SELECT id FROM event.event WHERE protected_person_id = $1', [PERSON]);
    await notify.onTransition({ payload: { eventId: ev!.id, from: 'CREATED', to: 'OPERATOR_QUEUE' } } as never);
    await notify.settled();
    expect(await rows()).toHaveLength(4);
    expect(fcm.sent).toHaveLength(1);
    void events;
  });

  it('DISPATCH → F-EVT-112; adres push, SMS ve sese yazılmaz', async () => {
    const [{ id }] = await h.rows<{ id: string }>(
      `INSERT INTO event.event (id, protected_person_id, type, priority, state)
       VALUES ('0190b000-0000-7000-8000-0000000000e1', '${PERSON}', 'FALL', 1, 'DISPATCH') RETURNING id`,
    );
    await notify.onTransition({ payload: { eventId: id, from: 'CONFIRMED_EMERGENCY', to: 'DISPATCH' } } as never);
    await notify.settled();
    expect(fcm.sent[0]!.body).toBe(`Operatörümüz ${NAME} için 112'yi aradı ve ekip istedi. Gelişmeleri bildireceğiz.`);
    const all = JSON.stringify([fcm.sent, cpaas.sms, cpaas.tts]);
    for (const part of ['Bağdat', 'Kadıköy', 'İstanbul']) expect(all).not.toContain(part);
  });

  it('WATCH_OFF: saatin kaç saattir takılı olmadığı olaydan hesaplanır', async () => {
    const id = '0190b000-0000-7000-8000-0000000000e2';
    await h.pg.exec(`INSERT INTO event.event (id, protected_person_id, type, priority, state, created_at)
      VALUES ('${id}', '${PERSON}', 'WATCH_OFF', 3, 'OPERATOR_QUEUE', now() - interval '3 hours 50 minutes')`);
    await notify.onTransition({ payload: { eventId: id, from: 'DEVICE_PROMPT', to: 'OPERATOR_QUEUE' } } as never);
    await notify.settled();
    expect(fcm.sent[0]!.body).toBe(`${NAME}: saat 4 saattir takılı değil. Operatörümüz şimdi kendisini arayacak.`);
  });
});

describe('T-113 haber gittiyse sonucu da gider', () => {
  const id = '0190b000-0000-7000-8000-0000000000e6';
  const closed = async (type: string, outcome: string, told: boolean) => {
    await h.pg.exec(`INSERT INTO event.event (id, protected_person_id, type, priority, state, created_at)
      VALUES ('${id}', '${PERSON}', '${type}', 3, 'OPERATOR_QUEUE', now() - interval '4 hours')`);
    if (told)
      await notify.onTransition({ payload: { eventId: id, from: 'DEVICE_PROMPT', to: 'OPERATOR_QUEUE' } } as never);
    await notify.settled();
    await h.pg.exec(`UPDATE event.event SET state = 'CLOSED', confirmed_outcome = '${outcome}' WHERE id = '${id}'`);
    await notify.onTransition({
      payload: { eventId: id, from: 'CONTACT_CHAIN', to: 'CLOSED', actorKind: 'OPERATOR' },
    } as never);
    await notify.settled();
    return [...new Set((await rows()).map((r) => r.code))].sort();
  };
  it.each([
    ['WATCH_OFF', 'OK', true, ['F-EVT-RESOLVED', 'F-WATCH-OFF-4H']],
    ['WATCH_OFF', 'UNREACHABLE', true, ['F-EVT-UNREACHABLE', 'F-WATCH-OFF-4H']],
    ['WATCH_OFF', 'UNREACHABLE', false, []],
    ['INACTIVITY', 'OK', true, ['F-EVT-INACTIVITY', 'F-EVT-RESOLVED']],
  ])('%s %s (haber gitti: %s) → %j', async (type, outcome, told, codes) => {
    expect(await closed(type, outcome, told)).toEqual(codes);
  });
  it('sonuç metni olayı "acil durum" diye anlatmaz', async () => {
    await closed('WATCH_OFF', 'OK', true);
    expect(fcm.sent.at(-1)!.body).toBe(`Operatörümüz ${NAME} için durumun iyi olduğunu öğrendi ve olayı kapattı.`);
  });
});

describe('T-113 112 süreci bildirimleri', () => {
  it.each([
    ['F-112-EN-ROUTE', `${NAME} için 112 ekibi yola çıktı.`],
    ['F-112-CANCELED', `${NAME} için 112 kaydı kapatıldı. Ayrıntı için olayı açın.`],
  ])('%s: kimin için olduğu yazar', async (code, text) => {
    await notify.plan(req(code));
    await notify.settled();
    expect(fcm.sent[0]!.body).toBe(text);
  });
});

describe('T-106 sesli ön elemede yardım istendi', () => {
  it.each([
    ['INACTIVITY', 'HELP', 'F-EVT-SOS'],
    ['WATCH_OFF', 'HELP', 'F-EVT-SOS'],
    ['INACTIVITY', 'UNCLEAR', 'F-EVT-INACTIVITY'],
    ['INACTIVITY', 'NO_ANSWER', 'F-EVT-INACTIVITY'],
  ])('%s + %s → %s', async (type, status, code) => {
    const id = '0190b000-0000-7000-8000-0000000000e4';
    await h.pg.exec(`INSERT INTO event.event (id, protected_person_id, type, priority, state)
        VALUES ('${id}', '${PERSON}', '${type}', 2, 'OPERATOR_QUEUE');
      INSERT INTO event.voice_screening (id, event_id, protected_person_id, event_type, provider, config, status)
        VALUES ('0190b000-0000-7000-8000-0000000000e5', '${id}', '${PERSON}', '${type}', 'fake', '{}', '${status}')`);
    await notify.onTransition({ payload: { eventId: id, from: 'ESCALATED', to: 'OPERATOR_QUEUE' } } as never);
    await notify.settled();
    const r = await rows();
    expect(new Set(r.map((x) => x.code))).toEqual(new Set([code]));
    // Yardım isteği acil sınıfta: herkese SMS ve sesli arama, 10 sn beklemeden.
    expect(r.map((x) => x.channel)).toEqual(code === 'F-EVT-SOS' ? ['PUSH', 'SMS', 'SMS', 'VOICE'] : ['PUSH']);
    if (code === 'F-EVT-SOS') expect(fcm.sent[0]!.body).toContain('yardım istedi');
  });
});

describe('kanal yedekliliği', () => {
  it('FCM hatasında (geçersiz token) SMS gönderilir; geçersiz hedef silinir', async () => {
    fcm.next = 'invalid-token';
    await notify.plan(req('F-BAT-10'));
    await notify.settled();
    expect((await rows()).map((r) => [r.channel, r.status, r.recipient_id.slice(-2)])).toEqual([
      ['PUSH', 'failed', 'b1'],
      ['SMS', 'sent', 'c1'],
    ]);
    expect(cpaas.sms).toEqual([{ to: PHONES.kizi, body: t('F-BAT-10', 'tr', { name: NAME }) }]);
    expect(await h.rows('SELECT 1 FROM notify.push_target')).toHaveLength(0);
  });

  it('FCM geçici hata: üstel geri çekilmeyle yeniden dener, 5 denemede pes edip SMS yedeği', async () => {
    fcm.next = 'retry';
    const t0 = new Date();
    await notify.plan(req('F-CHARGE-GAP'), t0);
    await notify.settled();
    let now = t0;
    for (let i = 0; i < 6; i++) {
      now = new Date(now.getTime() + 60_000);
      await notify.drain(now);
    }
    expect(fcm.sent).toHaveLength(5);
    expect(cpaas.sms.map((s) => s.to)).toEqual([PHONES.kizi]);
  });

  it('bilgi bildirimi: push gönderildi, 10 sn onay yoksa SMS; onay gelirse SMS yok', async () => {
    const t0 = new Date();
    await notify.plan(req('F-WATCH-OFF-4H', 'FAMILY', 'a'), t0);
    await notify.plan(req('F-WATCH-OFF-4H', 'FAMILY', 'b'), t0);
    await notify.settled();
    expect(cpaas.sms).toHaveLength(0);
    const [b] = await h.rows<{ id: string }>("SELECT id FROM notify.notification WHERE dedupe_key = 'b'");
    await notify.ack('fam-1', b!.id);
    await expect(notify.ack('fam-2', b!.id)).rejects.toMatchObject({ status: 404 }); // başkasının bildirimi
    await notify.drain(new Date(t0.getTime() + 5_000));
    expect(cpaas.sms).toHaveLength(0); // süre dolmadı
    await notify.drain(new Date(t0.getTime() + 11_000));
    expect(cpaas.sms).toHaveLength(1); // yalnız onaylanmayan 'a'
    await notify.drain(new Date(t0.getTime() + 60_000));
    expect(cpaas.sms).toHaveLength(1);
  });

  it('push hedefi yoksa bilgi bildirimi doğrudan ilk yakına SMS; akış bildirimi (F-EVT-OK) SMS’e düşmez', async () => {
    await h.pg.exec('DELETE FROM notify.push_target');
    await notify.plan(req('F-BAT-10'));
    await notify.plan(req('F-EVT-OK'));
    await notify.settled();
    await notify.drain(new Date(Date.now() + 60_000));
    expect(cpaas.sms.map((s) => s.body)).toEqual([t('F-BAT-10', 'tr', { name: NAME })]);
  });

  it('SMS teslim raporu: delivered/failed işlenir, durum geri gitmez', async () => {
    await h.pg.exec('DELETE FROM notify.push_target');
    await notify.plan(req('F-BAT-10'));
    await notify.settled();
    const [s] = await h.rows<{ id: string }>("SELECT id FROM notify.notification WHERE channel = 'SMS'");
    await notify.smsStatus(s!.id, { MessageStatus: 'delivered' });
    await notify.smsStatus(s!.id, { MessageStatus: 'failed' });
    expect((await rows())[0]!.status).toBe('delivered');
  });

  it('sağlayıcı yapılandırılmamışsa satır "unconfigured" ile başarısız; olay akışı durmaz', async () => {
    notify = new NotifyService(h.db, devicePush, null, null, { NOTIFY_SWEEP_MS: '0' });
    await notify.plan(req('F-EVT-SOS'));
    await notify.settled();
    expect(new Set((await rows()).map((r) => `${r.status}:${r.error}`))).toEqual(new Set(['failed:unconfigured']));
  });
});

/** Hesap sahibinin telefonu (Keycloak yerine). Numara hiçbir satıra ve log'a yazılmaz. */
const OWNER_PHONE = '+905550000077';
const withOwner = (
  phoneOf: (s: string) => Promise<string | null> = async (s) => (s === 'fam-1' ? OWNER_PHONE : null),
  env: NodeJS.ProcessEnv = {},
) => {
  notify.onModuleDestroy();
  notify = new NotifyService(h.db, devicePush, fcm, cpaas, { NOTIFY_SWEEP_MS: '0', ...env }, { phoneOf });
};
const addThird = () =>
  h.pg.exec(`INSERT INTO profile.contact (id, protected_person_id, role, priority, phone_e164)
    VALUES ('0190b000-0000-7000-8000-0000000000c4', '${PERSON}', 'CONTACT', 3, '+905550000023')`);
const noContacts = () => h.pg.exec("DELETE FROM profile.contact WHERE role = 'CONTACT'");
const audits = () =>
  h.rows<{ entity_type: string; entity_id: string; data: Record<string, unknown> }>(
    `SELECT entity_type, entity_id, data FROM audit.log
     WHERE action = 'notify.undeliverable' AND id > ${auditFrom} ORDER BY id`,
  );
// audit.log yalnız eklenir: her test kendi başladığı yerden sonrasına bakar.
let auditFrom = 0;
beforeEach(async () => {
  auditFrom = Number((await h.rows<{ m: string }>('SELECT coalesce(max(id), 0) AS m FROM audit.log'))[0]!.m);
});
const EV = '0190b000-0000-7000-8000-0000000000e3';
const addEvent = () =>
  h.pg.exec(`INSERT INTO event.event (id, protected_person_id, type, priority, state)
    VALUES ('${EV}', '${PERSON}', 'SOS', 1, 'OPERATOR_QUEUE')`);
const unreachable = async () =>
  (await h.rows<{ f: Date | null }>('SELECT family_unreachable_at AS f FROM event.event WHERE id = $1', [EV]))[0]!.f;

describe('aileye ulaşılamadı işareti olay kartında ve kuyrukta', () => {
  it('familyUnreachableAt: yoksa null, konunca an, ulaşınca yine null', async () => {
    await addEvent();
    const events = h.events(new InMemoryTimers());
    const seen = async () => {
      const [row] = (await events.queuePage({ limit: 10, offset: 0 })).items;
      return [(await events.get(EV)).familyUnreachableAt, row!.familyUnreachableAt];
    };
    expect(await seen()).toEqual([null, null]);
    const at = '2026-12-01T10:00:00.000Z';
    await h.rows('UPDATE event.event SET family_unreachable_at = $2 WHERE id = $1', [EV, at]);
    expect(await seen()).toEqual([at, at]);
    // Olayın başka bir yazımı işareti silmez.
    await events.claim(EV, 'op-1');
    expect(await seen()).toEqual([at, at]);
  });
});

describe('aileye ulaşılamadı işaretinin yayını', () => {
  it('konunca FAMILY_UNREACHABLE, geç ulaşınca FAMILY_REACHED; her değişimde bir event.updated', async () => {
    await addEvent();
    cpaas = new FakeProvider({ stepMs: 1, transport: async () => undefined });
    withOwner();
    const t0 = new Date();
    const updates = async () =>
      (
        await h.rows<{ envelope: { payload: Record<string, unknown> } }>(
          "SELECT envelope FROM event.outbox WHERE topic = 'event.updated' ORDER BY id",
        )
      ).map((r) => r.envelope.payload);
    await notify.plan({ ...req('F-EVT-SOS'), eventId: EV }, t0);
    await notify.settled();
    expect(await updates()).toEqual([]);
    for (const s of [600, 700]) await notify.drain(new Date(t0.getTime() + s * 1000));
    const at = await unreachable();
    expect(at).not.toBeNull();
    const down = { eventId: EV, reason: 'FAMILY_UNREACHABLE', familyUnreachableAt: at!.toISOString() };
    expect(await updates()).toEqual([down]);
    const [sms] = await h.rows<{ id: string }>("SELECT id FROM notify.notification WHERE channel = 'SMS' LIMIT 1");
    await notify.smsStatus(sms!.id, { MessageStatus: 'delivered' });
    await notify.smsStatus(sms!.id, { MessageStatus: 'delivered' });
    expect(await unreachable()).toBeNull();
    expect(await updates()).toEqual([down, { eventId: EV, reason: 'FAMILY_REACHED', familyUnreachableAt: null }]);
  });
});

describe('T-106 üstlenilmeyen acil durum (F-NO-OPERATOR)', () => {
  it('üç yakın: push + 3 SMS + 1. yakına 1 arama; eski ad V-NO-OPERATOR aynı metni ve sınıfı kullanır', async () => {
    await addThird();
    await notify.plan(req('V-NO-OPERATOR'));
    await notify.settled();
    expect((await rows()).map((r) => [r.code, r.channel, r.status, r.recipient_id.slice(-2)])).toEqual([
      ['F-NO-OPERATOR', 'PUSH', 'sent', 'b1'],
      ['F-NO-OPERATOR', 'SMS', 'sent', 'c1'],
      ['F-NO-OPERATOR', 'SMS', 'sent', 'c2'],
      ['F-NO-OPERATOR', 'SMS', 'sent', 'c4'],
      ['F-NO-OPERATOR', 'VOICE', 'sent', 'c1'],
    ]);
    expect(cpaas.sms[0]!.body).toBe(
      `Yanımda: ${NAME} ile henüz görüşemedik. Lütfen hemen arayın; ulaşamazsanız 112'yi arayın.`,
    );
    const main = t('F-NO-OPERATOR', 'tr', { name: NAME });
    expect(cpaas.tts[0]!.text.split(main)).toHaveLength(3); // cümle iki kez
  });

  /** Gerçek sağlayıcı gibi: durum ve tuş webhook'ları bildirime döner. Son hane senaryoyu seçer (fake-cpaas.ts). */
  const live = (o: { drop?: boolean } = {}) => {
    cpaas = new FakeProvider({
      stepMs: 1,
      transport: async (url, params) => {
        if (o.drop) return;
        const u = new URL(url);
        const id = u.searchParams.get('n')!;
        if (u.pathname.endsWith('/voice-repeat')) await notify.voiceKey(id, Number(u.searchParams.get('r')), params);
        else await notify.voiceStatus(id, params);
      },
    });
    withOwner(undefined, { CPAAS_WEBHOOK_BASE: 'https://api.test/' });
  };
  const setPhone = (who: 'c1' | 'c2', phone: string) =>
    h.pg.exec(`UPDATE profile.contact SET phone_e164 = '${phone}' WHERE id::text LIKE '%${who}'`);
  const voice = async (key?: string) =>
    (
      await h.rows<{ id: string; who: string; status: string; error: string | null }>(
        `SELECT id, right(recipient_id, 2) AS who, status, error FROM notify.notification
         WHERE channel = 'VOICE' AND ($1::text IS NULL OR dedupe_key = $1) ORDER BY created_at, id`,
        [key ?? null],
      )
    ).map((r) => ({ ...r, brief: [r.who, r.status, r.error] }));
  const called = () => cpaas.tts.map((x) => x.to);

  it('1. yakın 60 sn içinde sonuçlanmazsa 2. yakın aranır; liste bitince sahip; onaylayan olunca durur', async () => {
    live({ drop: true });
    const t0 = new Date();
    await notify.plan(req('F-NO-OPERATOR'), t0);
    await notify.settled();
    const at = (s: number) => notify.drain(new Date(t0.getTime() + s * 1000));
    await at(50);
    expect(called()).toEqual([PHONES.kizi]);
    await at(61);
    expect(called()).toEqual([PHONES.kizi, PHONES.oglu]);
    await at(62);
    expect(cpaas.tts).toHaveLength(2);
    await at(122);
    expect(called()).toEqual([PHONES.kizi, PHONES.oglu, OWNER_PHONE]);
    await at(600);
    expect(cpaas.tts).toHaveLength(3);

    // 2. yakın aranırken 1. yakın geç de olsa 1'e basarsa sahip aranmaz.
    await notify.plan(req('F-NO-OPERATOR', 'FAMILY', 'gec'), t0);
    await notify.settled();
    await at(661);
    expect(cpaas.tts).toHaveLength(5);
    await notify.voiceKey((await voice('gec'))[0]!.id, 1, { Digits: '1' });
    await at(1300);
    expect(cpaas.tts).toHaveLength(5);
  });

  it('telesekreter açarsa teslim sayılmaz: sıradaki yakın hemen aranır, o tuşa basınca zincir durur', async () => {
    await setPhone('c1', '+905550000028'); // sesli mesaj kutusu
    live();
    await notify.plan(req('F-NO-OPERATOR'));
    await vi.waitFor(async () =>
      expect((await voice()).map((v) => v.brief)).toEqual([
        ['c1', 'failed', 'machine'],
        ['c2', 'delivered', null],
      ]),
    );
    await notify.drain(new Date(Date.now() + 600_000));
    expect(called()).toEqual(['+905550000028', PHONES.oglu]);
  });

  it('algılanmayan telesekreter ya da operatör anonsu: tuşsuz biten arama onaysızdır, sıradaki aranır', async () => {
    await setPhone('c1', '+905550000026'); // açar, tuşa basmaz
    live();
    await notify.plan(req('F-NO-OPERATOR'));
    await vi.waitFor(async () =>
      expect((await voice()).map((v) => v.brief)).toEqual([
        ['c1', 'failed', 'unconfirmed'],
        ['c2', 'delivered', null],
      ]),
    );
  });

  it('açılan aramada dinleme süresi tanınır; telesekreter sanılan kişi tuşa basarsa teslim sayılır', async () => {
    live({ drop: true });
    const t0 = new Date();
    const at = (s: number) => new Date(t0.getTime() + s * 1000);
    await notify.plan(req('F-NO-OPERATOR'), t0);
    await notify.settled();
    const [c1] = await voice();
    await notify.voiceStatus(c1!.id, { CallStatus: 'in-progress' }, at(40));
    await notify.drain(at(70));
    expect(called()).toEqual([PHONES.kizi]); // mesajı dinliyor
    await notify.voiceStatus(c1!.id, { AnsweredBy: 'human' }, at(45)); // tek başına onay değil
    expect((await voice())[0]!.status).toBe('sent');
    await notify.drain(at(101));
    expect(called()).toEqual([PHONES.kizi, PHONES.oglu]);

    await notify.plan(req('F-NO-OPERATOR', 'FAMILY', 'insan'), t0);
    await notify.settled();
    const id = (await voice('insan'))[0]!.id;
    await notify.voiceStatus(id, { AnsweredBy: 'machine_start' });
    await notify.settled();
    await notify.voiceKey(id, 1, { Digits: '1' });
    await notify.voiceStatus(id, { CallStatus: 'completed' }); // durum geri gitmez
    expect((await voice('insan'))[0]!.brief).toEqual(['c1', 'delivered', null]);
  });

  it.each(['CLOSED', 'OPERATOR_ASSIGNED', 'CONTACT_CHAIN', 'DISPATCH'])(
    'olay %s olduysa sıradaki yakın aranmaz, yoldaki SMS gönderilmez ("henüz görüşemedik" artık yanlış)',
    async (state) => {
      live({ drop: true });
      await addEvent();
      const t0 = new Date();
      await notify.plan({ ...req('F-NO-OPERATOR'), eventId: EV }, t0);
      await notify.settled();
      await h.pg.exec(`UPDATE event.event SET state = '${state}' WHERE id = '${EV}'`);
      await notify.drain(new Date(t0.getTime() + 61_000));
      expect(called()).toEqual([PHONES.kizi]);

      const id = (await voice())[0]!.id;
      const again = await notify.voiceKey(id, 1, { Digits: '2' });
      expect(again).not.toContain('görüşemedi');
      expect(again).toContain(t(state === 'CLOSED' ? 'V-SCREEN-OK' : 'V-NOTICE-TAKEN'));

      cpaas.sms.length = 0;
      await notify.plan({ ...req('F-NO-OPERATOR', 'FAMILY', 'sonra'), eventId: EV });
      await notify.settled();
      expect([cpaas.sms.length, cpaas.tts.length, fcm.sent.length]).toEqual([0, 1, 1]);
    },
  );

  it('kabul bekleyen otomatik atama teklifi üstlenme değildir: zincir sürer', async () => {
    live({ drop: true });
    await addEvent();
    const t0 = new Date();
    await notify.plan({ ...req('F-NO-OPERATOR'), eventId: EV }, t0);
    await notify.settled();
    await h.pg.exec(`UPDATE event.event SET state = 'OPERATOR_ASSIGNED' WHERE id = '${EV}';
      INSERT INTO event.assignment (event_id, operator_id, offered_at, expires_at)
        VALUES ('${EV}', 'op-1', now(), now() + interval '20 seconds')`);
    await notify.drain(new Date(t0.getTime() + 61_000));
    expect(called()).toEqual([PHONES.kizi, PHONES.oglu]);
  });

  it('erken gelen tuş onayı ezilmez (webhook, sağlayıcı çağrısı dönmeden gelir)', async () => {
    live({ drop: true });
    cpaas.ttsCall = async () => {
      await notify.voiceKey((await voice())[0]!.id, 1, { Digits: '1' });
      return { providerCallId: 'CA1' };
    };
    await notify.plan(req('F-NO-OPERATOR'));
    await notify.settled();
    expect((await voice()).map((v) => v.status)).toEqual(['delivered']);
  });

  it('meşgul / cevapsız sonucu gelince sıradaki yakın süre beklemeden aranır (durum webhook’u)', async () => {
    live(); // …21: meşgul, …22: açar ve 1'e basar
    await notify.plan(req('F-NO-OPERATOR'));
    await vi.waitFor(async () =>
      expect((await voice()).map((v) => v.brief)).toEqual([
        ['c1', 'failed', 'busy'],
        ['c2', 'delivered', null],
      ]),
    );
    expect(cpaas.ttsOptions[0]!.ask).toMatchObject({ prompt: t('V-NOTICE-KEYS') });
  });

  it('webhook tabanı yoksa sonuç öğrenilemez: zincir kurulmaz, tuş istenmez; üretimde API açılmaz', async () => {
    const t0 = new Date();
    await notify.plan(req('F-NO-OPERATOR'), t0);
    await notify.settled();
    await notify.drain(new Date(t0.getTime() + 600_000));
    expect(called()).toEqual([PHONES.kizi]);
    expect(cpaas.ttsOptions[0]).toEqual({});
    expect(cpaas.sms.map((x) => x.to).sort()).toEqual([PHONES.kizi, PHONES.oglu]);

    const boot = (env: NodeJS.ProcessEnv, provider: FakeProvider | null = cpaas) => {
      const n = new NotifyService(h.db, devicePush, fcm, provider, { NOTIFY_SWEEP_MS: '0', ...env });
      n.onModuleInit();
      n.onModuleDestroy();
    };
    expect(() => boot({ NODE_ENV: 'production' })).toThrow(/CPAAS_WEBHOOK_BASE/);
    expect(() => boot({ NODE_ENV: 'production', CPAAS_WEBHOOK_BASE: 'https://api.test' })).not.toThrow();
    expect(() => boot({ NODE_ENV: 'production' }, null)).not.toThrow(); // telefoni kapalı
    expect(() => boot({})).not.toThrow();
  });

  it('rehber boşken SMS ve arama hesap sahibine gider', async () => {
    await noContacts();
    withOwner();
    await notify.plan(req('F-NO-OPERATOR'));
    await notify.settled();
    expect(cpaas.sms.map((x) => x.to)).toEqual([OWNER_PHONE]);
    expect(cpaas.tts.map((x) => x.to)).toEqual([OWNER_PHONE]);
  });

  it('tuşlar: 1 teşekkür, 2 metni yeniden okur (en çok 2 kez), başka tuş mesajı bitirmez, istem yinelenir', async () => {
    live({ drop: true });
    const start = async (key: string) => {
      await notify.plan(req('F-NO-OPERATOR', 'FAMILY', key));
      await notify.settled();
      return (await voice(key))[0]!.id;
    };
    const status = async (key: string) => (await voice(key))[0]!.status;
    const a = await start('a');
    const other = await notify.voiceKey(a, 1, { Digits: '5' });
    expect(other).toContain(t('V-NOTICE-KEYS').replaceAll("'", '&apos;'));
    expect(other).toContain(`/v1/webhooks/notify/voice-repeat?n=${a}&amp;r=2`);
    expect(await status('a')).toBe('sent'); // onay değil
    expect(await notify.voiceKey(a, 2, { Digits: '5' })).toBe(EMPTY_TWIML);
    expect(await notify.voiceKey(a, 1, { Digits: '1' })).toContain(t('V-SCREEN-OK'));
    expect(await status('a')).toBe('delivered');

    const b = await start('b');
    const first = await notify.voiceKey(b, 1, { Digits: '2' });
    expect(first).toContain('Tekrar ediyorum');
    expect(first).toContain('&amp;r=2');
    expect(await status('b')).toBe('delivered');
    const second = await notify.voiceKey(b, 2, { Digits: '2' });
    expect(second).toContain('Tekrar ediyorum');
    expect(second).not.toContain('Gather');
    for (const round of [3, 0, Number.NaN]) expect(await notify.voiceKey(b, round, { Digits: '2' })).toBe(EMPTY_TWIML);
  });
});

describe('T-106 sesli bildirim TwiML’i ve Twilio isteği', () => {
  const ask = { prompt: 'istem', url: 'https://api.test/k?n=1&r=1' };
  it('mesaj Gather dışında okunur (mesaj sırasında basılan tuş kesmez); istem iki kez sorulur', () => {
    const x = ttsTwiml('mesaj', ask);
    expect(x).toMatch(/<Response><Say [^>]*>mesaj<\/Say><Gather /);
    const gathers = x.match(/<Gather [^>]*>.*?<\/Gather>/g)!;
    expect(gathers).toHaveLength(2);
    for (const g of gathers) expect(g).not.toContain('mesaj');
    expect(ttsTwiml(null, ask)).not.toContain('mesaj');
    expect(ttsTwiml('mesaj')).not.toContain('Gather');
  });

  it('tuş onayı istenen aramada telesekreter algılama açık ve eşzamansız; düz aramada yok', async () => {
    const bodies: URLSearchParams[] = [];
    const http = (async (_u: string, init: { body: URLSearchParams }) => {
      bodies.push(init.body);
      return new Response(JSON.stringify({ sid: 'CA1' }), { status: 201 });
    }) as unknown as typeof fetch;
    const tw = new TwilioProvider({ accountSid: 'AC1', authToken: 'tok', from: '+902120000001' }, http);
    await tw.ttsCall('+905550000012', 'mesaj', { statusUrl: 'https://api.test/s', ask });
    await tw.ttsCall('+905550000012', 'mesaj', { statusUrl: 'https://api.test/s' });
    expect(Object.fromEntries(bodies[0]!)).toMatchObject({
      MachineDetection: 'Enable',
      AsyncAmd: 'true',
      AsyncAmdStatusCallback: 'https://api.test/s',
      StatusCallback: 'https://api.test/s',
    });
    expect(bodies[1]!.has('MachineDetection')).toBe(false);
  });
});

describe('T-106 hesap sahibi', () => {
  it('kademeli geçiş: eski sürümün "no-contact" diye düşürdüğü sahip satırı yeniden gönderilir; eskisi ve gerçek hata kalır', async () => {
    withOwner();
    await notify.plan(req('F-EVT-FALL'));
    await notify.settled();
    const oldRelease = (extra: string) =>
      h.rows(`UPDATE notify.notification SET status = 'failed', ${extra} WHERE recipient_kind = 'OWNER'`);
    const sent = () => cpaas.sms.filter((x) => x.to === OWNER_PHONE).length;
    expect(sent()).toBe(1);
    await oldRelease("error = 'no-contact'");
    await notify.drain();
    expect(sent()).toBe(2);
    await oldRelease("error = 'no-owner-phone'");
    await notify.drain();
    await oldRelease("error = 'no-contact', created_at = now() - interval '20 minutes'");
    await notify.drain();
    expect(sent()).toBe(2);
  });

  it('E2 acil SMS: rehberde olmayan sahip ek alıcı; rehberdeyse tekrar gitmez', async () => {
    withOwner();
    await notify.plan(req('F-EVT-FALL'));
    await notify.settled();
    expect(cpaas.sms.map((x) => x.to).sort()).toEqual([PHONES.kizi, PHONES.oglu, OWNER_PHONE]);

    cpaas.sms.length = 0;
    withOwner(async () => PHONES.oglu);
    await notify.plan(req('F-EVT-112'));
    await notify.settled();
    expect(cpaas.sms.map((x) => x.to)).toEqual([PHONES.kizi, PHONES.oglu]);
    const owner = await h.rows(
      "SELECT status, error FROM notify.notification WHERE recipient_kind = 'OWNER' AND code = 'F-EVT-112'",
    );
    expect(owner).toEqual([{ status: 'skipped', error: 'duplicate' }]);
  });

  it('ödeme ve iptal bildirimi yalnız sahibe: push sahibin cihazına, yedek SMS sahibin telefonuna', async () => {
    await h.pg.exec(`
      INSERT INTO profile.family_member (id, protected_person_id, subject, role)
        VALUES ('0190b000-0000-7000-8000-0000000000f2', '${PERSON}', 'fam-2', 'MEMBER');
      INSERT INTO notify.push_target (id, subject, platform, token)
        VALUES ('0190b000-0000-7000-8000-0000000000b2', 'fam-2', 'FCM', 'uye-token-uye-token-uye-token');`);
    withOwner();
    const t0 = new Date();
    await notify.plan(req('F-SUB-PAY'), t0);
    await notify.settled();
    expect(fcm.sent.map((m) => m.token)).toEqual([TOKEN]);
    await notify.drain(new Date(t0.getTime() + 11_000));
    expect(cpaas.sms.map((x) => x.to)).toEqual([OWNER_PHONE]);
  });

  it('doğrulanmamış / okunamayan numara: gönderilmez; sahibe ulaşılamadıysa denetim kaydı (tekrar teslimde tek)', async () => {
    await h.pg.exec('DELETE FROM notify.push_target');
    withOwner(async () => null);
    await notify.plan(req('F-SUB-SUSPENDED'));
    await notify.settled();
    expect(cpaas.sms).toEqual([]);
    const [a, ...rest] = await audits();
    expect(rest).toEqual([]);
    expect(a).toMatchObject({ entity_type: 'person', entity_id: PERSON, data: { code: 'F-SUB-SUSPENDED' } });

    // Kaynak bağlı değil ve push hedefi yok: hiç satır yok, yine denetlenir.
    notify = new NotifyService(h.db, devicePush, fcm, cpaas, { NOTIFY_SWEEP_MS: '0' });
    for (let i = 0; i < 2; i++) await notify.plan(req('F-SUB-PAY'));
    expect((await audits()).map((x) => x.data.code)).toEqual(['F-SUB-SUSPENDED', 'F-SUB-PAY']);
  });

  it('hesap kaynağı: yalnız doğrulanmış numara; yanıt gecikirse süre dolar', async () => {
    const acc = (contactOf: () => Promise<unknown>) => ({ get: () => ({ contactOf }) }) as never;
    const c = { phone: OWNER_PHONE, phoneVerified: true };
    expect(await ownerContactsFrom(acc(async () => c)).phoneOf('s')).toBe(OWNER_PHONE);
    expect(await ownerContactsFrom(acc(async () => ({ ...c, phoneVerified: false }))).phoneOf('s')).toBeNull();
    expect(await ownerContactsFrom(acc(async () => null)).phoneOf('s')).toBeNull();
    await expect(
      ownerContactsFrom(
        acc(() => new Promise(() => undefined)),
        5,
      ).phoneOf('s'),
    ).rejects.toThrow('timeout');
  });

  it('hesap kaynağı önbelleği: aynı anda ve art arda tek okuma; hata ve boş sonuç saklanmaz', async () => {
    let calls = 0;
    let result: () => Promise<unknown> = async () => ({ phone: OWNER_PHONE, phoneVerified: true });
    const o = ownerContactsFrom({ get: () => ({ contactOf: () => (calls++, result()) }) } as never);
    expect(await Promise.all([o.phoneOf('s'), o.phoneOf('s')])).toEqual([OWNER_PHONE, OWNER_PHONE]);
    await o.phoneOf('s');
    expect(calls).toBe(1);
    result = async () => {
      throw new Error('x');
    };
    await expect(o.phoneOf('b')).rejects.toThrow();
    result = async () => null;
    expect(await o.phoneOf('b')).toBeNull();
    expect(await o.phoneOf('b')).toBeNull();
    expect(calls).toBe(4);
  });
});

describe('T-106 dağıtım: yavaş hesap kaynağı ve kira', () => {
  it('Keycloak asılıyken yakınların SMS ve araması gecikmez; sahip numarası gelince SMS’i gider', async () => {
    let release!: (p: string) => void;
    const hung = new Promise<string>((r) => (release = r));
    withOwner(() => hung);
    for (const k of ['a', 'b', 'c']) await notify.plan(req('F-EVT-FALL', 'FAMILY', k)); // üç sahip satırı asılı
    await vi.waitFor(() => expect(cpaas.sms).toHaveLength(6));
    await notify.plan(req('F-EVT-SOS', 'FAMILY', 'yeni')); // sonra gelen yeni olay
    await vi.waitFor(() => expect([cpaas.sms.length, cpaas.tts.length]).toEqual([8, 4]));
    expect(cpaas.sms.some((x) => x.to === OWNER_PHONE)).toBe(false);
    release(OWNER_PHONE);
    await notify.settled();
    expect(cpaas.sms.filter((x) => x.to === OWNER_PHONE)).toHaveLength(4);
  });

  it('uzun tur: her satırın kirası gönderimden hemen önce tazelenir, ikinci örnek aynı satırı göndermez', async () => {
    const lease = async () =>
      (
        await h.rows<{ s: number }>(
          `SELECT extract(epoch FROM lease_until - now())::float AS s FROM notify.notification
           WHERE status = 'sending' ORDER BY lease_until DESC LIMIT 1`,
        )
      )[0]!.s;
    const other = new NotifyService(h.db, devicePush, fcm, cpaas, { NOTIFY_SWEEP_MS: '0' });
    const sent: string[] = [];
    let first = true;
    cpaas.sendSms = async (to) => {
      sent.push(to);
      if (first) {
        first = false;
        // Tur uzadı: partideki öteki satırların kirası doldu, ikinci örnek onları alıp gönderdi.
        await h.pg.exec(`UPDATE notify.notification SET lease_until = now() - interval '1 second'
          WHERE status = 'sending' AND channel = 'VOICE'`);
        await other.drain();
      }
      expect(await lease()).toBeGreaterThan(20);
      return { providerId: 'SM1' };
    };
    await h.pg.exec('DELETE FROM notify.push_target');
    await notify.plan(req('F-EVT-FALL'));
    await notify.settled();
    expect(sent.sort()).toEqual([PHONES.kizi, PHONES.oglu]);
    expect(cpaas.tts).toHaveLength(1);
    expect((await rows()).map((r) => r.status)).toEqual(['sent', 'sent', 'sent']);
  });
});

describe('T-106 webhook imzası', () => {
  it('voice ve voice-repeat: bozuk imza 403, geçerli imza işlenir', async () => {
    vi.stubEnv('CPAAS_WEBHOOK_BASE', 'https://api.test');
    try {
      await notify.plan(req('F-NO-OPERATOR'));
      await notify.settled();
      const [v] = await h.rows<{ id: string }>("SELECT id FROM notify.notification WHERE channel = 'VOICE'");
      const voice = async () => (await rows()).find((r) => r.channel === 'VOICE')!.status;
      const ctrl = new NotifyWebhookController(notify);
      const res = { setHeader: vi.fn() };
      const sign = (path: string, body: Record<string, string>) =>
        cpaasSignature(FAKE_CPAAS_TOKEN, `https://api.test${path}`, body);
      const status = `/v1/webhooks/notify/voice?n=${v!.id}`;
      const again = `/v1/webhooks/notify/voice-repeat?n=${v!.id}&r=1`;
      const done = { CallStatus: 'completed' };
      const one = { Digits: '1' };
      const denied = { status: 403 };
      await expect(ctrl.voice(v!.id, done, 'bozuk', { originalUrl: status }, res)).rejects.toMatchObject(denied);
      await expect(ctrl.voiceRepeat(v!.id, '1', one, undefined, { originalUrl: again }, res)).rejects.toMatchObject(
        denied,
      );
      expect(await voice()).toBe('sent');
      await ctrl.voice(v!.id, done, sign(status, done), { originalUrl: status }, res);
      expect(await voice()).toBe('failed'); // tuşa basılmadan bitti
      const xml = await ctrl.voiceRepeat(v!.id, '1', one, sign(again, one), { originalUrl: again }, res);
      expect(xml).toContain(t('V-SCREEN-OK'));
      expect(await voice()).toBe('delivered');
      expect(res.setHeader).toHaveBeenCalledWith('content-type', 'text/xml; charset=utf-8');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('hesap kaynağı başka modülün dışa vermediği sağlayıcısıdır; ilk kullanımda çözülür', async () => {
    const contactOf = async () => ({ phone: OWNER_PHONE, phoneVerified: true });
    @Module({ providers: [{ provide: CONSUMER_ACCOUNTS, useValue: { contactOf } }] })
    class Billing {}
    @Module({ providers: [{ provide: 'O', inject: [ModuleRef], useFactory: (r: ModuleRef) => ownerContactsFrom(r) }] })
    class Notify {}
    @Module({ imports: [Notify, Billing] })
    class App {}
    const app = await NestFactory.createApplicationContext(App, { logger: false });
    expect(await app.get('O', { strict: false }).phoneOf('s')).toBe(OWNER_PHONE);
    await app.close();
  });
});

describe('0046 migration', () => {
  it('geri alınır ve yeniden uygulanır; sahip satırları silinir, yedek zinciri kopmaz', async () => {
    const x = await createHarness();
    const sqlOf = (f: string) => readFileSync(join(__dirname, '../drizzle/migrations/0046_owner_channel', f), 'utf8');
    try {
      await x.pg.exec(`INSERT INTO notify.notification
        (id, dedupe_key, code, audience, urgency, protected_person_id, channel, recipient_kind, recipient_id, status, fallback_of) VALUES
        ('0190b000-0000-7000-8000-000000000e01', 'k', 'F-X', 'FAMILY', 'URGENT', 'p', 'SMS', 'OWNER', 'fam-1', 'skipped', NULL),
        ('0190b000-0000-7000-8000-000000000e02', 'k', 'F-X', 'FAMILY', 'URGENT', 'p', 'SMS', 'CONTACT', 'c', 'sent',
         '0190b000-0000-7000-8000-000000000e01')`);
      await x.pg.exec(sqlOf('down.sql'));
      expect(await x.rows('SELECT recipient_kind, fallback_of FROM notify.notification')).toEqual([
        { recipient_kind: 'CONTACT', fallback_of: null },
      ]);
      await x.pg.exec(sqlOf('up.sql'));
    } finally {
      await x.close();
    }
  });
});

describe('T-106 E3: aileye ulaşılacak kanal yok', () => {
  it('acil bildirimin hiç alıcısı yoksa olay işaretlenir ve bir kez denetlenir', async () => {
    await noContacts();
    await h.pg.exec('DELETE FROM notify.push_target');
    await addEvent();
    for (const code of ['F-EVT-SOS', 'F-NO-OPERATOR']) await notify.plan({ ...req(code), eventId: EV });
    expect(await rows()).toEqual([]);
    expect(await unreachable()).not.toBeNull();
    expect(await audits()).toEqual([
      {
        entity_type: 'event',
        entity_id: EV,
        data: { code: 'F-EVT-SOS', key: 'k:F-EVT-SOS', note: 'O-NOTE-FAMILY-UNREACHABLE' },
      },
    ]);
  });

  it('bütün kanallar başarısız olduysa beklemeden işaretlenir; yoldaki bildirim için beklenir', async () => {
    await addEvent();
    await notify.plan({ ...req('F-EVT-SOS'), eventId: EV });
    await notify.settled();
    expect(await unreachable()).toBeNull();

    notify = new NotifyService(h.db, devicePush, null, null, { NOTIFY_SWEEP_MS: '0' });
    await notify.plan({ ...req('F-NO-OPERATOR'), eventId: EV });
    await notify.settled();
    expect(await unreachable()).not.toBeNull();
    expect((await audits()).map((a) => a.data.code)).toEqual(['F-NO-OPERATOR']);
  });

  // Her testte yeniden: dosya yüklenirken alınan an yavaş koşuda 60 sn'den eski kalır, işaret erken konur.
  let t0: Date;
  beforeEach(() => {
    t0 = new Date();
  });
  const at = (sec: number) => new Date(t0.getTime() + sec * 1000);
  const idOf = async (channel: string) =>
    (await h.rows<{ id: string }>('SELECT id FROM notify.notification WHERE channel = $1 ORDER BY id', [channel]))[0]!
      .id;
  const lateAudits = () =>
    h.rows<{ data: unknown }>(
      `SELECT data FROM audit.log WHERE action = 'notify.reached_late' AND entity_id = $1 AND id > ${auditFrom}`,
      [EV],
    );

  it('"gönderildi" ulaştı değildir: eski telefondaki push, raporsuz SMS ve tuşsuz arama 60 sn sonra işaretlenir', async () => {
    await addEvent();
    await notify.plan({ ...req('F-EVT-SOS'), eventId: EV }, t0);
    await notify.settled();
    expect(new Set((await rows()).map((r) => r.status))).toEqual(new Set(['sent']));
    await notify.drain(at(50));
    expect(await unreachable()).toBeNull();
    for (const s of [61, 63, 200]) await notify.drain(at(s));
    expect(await unreachable()).not.toBeNull();
    expect((await audits()).map((a) => a.data.code)).toEqual(['F-EVT-SOS']); // tek kayıt
  });

  it.each([
    ['push onayı', async () => notify.ack('fam-1', await idOf('PUSH'))],
    ['SMS teslim raporu', async () => notify.smsStatus(await idOf('SMS'), { MessageStatus: 'delivered' })],
    ['aramada tuş', async () => void (await notify.voiceKey(await idOf('VOICE'), 1, { Digits: '1' }))],
  ])('%s: süresinde gelirse işaret konmaz, geç gelirse kalkar ve yeniden konmaz', async (_n, reach) => {
    await addEvent();
    await notify.plan({ ...req('F-EVT-SOS'), eventId: EV }, t0);
    await notify.settled();
    await notify.drain(at(61));
    expect(await unreachable()).not.toBeNull();
    await reach();
    expect(await unreachable()).toBeNull();
    expect(await lateAudits()).toEqual([{ data: { code: 'F-EVT-SOS' } }]);
    await notify.drain(at(200));
    expect(await unreachable()).toBeNull();

    await h.pg.exec('DELETE FROM notify.notification');
    await notify.plan({ ...req('F-EVT-SOS'), eventId: EV }, t0);
    await notify.settled();
    await reach();
    await notify.drain(at(61));
    expect(await unreachable()).toBeNull();
    expect(await audits()).toHaveLength(1);
  });

  it('kapanmış ya da üstlenildiği için gönderilmemiş bildirimde işaret konmaz', async () => {
    await addEvent();
    await h.pg.exec(`UPDATE event.event SET state = 'CONTACT_CHAIN' WHERE id = '${EV}'`);
    await notify.plan({ ...req('F-NO-OPERATOR'), eventId: EV }, t0);
    await notify.settled();
    await notify.drain(at(61));
    expect(new Set((await rows()).map((r) => r.error))).toEqual(new Set(['taken-over']));
    expect(await unreachable()).toBeNull();
    await notify.plan({ ...req('F-EVT-SOS'), eventId: EV }, t0);
    await notify.settled();
    await h.pg.exec(`UPDATE event.event SET state = 'CLOSED', closed_at = now() WHERE id = '${EV}'`);
    await notify.drain(at(61));
    expect(await unreachable()).toBeNull();
    expect(await audits()).toEqual([]);
  });

  it('SMS teslim edilemedi raporu son umudu da bitirirse 60 sn beklenmez', async () => {
    await h.pg.exec("DELETE FROM notify.push_target; DELETE FROM profile.contact WHERE id::text LIKE '%c2'");
    await addEvent();
    await notify.plan({ ...req('F-EVT-SOS'), eventId: EV });
    await notify.settled();
    await notify.voiceStatus(await idOf('VOICE'), { CallStatus: 'no-answer' });
    expect(await unreachable()).toBeNull(); // SMS yolda
    await notify.smsStatus(await idOf('SMS'), { MessageStatus: 'undelivered', ErrorCode: '30003' });
    expect(await unreachable()).not.toBeNull();
  });
});

describe('kişinin cihazı (ELDER)', () => {
  it('T-087 (S4.7) V-COVERAGE-NONE: yalnız yaşlının numarasına sesli arama (ELDER, yoksa saat); push / SMS yok', async () => {
    await notify.plan(req('V-COVERAGE-NONE', 'ELDER'));
    expect(await rows()).toEqual([]); // numarası yoksa aranmaz
    await h.pg.exec(`
      INSERT INTO profile.contact (id, protected_person_id, role, priority, phone_e164) VALUES
        ('0190b000-0000-7000-8000-0000000000c5', '${PERSON}', 'WATCH', 1, '+905550000045'),
        ('0190b000-0000-7000-8000-0000000000c6', '${PERSON}', 'ELDER', 1, '+905550000046');`);
    await notify.plan(req('V-COVERAGE-NONE', 'ELDER', 'k2'));
    await notify.settled();
    expect((await rows()).map((r) => [r.code, r.channel, r.status, r.recipient_id.slice(-2)])).toEqual([
      ['V-COVERAGE-NONE', 'VOICE', 'sent', 'c6'],
    ]);
    expect(cpaas.tts).toEqual([{ to: '+905550000046', text: t('V-COVERAGE-NONE') }]);
    const [v] = await h.rows<{ id: string }>("SELECT id FROM notify.notification WHERE channel = 'VOICE'");
    await notify.voiceStatus(v!.id, { CallStatus: 'completed' }); // yaşlıdan tuş istenmez
    expect((await rows())[0]!.status).toBe('delivered');
    expect(devicePush.sent).toEqual([]);
    expect(fcm.sent).toEqual([]);
    expect(deliveryFor('V-COVERAGE-NONE')).toMatchObject({ urgency: 'URGENT', elderVoice: true });
  });

  it('W-BAT-20 → kişinin push token’lı, kaldırılmamış cihazlarına', async () => {
    await h.pg.exec(`
      INSERT INTO device.device (id, protected_person_id, kind, push_provider, push_token) VALUES
        ('0190b000-0000-7000-8000-0000000000d1', '${PERSON}', 'WEAROS_WATCH', 'FCM', 'tok-1'),
        ('0190b000-0000-7000-8000-0000000000d2', '${PERSON}', 'IOS_PHONE', NULL, NULL);
      INSERT INTO device.device (id, protected_person_id, kind, push_provider, push_token, revoked_at) VALUES
        ('0190b000-0000-7000-8000-0000000000d3', '${PERSON}', 'ANDROID_PHONE', 'FCM', 'tok-3', now());`);
    await notify.plan(req('W-BAT-20', 'ELDER'));
    await notify.settled();
    expect(devicePush.sent.map((m) => [m.deviceId.slice(-2), m.data.code])).toEqual([['d1', 'W-BAT-20']]);
  });

  describe('kanal yönlendirmesi: W-* yalnız saat kategorisine, P-* yalnız telefona', () => {
    const WATCH = '0190b000-0000-7000-8000-0000000000d1';
    const PHONE = '0190b000-0000-7000-8000-0000000000d2';
    const PENDANT = '0190b000-0000-7000-8000-0000000000d4';
    const TOKENLESS_WATCH = '0190b000-0000-7000-8000-0000000000d5';
    const sent = () => devicePush.sent.map((m) => [m.deviceId.slice(-2), m.data.code, m.data.forDeviceId?.slice(-2)]);
    beforeEach(async () => {
      await h.pg.exec(`
        INSERT INTO device.device (id, protected_person_id, kind, category, push_provider, push_token) VALUES
          ('${WATCH}', '${PERSON}', 'WEAROS_WATCH', NULL, 'FCM', 'tok-1'),
          ('${PHONE}', '${PERSON}', 'ANDROID_PHONE', NULL, 'FCM', 'tok-2'),
          ('${PENDANT}', '${PERSON}', 'SIMULATOR', 'PENDANT', 'FCM', 'tok-4');`);
    });
    // Kolye (PENDANT) saat kategorisi değil: W-* almaz.
    const TABLE: [string, (string | undefined)[][]][] = [
      ['W-BAT-PLAN', [['d1', 'W-BAT-PLAN', undefined]]],
      ['P-CHARGE-NOW', [['d2', 'P-CHARGE-NOW', undefined]]],
      ['P-WATCH-OFF-2H', [['d2', 'P-WATCH-OFF-2H', undefined]]],
    ];
    it.each(TABLE)('%s', async (code, expected) => {
      await notify.plan(req(code, 'ELDER'));
      await notify.settled();
      expect(sent()).toEqual(expected);
    });

    it('push token’ı olmayan saate W-* bildirimi telefon üzerinden (NOTICE, forDeviceId = saat); tekrar teslimde tek', async () => {
      await h.pg.exec(`UPDATE device.device SET push_token = NULL, push_provider = NULL WHERE id = '${WATCH}';
        INSERT INTO device.device (id, protected_person_id, kind) VALUES ('${TOKENLESS_WATCH}', '${PERSON}', 'WEAROS_WATCH');`);
      expect(await notify.plan(req('W-CHARGE-DONE', 'ELDER'))).toBe(2);
      expect(await notify.plan(req('W-CHARGE-DONE', 'ELDER'))).toBe(0);
      await notify.settled();
      expect(sent().sort()).toEqual([
        ['d2', 'W-CHARGE-DONE', 'd1'],
        ['d2', 'W-CHARGE-DONE', 'd5'],
      ]);
      expect(devicePush.sent[0]!.data).toEqual({
        type: 'NOTICE',
        code: 'W-CHARGE-DONE',
        notificationId: expect.any(String),
        forDeviceId: expect.stringMatching(/^0190b000/),
      });
      const r = await h.rows<{ recipient_kind: string; status: string }>(
        'SELECT recipient_kind, status FROM notify.notification',
      );
      expect(r.every((x) => x.recipient_kind === 'DEVICE_RELAY' && x.status === 'sent')).toBe(true);
    });

    it('köprü telefonu yoksa (token yok) aktarım başarısız sayılır; olay akışı durmaz', async () => {
      await h.pg.exec(
        `UPDATE device.device SET push_token = NULL, push_provider = NULL WHERE id IN ('${WATCH}', '${PHONE}')`,
      );
      expect(await notify.plan(req('W-WEAR-REMIND', 'ELDER'))).toBe(1);
      await notify.settled();
      expect(devicePush.sent).toHaveLength(0);
      expect((await rows()).map((x) => [x.status, x.error])).toEqual([['failed', 'no-bridge']]);
    });

    it('DevicePush: aktarılan NOTICE telefonda görünür bildirim değil (FCM data-only, APNs arka plan)', async () => {
      const dp = new DevicePush(h.db, null, undefined, fcm);
      const data = { type: 'NOTICE', code: 'W-CHARGE-DONE', forDeviceId: WATCH };
      expect(await dp.deliver({ deviceId: PHONE, priority: 'high', ttlSec: 60, data })).toBe('sent');
      expect(fcm.sent[0]).toMatchObject({ token: 'tok-2', data });
      expect(fcm.sent[0]!.body).toBeUndefined();
      const apns = {
        sent: [] as unknown[],
        send: async (r: unknown) => (apns.sent.push(r), { status: 'ok' as const }),
      };
      await h.pg.exec(`UPDATE device.device SET push_provider = 'APNS' WHERE id = '${PHONE}'`);
      expect(await new DevicePush(h.db, apns).deliver({ deviceId: PHONE, priority: 'high', ttlSec: 60, data })).toBe(
        'sent',
      );
      expect(apns.sent[0]).toMatchObject({
        pushType: 'background',
        priority: 5,
        payload: { aps: { 'content-available': 1 }, type: 'NOTICE', code: 'W-CHARGE-DONE', forDeviceId: WATCH },
      });
    });
  });

  it('DevicePush: FCM cihazına NOTICE görünür bildirim (metin katalogdan); geçersiz token silinir', async () => {
    await h.pg.exec(`INSERT INTO device.device (id, protected_person_id, kind, push_provider, push_token)
      VALUES ('0190b000-0000-7000-8000-0000000000d1', '${PERSON}', 'WEAROS_WATCH', 'FCM', 'tok-1')`);
    const dp = new DevicePush(h.db, null, undefined, fcm);
    const msg = { deviceId: '0190b000-0000-7000-8000-0000000000d1', priority: 'high' as const, ttlSec: 60 };
    expect(await dp.deliver({ ...msg, data: { type: 'NOTICE', code: 'W-BAT-20' } })).toBe('sent');
    expect(fcm.sent[0]).toMatchObject({ token: 'tok-1', body: 'Saatinizi şarja takın.' });
    fcm.next = 'invalid-token';
    expect(await dp.deliver({ ...msg, data: { type: 'WAKE' } })).toBe('invalid-token');
    expect(await h.rows('SELECT push_token FROM device.device')).toEqual([{ push_token: null }]);
  });
});

describe('PII', () => {
  it('log’da numara, ad, token, bildirim metni yok; satırda metin ve numara yok', async () => {
    const lines: string[] = [];
    const spies = (['log', 'warn', 'error', 'debug', 'verbose'] as const).map((m) =>
      vi.spyOn(Logger.prototype, m).mockImplementation((...a: unknown[]) => void lines.push(a.map(String).join(' '))),
    );
    try {
      withOwner();
      fcm.next = 'invalid-token';
      await notify.plan(req('F-EVT-SOS'));
      await notify.settled();
      fcm.next = 'retry';
      await notify.plan(req('F-BAT-10', 'FAMILY', 'x'));
      await notify.settled();
      for (let i = 0; i < 6; i++) await notify.drain(new Date(Date.now() + (i + 1) * 60_000));
    } finally {
      spies.forEach((s) => s.mockRestore());
    }
    const all = lines.join('\n') + JSON.stringify(await h.rows('SELECT * FROM notify.notification'));
    for (const secret of [PHONES.kizi, PHONES.oglu, OWNER_PHONE, NAME, 'Fatma', TOKEN, 'yardım istedi', 'Bağdat'])
      expect(all).not.toContain(secret);
    expect(lines.some((l) => l.includes('F-EVT-SOS'))).toBe(true); // kod log'da olabilir
  });
});

describe('FcmClient (HTTP v1)', () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const cfg = { projectId: 'yanimda-test', clientEmail: 'svc@yanimda-test.iam.gserviceaccount.com', privateKey: pem };
  const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

  it('OAuth token’ı önbelleğe alır; mesaj gövdesi doğru; hata kodları sınıflanır', async () => {
    const calls: { url: string; body: string; auth?: string }[] = [];
    const queue: Response[] = [
      reply(200, { access_token: 'ya29.x', expires_in: 3599 }),
      reply(200, { name: 'projects/yanimda-test/messages/1' }),
      reply(404, { error: { status: 'NOT_FOUND', details: [{ errorCode: 'UNREGISTERED' }] } }),
      reply(503, { error: { status: 'UNAVAILABLE' } }),
      reply(400, { error: { status: 'INVALID_ARGUMENT' } }),
    ];
    const http = (async (url: string, init: RequestInit) => {
      calls.push({
        url: String(url),
        body: String(init.body),
        auth: (init.headers as Record<string, string>).authorization,
      });
      return queue.shift()!;
    }) as unknown as typeof fetch;
    const c = new FcmClient(cfg, http, () => 1_800_000_000_000);
    const m = { token: 't', body: 'Merhaba', data: { code: 'F-BAT-10' }, priority: 'high' as const, ttlSec: 60 };
    expect(await c.send(m)).toEqual({ status: 'ok', id: 'projects/yanimda-test/messages/1' });
    expect(calls[0]!.url).toBe('https://oauth2.googleapis.com/token');
    const assertion = new URLSearchParams(calls[0]!.body).get('assertion')!;
    const claims = JSON.parse(Buffer.from(assertion.split('.')[1]!, 'base64url').toString());
    expect(claims).toMatchObject({ iss: cfg.clientEmail, scope: 'https://www.googleapis.com/auth/firebase.messaging' });
    expect(calls[1]).toMatchObject({
      url: 'https://fcm.googleapis.com/v1/projects/yanimda-test/messages:send',
      auth: 'Bearer ya29.x',
    });
    expect(JSON.parse(calls[1]!.body).message).toMatchObject({
      token: 't',
      notification: { body: 'Merhaba' },
      data: { code: 'F-BAT-10' },
      android: { priority: 'HIGH', ttl: '60s' },
    });
    expect(await c.send(m)).toEqual({ status: 'invalid-token', reason: 'UNREGISTERED' });
    expect(await c.send(m)).toEqual({ status: 'retry', reason: 'UNAVAILABLE' });
    expect(await c.send(m)).toEqual({ status: 'invalid-token', reason: 'INVALID_ARGUMENT' });
    expect(calls.filter((x) => x.url.includes('oauth2'))).toHaveLength(1);
  });
});
