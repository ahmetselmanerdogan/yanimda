import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { FieldCipher } from '../src/common/field-cipher';
import { type BillingConfig, BillingService } from '../src/modules/billing/billing.service';
import { FakeConsumerAccounts } from '../src/modules/billing/consumer-accounts';
import { ContactNoticeService, optOutCode, readOptOutCode } from '../src/modules/billing/contact-notice.service';
import { launchBlockers, signupCountries } from '../src/modules/billing/launch-gate';
import { legalTexts, textHash } from '../src/modules/billing/legal-texts';
import { MemberSignupService } from '../src/modules/billing/member-signup.service';
import { FakePaymentProvider } from '../src/modules/billing/providers/fake';
import { registryOf } from '../src/modules/billing/providers/registry';
import { supportInfo } from '../src/modules/billing/support';
import { TerminationService } from '../src/modules/billing/termination.service';
import { EnrollmentService } from '../src/modules/device/enrollment.service';
import { ProtectionService } from '../src/modules/event/protection.service';
import { loadRulePack, staticRules } from '../src/modules/event/rules.loader';
import { provinceServed } from '../src/modules/profile/address';
import { ConsentController, DeviceConsentService } from '../src/modules/profile/consent.controller';
import { contactNoticeEnabled } from '../src/modules/profile/contact-items';
import type { Actor } from '../src/modules/profile/contacts';
import { assertRecentLogin } from '../src/modules/profile/profile.controller';
import { ProfileService } from '../src/modules/profile/profile.service';
import { SetupReminderService, setupSlot } from '../src/modules/profile/setup-reminder.service';
import { createHarness, type Harness } from './support/harness';

/** T-107 hesap ve hukuk: canlı kapısı, rıza kayıtları, kurulum, üyeler, aranacak kişiler, hesabı kapatma. */
const DAY = 86_400_000;
const T0 = new Date('2026-11-02T09:00:00Z'); // 12:00 İstanbul
const plus = (d: number, base = T0) => new Date(base.getTime() + d * DAY);
const KEYS = `k1:${randomBytes(32).toString('base64')}`;
const SECRET = 'test-device-secret-0123456789abcdef';
const SIGNUP_SECRET = 'signup-secret-0123456789abcdef0123456789';
const VERSION = 'taslak-2026-11';
const CONSENTS = { kvkkNoticeVersion: VERSION, explicitConsent: true };
const ALICE: Actor = { kind: 'FAMILY', id: 'fam-alice' };
const BOB: Actor = { kind: 'FAMILY', id: 'fam-bob' };
const ADMIN: Actor = { kind: 'ADMIN' };
const PHONES = { a: '+905550000021', b: '+905550000022', c: '+905550000023' };

let h: Harness;
let sms: { to: string; body: string }[];
let smsDown: boolean;
let accounts: FakeConsumerAccounts;
let fake: FakePaymentProvider;
let cfg: BillingConfig;
let billing: BillingService;
let profile: ProfileService;
let protection: ProtectionService;
let enrollment: EnrollmentService;
let notices: ContactNoticeService;
let members: MemberSignupService;
let termination: TerminationService;
let env: NodeJS.ProcessEnv;

beforeAll(async () => {
  h = await createHarness();
});
beforeEach(async () => {
  env = { ...process.env };
  await h.reset();
  sms = [];
  smsDown = false;
  accounts = new FakeConsumerAccounts();
  fake = new FakePaymentProvider('http://web');
  cfg = {
    signupSecret: SIGNUP_SECRET,
    webBase: 'http://web',
    apiBase: 'http://api',
    kvkkNoticeVersion: VERSION,
    exposeDevCode: true,
    env: {},
    sweepMs: 0,
  };
  protection = new ProtectionService(h.db, h.outbox);
  enrollment = new EnrollmentService(h.db, h.redis as never, protection, staticRules(loadRulePack()), SECRET);
  profile = new ProfileService(h.db, new FieldCipher(KEYS), enrollment);
  const sender = {
    name: 'fake',
    sendSms: async (to: string, body: string) => {
      if (smsDown) throw new Error('sms kapalı');
      sms.push({ to, body });
      return { providerId: 'sms-1' };
    },
  };
  billing = new BillingService(
    h.db,
    h.outbox,
    h.redis as never,
    profile,
    accounts,
    registryOf({ TR: fake }),
    cfg,
    sender,
  );
  notices = new ContactNoticeService(h.db, h.outbox, cfg, accounts, sender);
  members = new MemberSignupService(h.db, billing, accounts, cfg);
  termination = new TerminationService(h.db, h.outbox, profile, enrollment, h.events(), protection);
});
afterEach(() => {
  for (const k of Object.keys(process.env)) if (!(k in env)) delete process.env[k];
  Object.assign(process.env, env);
});
afterAll(async () => {
  await h.close();
});

const code = (p: Promise<unknown>) =>
  p.then(
    () => 'ok',
    (e: { status?: number; response?: { code?: string } }) => `${e.status} ${e.response?.code ?? ''}`,
  );
const add = (actor: Actor = ALICE, over: Record<string, unknown> = {}, now = T0) =>
  profile.add(actor, { displayName: 'Ayşe Y.', consents: CONSENTS, ...over }, now);
const codes = async (id?: string) =>
  (
    await h.rows<{ envelope: { payload: { code: string; protectedPersonId: string } } }>(
      `SELECT envelope FROM event.outbox WHERE topic = 'notify.requested' ORDER BY id`,
    )
  )
    .map((r) => r.envelope.payload)
    .filter((p) => !id || p.protectedPersonId === id)
    .map((p) => p.code);
const member = (personId: string, subject: string) =>
  h.pg.query(
    `INSERT INTO profile.family_member (id, protected_person_id, subject, role) VALUES (gen_random_uuid(), $1, $2, 'MEMBER')`,
    [personId, subject],
  );
const device = async (personId: string, kind = 'WEAROS_WATCH') => {
  const id = randomUUID();
  await h.pg.query(
    `INSERT INTO device.device (id, protected_person_id, kind, enrolled_at, push_token, nickname) VALUES ($1, $2, $3, now(), 'tok', 'Saat')`,
    [id, personId, kind],
  );
  return id;
};
const openEvent = async (personId: string, type = 'SOS', priority = 1, state = 'OPERATOR_QUEUE') => {
  const id = randomUUID();
  await h.pg.query(
    `INSERT INTO event.event (id, protected_person_id, type, priority, state, source_signal_ids, is_test)
     VALUES ($1, $2, $3, $4, $5, '{}', $6)`,
    [id, personId, type, priority, state, type === 'TEST'],
  );
  return id;
};

describe('canlı kapısı', () => {
  const ok = { text: () => 'Onaylı metin', plans: [{ placeholder: false }] };
  it('yalnız üretimde; taslak sürüm, yer tutucu metin ve taslak fiyat ayrı ayrı kapatır', () => {
    const production = { NODE_ENV: 'production' };
    expect(launchBlockers({ env: { NODE_ENV: 'test' } })).toEqual([]);
    const approved = { ...production, CONTRACT_TEXT_VERSION: '2027-01' };
    expect(launchBlockers({ env: approved, kvkkNoticeVersion: '2027-01', ...ok })).toEqual([]);
    expect(launchBlockers({ env: approved, ...ok })).toEqual(['KVKK_VERSION']);
    // Sözleşme sürümü unutulursa onaylı metin "taslak" etiketiyle kaydedilirdi.
    expect(launchBlockers({ env: production, kvkkNoticeVersion: '2027-01', ...ok })).toEqual(['CONTRACT_VERSION']);
    expect(launchBlockers({ env: approved, kvkkNoticeVersion: '2027-01' })).toEqual(['LEGAL_TEXT', 'PLAN_PRICE']);
    // T-113: telefonun gösterdiği aydınlatma metni de taslaksa kapı kapalı.
    const phoneDraft = (c: string) => (c === 'P-CONSENT-BODY' ? '[YER TUTUCU]' : ok.text());
    expect(launchBlockers({ env: approved, kvkkNoticeVersion: '2027-01', ...ok, text: phoneDraft })).toEqual([
      'LEGAL_TEXT',
    ]);
  });

  it('üretimde uygulamadan kişi ekleme ve üye kaydı 503; yönetici ve kayıtlı kişi etkilenmez', async () => {
    const p = await add();
    process.env.NODE_ENV = 'production';
    cfg.env = { NODE_ENV: 'production' };
    expect(await code(add())).toBe('503 F-ERR-SIGNUP-OFF');
    expect(await code(profile.create(ALICE, { displayName: 'X' }))).toBe('503 F-ERR-SIGNUP-OFF');
    expect(await code(members.signup({}))).toMatch(/^503/);
    expect(await code(profile.create(ADMIN, { displayName: 'Kurum' }))).toBe('ok');
    expect(await code(profile.update(ALICE, p.id, { birthYear: 1944 }))).toBe('ok');
    // Ödeme alınamıyorken ödeme adımı gösterilmez.
    expect((await profile.get(ALICE, p.id)).subscription.payUrl).toBeNull();
    // Alarm hattı kapıdan etkilenmez: SOS üretimde taslak metin varken de kuyrukta.
    const sos = await openEvent(p.id);
    const page = await h.events().queuePage({ limit: 50, offset: 0 });
    expect(page.items).toEqual([expect.objectContaining({ eventId: sos })]);
  });

  it('ülke listesi', () => {
    expect(signupCountries({})).toEqual(['TR']);
    expect(signupCountries({ SIGNUP_COUNTRIES: 'us, tr' })).toEqual(['TR', 'US']);
    expect(signupCountries({ SIGNUP_COUNTRIES: 'XX' })).toEqual(['TR']);
  });

  it('hizmet verilen iller: boş / yok = hepsi; Türkçe harf farkı önemsiz; dışındaki il 409, aynı ildeki düzeltme serbest', async () => {
    expect(provinceServed({}, 'Van')).toBe(true);
    expect(provinceServed({ serviceProvinces: [] }, 'Van')).toBe(true);
    expect(provinceServed({ serviceProvinces: ['İstanbul'] }, 'ISTANBUL')).toBe(true);
    expect(provinceServed({ serviceProvinces: ['İstanbul'] }, 'Van')).toBe(false);
    const address = (city: string, line = 'Gül Sk. 1') => ({ address: { line, city } });
    const van = await add(ALICE, address('Van'));
    const pack = { ...loadRulePack(), serviceProvinces: ['İstanbul'] };
    const limited = new ProfileService(
      h.db,
      new FieldCipher(KEYS),
      enrollment,
      undefined,
      undefined,
      staticRules(pack),
    );
    expect(await code(limited.add(BOB, { displayName: 'B', consents: CONSENTS, ...address('Van') }))).toBe(
      '409 F-ERR-PROVINCE-OFF',
    );
    expect(await code(limited.add(BOB, { displayName: 'B', consents: CONSENTS, ...address('istanbul') }))).toBe('ok');
    expect(await code(limited.update(ALICE, van.id, address('Van', 'Gül Sk. 2')))).toBe('ok');
    expect(await code(limited.update(ALICE, van.id, address('Bitlis')))).toBe('409 F-ERR-PROVINCE-OFF');
  });
});

describe('rıza kayıtları', () => {
  it('uygulamadan ekleme: güncel sürüm ve açık rıza zorunlu; sürüm + özet kaydedilir', async () => {
    expect(await code(profile.add(ALICE, { displayName: 'A' }))).toBe('400 F-ERR-KVKK-VERSION');
    expect(await code(add(ALICE, { consents: { ...CONSENTS, kvkkNoticeVersion: 'eski' } }))).toBe(
      '400 F-ERR-KVKK-VERSION',
    );
    expect(await code(add(ALICE, { consents: { ...CONSENTS, explicitConsent: false } }))).toBe(
      '400 F-ERR-EXPLICIT-CONSENT',
    );
    const p = await add();
    const rows = await h.rows(
      `SELECT purpose, text_version, text_hash, subject_kind, channel, at FROM profile.consent WHERE person_id = $1 ORDER BY purpose`,
      [p.id],
    );
    const t = legalTexts({}, VERSION);
    expect(rows).toEqual([
      expect.objectContaining({ purpose: 'EXPLICIT_CONSENT', text_hash: t.explicitConsent.hash }),
      expect.objectContaining({
        purpose: 'KVKK_NOTICE',
        text_version: VERSION,
        text_hash: t.kvkkNotice.hash,
        subject_kind: 'OWNER',
        channel: 'FAMILY_APP',
        at: T0,
      }),
    ]);
    expect(textHash('a')).toMatch(/^[0-9a-f]{64}$/);
  });

  it('aydınlatma metni yenilenince consentRenewal; sahip PATCH ile onaylar', async () => {
    const p = await add();
    expect(p.setup.consentRenewal).toBe(false);
    process.env.KVKK_NOTICE_VERSION = '2027-01';
    expect((await profile.get(ALICE, p.id)).setup.consentRenewal).toBe(true);
    expect(await code(profile.update(ALICE, p.id, { consents: CONSENTS }))).toBe('400 F-ERR-KVKK-VERSION');
    const v = await profile.update(ALICE, p.id, { consents: { kvkkNoticeVersion: '2027-01', explicitConsent: true } });
    expect(v.setup.consentRenewal).toBe(false);
  });

  it('üyenin aydınlatma onayı sahibinki yerine geçmez; devirden sonra yeni sahip kendi onayını verir', async () => {
    const p = await add();
    process.env.KVKK_NOTICE_VERSION = '2027-01';
    const inv = await profile.createMemberInvite(ALICE, p.id, {});
    await profile.acceptMemberInvite(BOB, { code: inv.code, kvkkVersion: '2027-01' });
    expect((await profile.get(ALICE, p.id)).setup.consentRenewal).toBe(true);
    const consents = { kvkkNoticeVersion: '2027-01', explicitConsent: true };
    expect((await profile.update(ALICE, p.id, { consents })).setup.consentRenewal).toBe(false);
    const target = (await profile.members(ALICE, p.id)).items.find((m) => m.role === 'MEMBER')!;
    await profile.transferOwner(ALICE, p.id, { memberId: target.id });
    expect((await profile.get(BOB, p.id)).setup.consentRenewal).toBe(true);
    expect((await profile.update(BOB, p.id, { consents })).setup.consentRenewal).toBe(false);
  });

  it('cihaz: kişinin izni kaydedilir (yalnız kendi cihazı); aynı cevap bir kez; vazgeçme yeni kayıt', async () => {
    const p = await add();
    const id = await device(p.id);
    const ctl = new ConsentController(new DeviceConsentService(h.db));
    const req = { device: { deviceId: id, protectedPersonId: p.id, kind: 'WEAROS_WATCH' } } as never;
    const body = { purpose: 'LOCATION' as const, version: 'v1', hash: 'a'.repeat(64), accepted: true };
    await ctl.consent(id, body, req);
    await ctl.consent(id, body, req);
    await ctl.consent(id, { ...body, accepted: false }, req);
    const rows = await h.rows(
      `SELECT accepted, subject_kind, subject_id, channel FROM profile.consent WHERE person_id = $1 AND purpose = 'LOCATION' ORDER BY at, id`,
      [p.id],
    );
    expect(rows).toEqual([
      { accepted: true, subject_kind: 'ELDER', subject_id: id, channel: 'DEVICE' },
      { accepted: false, subject_kind: 'ELDER', subject_id: id, channel: 'DEVICE' },
    ]);
    expect(await code(ctl.consent(randomUUID(), body, req))).toMatch(/^403/);
  });
});

describe('kişi görünümü ve sınırlar', () => {
  it('kurulum adımları adım adım tamamlanır; yalnız telefon cihaz sayılmaz', async () => {
    const p = await add(ALICE, { fullName: 'Ayşe Yılmaz' }, new Date());
    expect(p).toMatchObject({
      role: 'OWNER',
      fullName: 'Ayşe Yılmaz',
      medicalUpdatedAt: null,
      status: 'TRIAL',
      setup: { address: false, contacts: false, device: false, test: false, complete: false },
      subscription: {
        effectiveStatus: 'TRIAL',
        protectionActive: true,
        payUrl: `http://localhost:5175/hesap?kisi=${p.id}`,
      },
    });
    await profile.update(ALICE, p.id, { address: { line: 'Gül Sk. 1', city: 'İstanbul' } });
    await profile.addContact(ALICE, p.id, { name: 'Kızı', phone: PHONES.a });
    await device(p.id, 'ANDROID_PHONE');
    expect((await profile.get(ALICE, p.id)).setup).toMatchObject({ address: true, contacts: true, device: false });
    await device(p.id);
    await openEvent(p.id, 'TEST', 4, 'CLOSED');
    expect((await profile.get(ALICE, p.id)).setup).toMatchObject({ device: true, test: true, complete: true });
  });

  it('üye: payUrl yok, kapı notu yalnız açık P1–P2 olay sürerken', async () => {
    const p = await add(ALICE, { doorAccessNote: 'Kod 4512' });
    await member(p.id, 'fam-bob');
    let v = await profile.get(BOB, p.id);
    expect(v).toMatchObject({ role: 'MEMBER', doorAccessNote: null, subscription: { payUrl: null } });
    const low = await openEvent(p.id, 'BATTERY_LOW', 3);
    expect((await profile.get(BOB, p.id)).doorAccessNote).toBeNull();
    await h.pg.query(`UPDATE event.event SET state = 'CLOSED', closed_at = now() WHERE id = $1`, [low]);
    await openEvent(p.id, 'FALL', 1);
    v = await profile.get(BOB, p.id);
    expect(v.doorAccessNote).toBe('Kod 4512');
    expect(await code(profile.invite(BOB, p.id))).toBe('403 F-MEMBER-OWNER-ONLY');
  });

  it('kurum kişisi: abonelik NONE, koruma açık', async () => {
    const p = await profile.create(ADMIN, { displayName: 'Kurum' });
    expect(p.subscription).toEqual({ effectiveStatus: 'NONE', protectionActive: true, until: null, payUrl: null });
  });

  it('hesap başına bir deneme ve en çok 4 kişi (ayarlanabilir); eşzamanlı ekleme de aşamaz', async () => {
    const a = await add(ALICE, {}, new Date());
    const b = await add(ALICE, {}, new Date());
    expect(a.subscription.effectiveStatus).toBe('TRIAL');
    expect(b.subscription).toMatchObject({ effectiveStatus: 'PAYMENT_PENDING', protectionActive: true });
    expect(await codes()).toEqual([]); // "ödeme alınamadı" gibi yanlış bildirim yok
    const more = await Promise.all([0, 1, 2, 3].map(() => code(add())));
    expect(more.filter((x) => x === 'ok')).toHaveLength(2);
    expect(more.filter((x) => x === '409 F-ERR-PERSON-LIMIT')).toHaveLength(2);
    process.env.MAX_PERSONS_PER_OWNER = '5';
    expect(await code(add())).toBe('ok');
    expect(await code(add(BOB))).toBe('ok');
  });
});

describe('deneme hakkı ve yeniden başlatma sınırı', () => {
  it('kişiyi devretmek ya da silinmesi yeni deneme vermez', async () => {
    const p = await add();
    await member(p.id, 'fam-bob');
    const target = (await profile.members(ALICE, p.id)).items.find((m) => m.role === 'MEMBER')!;
    await profile.transferOwner(ALICE, p.id, { memberId: target.id });
    expect((await add(ALICE, {}, new Date())).subscription.effectiveStatus).toBe('PAYMENT_PENDING');
    // Kişi verisi silinince aile bağı da gider; hak yine geri gelmez.
    await h.pg.query(`DELETE FROM profile.family_member`);
    expect((await add(ALICE, {}, new Date())).subscription.effectiveStatus).toBe('PAYMENT_PENDING');
  });

  it('iptal edilmiş kişi, sınır doluyken yeniden başlatılamaz', async () => {
    const p = await add(ALICE, {}, new Date());
    await billing.cancel(ALICE, p.id);
    process.env.MAX_PERSONS_PER_OWNER = '1';
    const other = await add(ALICE, {}, new Date());
    expect(await code(billing.restart(ALICE, p.id))).toBe('409 F-ERR-PERSON-LIMIT');
    await billing.cancel(ALICE, other.id);
    expect(await code(billing.restart(ALICE, p.id))).toBe('ok');
  });
});

describe('kurulum hatırlatması', () => {
  it('sıra: 1, 3, 7. gün, sonra haftada bir', () => {
    expect([0.5, 1, 2.9, 3, 7, 13.9, 14, 21].map((d) => setupSlot(T0, plus(d)))).toEqual([0, 1, 1, 2, 3, 3, 4, 5]);
  });

  it('eksik kurulumda sahibine gider, gece ve tekrar gitmez, tamamlanınca durur', async () => {
    const p = await add();
    await profile.create(ADMIN, { displayName: 'Kurum' }, T0);
    const s = new SetupReminderService(h.db, h.outbox);
    expect(await s.sweep(plus(0.9))).toBe(0);
    expect(await s.sweep(new Date(plus(1).getTime() + 12 * 3_600_000))).toBe(0); // 24:00
    expect(await s.sweep(plus(2))).toBe(1);
    expect(await s.sweep(plus(2))).toBe(0);
    expect(await s.sweep(plus(8))).toBe(1); // kaçan sıralar birikmez
    const [row] = await h.rows<{ envelope: { payload: unknown } }>(
      `SELECT envelope FROM event.outbox WHERE topic = 'notify.requested' ORDER BY id LIMIT 1`,
    );
    expect(row!.envelope.payload).toMatchObject({
      code: 'F-SETUP-INCOMPLETE',
      audience: 'FAMILY',
      vars: { missing: 'adres, aranacak kişi, saat' },
    });
    await profile.update(ALICE, p.id, { address: { line: 'Gül Sk. 1', city: 'İstanbul' } });
    await profile.addContact(ALICE, p.id, { name: 'Kızı', phone: PHONES.a });
    await device(p.id);
    expect(await s.sweep(plus(15))).toBe(0);
  });
});

describe('aranacak kişiler', () => {
  const list = async (id: string) =>
    (await profile.contacts(ALICE, id)).map((c) => [c.name, c.priority, c.active] as const);

  it('ekle, düzelt (numara verilmezse eski kalır), sırala, sil; kimlik korunur; numara geri verilmez', async () => {
    const p = await add();
    const a = await profile.addContact(ALICE, p.id, { name: 'Kızı', relation: 'Kızı', phone: PHONES.a, hasKey: true });
    const b = await profile.addContact(ALICE, p.id, { name: 'Oğlu', phone: PHONES.b });
    expect(a).toMatchObject({
      role: 'CONTACT',
      priority: 1,
      relation: 'Kızı',
      phoneMasked: '+90 ••• ••• •• 21',
      active: true,
    });
    expect(b.priority).toBe(2);
    expect(JSON.stringify([a, b])).not.toContain('0000');
    const edited = await profile.patchContact(ALICE, p.id, a.id, { name: 'Zeynep', arrivalMin: 15 });
    expect(edited).toMatchObject({
      id: a.id,
      name: 'Zeynep',
      relation: 'Kızı',
      hasKey: true,
      arrivalMin: 15,
      phoneLast2: '21',
    });
    const sorted = await profile.orderContacts(ALICE, p.id, { ids: [b.id, a.id] });
    expect(sorted.map((c) => c.id)).toEqual([b.id, a.id]);
    expect(await code(profile.orderContacts(ALICE, p.id, { ids: [b.id] }))).toBe('400 F-ERR-CONTACT-ORDER');
    expect(await code(profile.addContact(ALICE, p.id, { name: 'X', phone: PHONES.a }))).toBe(
      '409 F-ERR-CONTACT-EXISTS',
    );
    await profile.deleteContact(ALICE, p.id, b.id);
    expect(await list(p.id)).toEqual([['Zeynep', 1, true]]);
    expect(await code(profile.deleteContact(ALICE, p.id, a.id))).toBe('400 F-ERR-CONTACTS-EMPTY');
    expect(await code(profile.deleteContact(ALICE, p.id, b.id))).toBe('404 F-ERR-CONTACT-NOT-FOUND');
    expect(await code(profile.setContacts(ALICE, p.id, []))).toBe('400 F-ERR-CONTACTS-EMPTY');
    expect(await list(p.id)).toHaveLength(1);
    await member(p.id, 'fam-bob');
    expect(await code(profile.addContact(BOB, p.id, { name: 'X', phone: PHONES.c }))).toBe('403 F-MEMBER-OWNER-ONLY');
    expect(await code(profile.patchContact({ kind: 'FAMILY', id: 'x' }, p.id, a.id, { name: 'X' }))).toMatch(/^404/);
  });

  it('yeni numaraya bir kez SMS; düzeltmede gitmez, numara değişince gider; gece bekler; hata yeniden denenir; kapatılabilir', async () => {
    const p = await add(ALICE, {}, T0);
    await h.pg.query(`UPDATE profile.family_member SET display_name = 'Zeynep Y.' WHERE subject = 'fam-alice'`);
    const now = new Date();
    const noon = new Date(`${now.toISOString().slice(0, 10)}T09:00:00Z`);
    await profile.addContact(ALICE, p.id, { name: 'Mehmet', phone: PHONES.a });
    expect(await notices.sweep(new Date(noon.getTime() + 14 * 3_600_000))).toBe(0);
    smsDown = true;
    expect(await notices.sweep(noon)).toBe(0);
    smsDown = false;
    expect(await notices.sweep(noon)).toBe(1);
    expect(await notices.sweep(noon)).toBe(0);
    expect(sms).toHaveLength(1);
    expect(sms[0]!.to).toBe(PHONES.a);
    expect(sms[0]!.body).toContain('Zeynep Y.');
    expect(sms[0]!.body).toContain('Ayşe Y.');
    expect(sms[0]!.body).toMatch(/http:\/\/web\/cikar#k=[0-9a-f-]{36}\.[\w-]{22}$/);
    const [c] = await profile.contacts(ALICE, p.id);
    await profile.patchContact(ALICE, p.id, c!.id, { name: 'Mehmet B.' });
    // Eski uygulamanın liste yazması da yeniden SMS göndermez.
    await profile.setContacts(ALICE, p.id, [{ role: 'CONTACT', displayName: 'Mehmet', phone: PHONES.a }]);
    expect(await notices.sweep(noon)).toBe(0);
    await profile.patchContact(ALICE, p.id, (await profile.contacts(ALICE, p.id))[0]!.id, { phone: PHONES.b });
    expect(await notices.sweep(noon)).toBe(1);
    cfg.env = { CONTACT_NOTICE: 'off' };
    process.env.CONTACT_NOTICE = 'off';
    await profile.addContact(ALICE, p.id, { name: 'Ali', phone: PHONES.c });
    expect(await notices.sweep(noon)).toBe(0);
    const audit = await h.rows(`SELECT data FROM audit.log WHERE action = 'profile.contact_notice_sent'`);
    expect(audit).toHaveLength(2);
    expect(JSON.stringify(audit)).not.toMatch(/\+90|Mehmet/);
  });

  it('"Beni çıkar": satır pasif (silinmez), sıra kapanır, sahibine haber; bağlantı tek kullanımlık; geri eklenemez', async () => {
    const p = await add();
    const a = await profile.addContact(ALICE, p.id, { name: 'Mehmet', phone: PHONES.a });
    await profile.addContact(ALICE, p.id, { name: 'Oğlu', phone: PHONES.b });
    const k = optOutCode(SIGNUP_SECRET, a.id);
    expect(readOptOutCode(SIGNUP_SECRET, k)).toBe(a.id);
    expect(readOptOutCode('baska-sir-0123456789abcdef0123456789', k)).toBeNull();
    for (const bad of [undefined, '', `${a.id}.x`, `${randomUUID()}.${k.split('.')[1]}`])
      expect(await code(notices.optOut(bad))).toBe('400 F-ERR-OPTOUT-INVALID');
    expect(await notices.optOut(k)).toEqual({ optedOut: true });
    expect(await code(notices.optOut(k))).toBe('410 F-ERR-OPTOUT-USED');
    expect(await list(p.id)).toEqual([
      ['Oğlu', 1, true],
      ['Mehmet', 101, false],
    ]);
    const [row] = await h.rows<{ envelope: { payload: unknown } }>(
      `SELECT envelope FROM event.outbox WHERE topic = 'notify.requested'`,
    );
    expect(row!.envelope.payload).toMatchObject({ code: 'F-CONTACT-OPTOUT', vars: { contact: 'Mehmet' } });
    // Ne yeni uçtan ne eski uygulamanın listesinden geri gelir.
    expect(await code(profile.addContact(ALICE, p.id, { name: 'M', phone: PHONES.a }))).toBe(
      '409 F-ERR-CONTACT-OPTED-OUT',
    );
    await profile.setContacts(ALICE, p.id, [
      { role: 'CONTACT', displayName: 'M', phone: PHONES.a },
      { role: 'CONTACT', displayName: 'Oğlu', phone: PHONES.b },
    ]);
    expect(await list(p.id)).toEqual([
      ['Oğlu', 1, true],
      ['Mehmet', 101, false],
    ]);
    // Sahip onayını alıp eski kaydı silerse yeniden eklenebilir.
    await profile.deleteContact(ALICE, p.id, a.id);
    expect(await code(profile.addContact(ALICE, p.id, { name: 'M', phone: PHONES.a }))).toBe('ok');
  });
});

describe('listeden çıkan anahtar sahibi', () => {
  it('anahtar sahibi olarak da aranmaz; aynı numaranın diğer rolü de düşer', async () => {
    const p = await add();
    const a = await profile.addContact(ALICE, p.id, {
      name: 'Komşu',
      phone: PHONES.a,
      role: 'NEIGHBOR',
      hasKey: true,
      arrivalMin: 5,
    });
    await profile.addContact(ALICE, p.id, { name: 'Komşu', phone: PHONES.a, hasKey: true, arrivalMin: 5 });
    await profile.addContact(ALICE, p.id, { name: 'Kızı', phone: PHONES.b, hasKey: true, arrivalMin: 30 });
    await notices.optOut(optOutCode(SIGNUP_SECRET, a.id));
    // Zincirin ve telefoninin anahtar sahibi sorgusu (has_key, active'e bakmaz).
    const keys = () =>
      h.rows(`SELECT phone_e164 FROM profile.contact WHERE protected_person_id = $1 AND has_key`, [p.id]);
    expect(await keys()).toEqual([{ phone_e164: PHONES.b }]);
    // Eski uygulamanın liste yazması anahtarı geri getirmez.
    await profile.setContacts(ALICE, p.id, [
      { role: 'CONTACT', displayName: 'Kızı', phone: PHONES.b, hasKey: true },
      { role: 'NEIGHBOR', displayName: 'Komşu', phone: PHONES.a, hasKey: true },
    ]);
    expect(await keys()).toEqual([{ phone_e164: PHONES.b }]);
  });

  it("bilgi SMS'i üretimde yalnız açıkça açılınca gider", () => {
    expect(contactNoticeEnabled({ NODE_ENV: 'test' })).toBe(true);
    expect(contactNoticeEnabled({ NODE_ENV: 'production' })).toBe(false);
    expect(contactNoticeEnabled({ NODE_ENV: 'production', CONTACT_NOTICE: 'on' })).toBe(true);
    expect(contactNoticeEnabled({ NODE_ENV: 'test', CONTACT_NOTICE: 'off' })).toBe(false);
  });
});

describe('üyeler', () => {
  const body = (c: string, over: Record<string, unknown> = {}) => ({
    code: c,
    email: `uye${Math.random()}@example.com`,
    firstName: 'Can',
    lastName: 'Demir',
    phone: '+905551112244',
    kvkkVersion: VERSION,
    ...over,
  });

  it('hesabı olmayan davetli: hesap + MEMBER; abonelik ve kişi açılmaz; ad ve rıza kaydedilir', async () => {
    const p = await add();
    const inv = await profile.createMemberInvite(ALICE, p.id, { relation: 'Oğlu' });
    expect(await code(members.signup(body(inv.code, { kvkkVersion: 'eski' })))).toBe('400 F-ERR-KVKK-VERSION');
    expect(await code(members.signup(body('AAAAA-AAAAA')))).toBe('400 F-MEMBER-CODE-INVALID');
    expect(accounts.users.size).toBe(0); // geçersiz kodla hesap açılmaz
    expect(await members.signup(body(inv.code))).toEqual({ protectedPersonId: p.id, role: 'MEMBER' });
    const [subject, user] = [...accounts.users.entries()][0]!;
    expect(user.setupEmails).toBe(1);
    expect((await profile.members(ALICE, p.id)).items.map((m) => [m.role, m.displayName, m.relation])).toEqual([
      ['OWNER', null, null],
      ['MEMBER', 'Can Demir', 'Oğlu'],
    ]);
    expect((await profile.list({ kind: 'FAMILY', id: subject })).items).toHaveLength(1);
    expect(await h.rows('SELECT 1 FROM profile.protected_person')).toHaveLength(1);
    expect(await h.rows('SELECT 1 FROM profile.subscription')).toHaveLength(1);
    expect(
      await h.rows(`SELECT subject_kind, purpose, text_version FROM profile.consent WHERE subject_id = $1`, [subject]),
    ).toEqual([{ subject_kind: 'MEMBER', purpose: 'KVKK_NOTICE', text_version: VERSION }]);
    expect(await code(members.signup(body(inv.code)))).toBe('400 F-MEMBER-CODE-USED');
    expect(accounts.users.size).toBe(1);
  });

  it('kod başına saatte 5 deneme', async () => {
    const seen: string[] = [];
    for (let i = 0; i < 6; i++) seen.push(await code(members.signup(body('AAAAA-AAAAA'))));
    expect(seen.at(-1)).toMatch(/^429/);
  });

  it('hesaplı davetli adını ve gördüğü aydınlatma sürümünü gönderir; eski uygulama göndermezse kayıt yazılmaz', async () => {
    const p = await add();
    const c1 = await profile.createMemberInvite(ALICE, p.id, {});
    const shown = await profile.acceptMemberInvite(BOB, {
      code: c1.code,
      displayName: ' Bora ',
      kvkkVersion: VERSION,
    });
    expect(shown).toMatchObject({ role: 'MEMBER', consentPending: false });
    const c3 = await profile.createMemberInvite(ALICE, p.id, {});
    const app = { kind: 'FAMILY', id: 'fam-dora', client: 'family-app' } as const;
    await profile.acceptMemberInvite(app, { code: c3.code, kvkkVersion: VERSION });
    const c2 = await profile.createMemberInvite(ALICE, p.id, {});
    const old = await profile.acceptMemberInvite({ kind: 'FAMILY', id: 'fam-carol' }, { code: c2.code });
    expect(old).toMatchObject({ role: 'MEMBER', consentPending: true }); // uygulama metni sonradan gösterir
    expect((await profile.members(ALICE, p.id)).items.map((m) => m.displayName)).toEqual([null, 'Bora', null, null]);
    expect(
      await h.rows(`SELECT subject_id, channel FROM profile.consent WHERE subject_kind = 'MEMBER' ORDER BY 1`),
    ).toEqual([
      { subject_id: 'fam-bob', channel: 'WEB' },
      { subject_id: 'fam-dora', channel: 'FAMILY_APP' }, // kanal token'ın istemcisinden
    ]);
  });

  it('sahiplik devri: yeniden giriş gerekir; roller değişir; üye devredemez', async () => {
    const now = new Date();
    expect(() => assertRecentLogin(undefined)).toThrow();
    expect(() => assertRecentLogin(now.getTime() / 1000 - 700, now)).toThrow();
    expect(() => assertRecentLogin(now.getTime() / 1000 - 60, now)).not.toThrow();
    const p = await add();
    await member(p.id, 'fam-bob');
    const target = (await profile.members(ALICE, p.id)).items.find((m) => m.role === 'MEMBER')!;
    expect(await code(profile.transferOwner(BOB, p.id, { memberId: target.id }))).toBe('403 F-MEMBER-OWNER-ONLY');
    expect(await code(profile.transferOwner(ALICE, p.id, { memberId: randomUUID() }))).toBe(
      '404 F-ERR-MEMBER-NOT-FOUND',
    );
    await profile.transferOwner(ALICE, p.id, { memberId: target.id });
    expect((await profile.get(BOB, p.id)).role).toBe('OWNER');
    expect((await profile.get(ALICE, p.id)).role).toBe('MEMBER');
    expect(await code(profile.update(ALICE, p.id, { birthYear: 1940 }))).toBe('403 F-MEMBER-OWNER-ONLY');
  });
});

describe('hesabı kapatma', () => {
  const setup = async () => {
    const p = await add(
      ALICE,
      { address: { line: 'Gül Sk. 1', city: 'İstanbul' }, doorAccessNote: 'Kod 4512' },
      new Date(),
    );
    await profile.addContact(ALICE, p.id, { name: 'Kızı', phone: PHONES.a });
    await member(p.id, 'fam-bob');
    const d = await device(p.id);
    const sub = (
      await h.rows<{ id: string }>(`SELECT id FROM profile.subscription WHERE protected_person_id = $1`, [p.id])
    )[0]!.id;
    await billing.apply({
      provider: 'FAKE',
      eventId: 'paid',
      type: 'PAYMENT_SUCCEEDED',
      occurredAt: new Date(),
      subscriptionId: sub,
      providerSubscriptionRef: 'fake_sub_x',
      rawType: 'payment.succeeded',
    });
    await h.pg.query(`INSERT INTO profile.check_plan (protected_person_id) VALUES ($1)`, [p.id]);
    await h.pg.query(
      `INSERT INTO event.check_call (id, protected_person_id, due_at, window_until, channel) VALUES (gen_random_uuid(), $1, now(), now(), 'CALL')`,
      [p.id],
    );
    return { p, d, sub };
  };

  it('vefat: abonelik, cihaz, alarm olmayan olay ve hatırlatmalar kapanır; aileye hiçbir bildirim gitmez', async () => {
    const { p, d } = await setup();
    const low = await openEvent(p.id, 'BATTERY_LOW', 3);
    await h.pg.query(
      `INSERT INTO notify.notification (id, dedupe_key, code, audience, urgency, protected_person_id, channel, recipient_kind, recipient_id)
       VALUES (gen_random_uuid(), 'q1', 'F-DAILY', 'FAMILY', 'INFO', $1, 'PUSH', 'PUSH_TARGET', 'x')`,
      [p.id],
    );
    expect(await code(termination.terminate(BOB, p.id, { reason: 'DECEASED' }))).toBe('403 F-MEMBER-OWNER-ONLY');
    expect(await code(termination.terminate(ALICE, p.id, { reason: 'X' }))).toMatch(/^400/);
    await termination.terminate(ALICE, p.id, { reason: 'DECEASED' });
    const v = await profile.get(ALICE, p.id);
    expect(v).toMatchObject({
      status: 'CANCELED',
      holdMode: null, // iç susturma "seyahatte" diye görünmez
      dailySummary: false,
      setup: { device: false },
      subscription: { effectiveStatus: 'CANCELED', protectionActive: false, payUrl: null },
    });
    expect(await billing.status(ALICE, p.id)).toMatchObject({ closed: { reason: 'DECEASED', pending: false } });
    expect(await h.rows('SELECT revoked_at IS NOT NULL AS off FROM device.device WHERE id = $1', [d])).toEqual([
      { off: true },
    ]);
    expect(await h.rows('SELECT state FROM event.event WHERE id = $1', [low])).toEqual([{ state: 'CLOSED' }]);
    expect(await h.rows('SELECT enabled FROM profile.check_plan')).toEqual([{ enabled: false }]);
    expect(await h.rows('SELECT 1 FROM event.check_call')).toEqual([]);
    const pending = await h.rows(
      `SELECT 1 FROM event.outbox WHERE topic = 'notify.requested' AND processed_at IS NULL AND pkey = $1`,
      [p.id],
    );
    expect(pending).toEqual([]);
    expect(await h.rows(`SELECT status FROM notify.notification`)).toEqual([{ status: 'failed' }]);
    await billing.sweep(new Date());
    expect(fake.canceled).toEqual(['fake_sub_x']);
    // Kapsama taraması "koruma yok" uyarısı üretmez.
    await protection.coverage.sweep(plus(2, new Date()));
    expect(await codes(p.id)).toEqual([]);
    // Yeniden başlatılamaz, değiştirilemez; tekrar istek etkisiz.
    expect(await code(billing.restart(ALICE, p.id))).toBe('409 F-ERR-ACCOUNT-CLOSED');
    expect(await code(profile.update(ALICE, p.id, { holdMode: null }))).toBe('409 F-ERR-ACCOUNT-CLOSED');
    expect(await code(termination.terminate(ALICE, p.id, { reason: 'DECEASED' }))).toBe('ok');
  });

  it('süren acil olay varken kapatma bekler; olay kapanınca uygulanır (S-C-056)', async () => {
    const { p, d } = await setup();
    const sos = await openEvent(p.id, 'SOS', 1);
    await termination.terminate(ALICE, p.id, { reason: 'OTHER' });
    expect(await billing.status(ALICE, p.id)).toMatchObject({ closed: { pending: true }, protectionActive: true });
    expect(await termination.sweep()).toEqual({ completed: 0, purged: 0 });
    expect(await h.rows('SELECT revoked_at FROM device.device WHERE id = $1', [d])).toEqual([{ revoked_at: null }]);
    expect(await h.rows('SELECT state FROM event.event WHERE id = $1', [sos])).toEqual([{ state: 'OPERATOR_QUEUE' }]);
    await h.pg.query(`UPDATE event.event SET state = 'CLOSED', closed_at = now() WHERE id = $1`, [sos]);
    expect(await termination.sweep()).toEqual({ completed: 1, purged: 0 });
    expect(await codes(p.id)).toEqual(['F-CANCEL-MEMBERS']);
    expect((await billing.status(ADMIN, p.id)).status).toBe('CANCELED');
  });

  it('30 gün sonra kişisel veri silinir; abonelik, olay ve rıza kaydı kalır', async () => {
    const { p, sub } = await setup();
    await profile.setMedical(ALICE, p.id, { allergies: ['Penisilin'] });
    await h.pg.query(
      `INSERT INTO health.vital_daily (protected_person_id, day, kind, slice, median, min, max, n)
       VALUES ($1, '2026-11-01', 'HR', 'REST', 70, 60, 80, 5)`,
      [p.id],
    );
    await h.pg.query(
      `INSERT INTO event.supervisor_alert (id, dedupe_key, code, event_type, at, protected_person_id)
       VALUES (gen_random_uuid(), 'a-own', 'O-ALARM-NO-EVENT', 'SOS', now(), $1),
              (gen_random_uuid(), 'a-other', 'O-ALARM-NO-EVENT', 'SOS', now(), 'baska-kisi')`,
      [p.id],
    );
    await termination.terminate(ALICE, p.id, { reason: 'CARE_HOME' });
    expect(await termination.sweep(plus(29, new Date()))).toEqual({ completed: 0, purged: 0 });
    expect(await termination.sweep(plus(31, new Date()))).toEqual({ completed: 0, purged: 1 });
    expect(await termination.sweep(plus(32, new Date()))).toEqual({ completed: 0, purged: 0 });
    const [row] = await h.rows<Record<string, unknown>>(`SELECT * FROM profile.protected_person WHERE id = $1`, [p.id]);
    expect(row).toMatchObject({
      display_name: '-',
      full_name: null,
      address_line: null,
      city: null,
      door_access_note_enc: null,
    });
    for (const t of [
      'profile.contact',
      'profile.family_member',
      'health.medical_summary',
      'health.vital_daily',
      'profile.check_plan',
    ])
      expect(await h.rows(`SELECT 1 FROM ${t}`), t).toEqual([]);
    expect(await h.rows(`SELECT status FROM profile.subscription WHERE id = $1`, [sub])).toEqual([
      { status: 'CANCELED' },
    ]);
    expect((await h.rows(`SELECT 1 FROM profile.consent WHERE person_id = $1`, [p.id])).length).toBeGreaterThan(0);
    // Uyarı satırı (vardiya geçmişi) kalır, kişi bağı kalkar; başka kişinin uyarısına dokunulmaz.
    expect(
      await h.rows(
        `SELECT dedupe_key, protected_person_id FROM event.supervisor_alert WHERE dedupe_key LIKE 'a-%' ORDER BY 1`,
      ),
    ).toEqual([
      { dedupe_key: 'a-other', protected_person_id: 'baska-kisi' },
      { dedupe_key: 'a-own', protected_person_id: null },
    ]);
    expect(await code(profile.get(ALICE, p.id))).toMatch(/^404/);
    expect(await code(billing.restart(ADMIN, p.id))).toBe('409 F-ERR-ACCOUNT-CLOSED');
  });

  it('vazgeçme: silinmeden yeniden başlatılırsa silme işi iptal olur; kapatmanın kapattığı ayarlar geri açılır', async () => {
    const { p } = await setup();
    const until = plus(10, new Date()).toISOString();
    await profile.update(ALICE, p.id, { dailySummary: true, holdMode: { kind: 'HOSPITAL', until } });
    const before = await profile.get(ALICE, p.id);
    await termination.terminate(ALICE, p.id, { reason: 'CARE_HOME' });
    expect(await h.rows('SELECT enabled FROM profile.check_plan')).toEqual([{ enabled: false }]);
    expect((await profile.get(ALICE, p.id)).holdMode).toBeNull();
    expect((await billing.restart(ALICE, p.id)).closed).toBeNull();
    expect(await termination.sweep(plus(31, new Date()))).toEqual({ completed: 0, purged: 0 });
    expect(await profile.get(ALICE, p.id)).toMatchObject({
      displayName: 'Ayşe Y.',
      dailySummary: true,
      holdMode: { kind: 'HOSPITAL', until },
      learningModeUntil: before.learningModeUntil,
      setup: { address: true, contacts: true, device: false }, // saat yeniden eşleştirilir
    });
    expect(await h.rows('SELECT enabled FROM profile.check_plan')).toEqual([{ enabled: true }]);
  });

  it('kapalı duran ayarlar yeniden başlatınca açılmaz; geçmiş bekleme modu geri gelmez', async () => {
    const { p } = await setup();
    await h.pg.query(`UPDATE profile.check_plan SET enabled = false`);
    await profile.update(ALICE, p.id, {
      dailySummary: false,
      holdMode: { kind: 'TRAVEL', until: plus(1, new Date()).toISOString() },
    });
    await termination.terminate(ALICE, p.id, { reason: 'OTHER' });
    await billing.restart(ALICE, p.id, plus(14, new Date()));
    expect(await profile.get(ALICE, p.id)).toMatchObject({ dailySummary: false, holdMode: null });
    expect(await h.rows('SELECT enabled FROM profile.check_plan')).toEqual([{ enabled: false }]);
  });

  it('olay kapanmasını bekleyen kapatma: adres ve kapı notu düzeltilebilir, istekten vazgeçilebilir', async () => {
    const { p, d, sub } = await setup();
    const sos = await openEvent(p.id, 'SOS', 1);
    await termination.terminate(ALICE, p.id, { reason: 'OTHER' });
    const v = await profile.update(ALICE, p.id, {
      address: { line: 'Lale Sk. 5', city: 'İstanbul' },
      doorAccessNote: 'Kod 9999',
    });
    expect(v).toMatchObject({ address: { line: 'Lale Sk. 5' }, doorAccessNote: 'Kod 9999' });
    await member(p.id, 'fam-eve');
    expect(await code(billing.restart({ kind: 'FAMILY', id: 'fam-eve' }, p.id))).toBe('403 F-ERR-SUB-OWNER-ONLY');
    // Vazgeçme: aynı abonelik sürer, olay kapanınca hiçbir şey kapanmaz.
    expect(await billing.restart(ALICE, p.id)).toMatchObject({ id: sub, status: 'ACTIVE', closed: null });
    await h.pg.query(`UPDATE event.event SET state = 'CLOSED', closed_at = now() WHERE id = $1`, [sos]);
    expect(await termination.sweep()).toEqual({ completed: 0, purged: 0 });
    expect(await h.rows('SELECT revoked_at FROM device.device WHERE id = $1', [d])).toEqual([{ revoked_at: null }]);
    expect(await codes(p.id)).toEqual([]);
    expect(await code(billing.restart(ALICE, p.id))).toBe('409 F-ERR-SUB-ACTIVE');
  });

  it('vefat isteği olay kapanmasını beklerken deneme biterse ödeme bildirimi gitmez', async () => {
    const p = await add();
    const sos = await openEvent(p.id, 'SOS', 1);
    await termination.terminate(ALICE, p.id, { reason: 'DECEASED' });
    await h.pg.query(`UPDATE event.event SET state = 'CLOSED', closed_at = $2 WHERE id = $1`, [sos, plus(20)]);
    for (const d of [24, 31, 40]) await billing.sweep(plus(d));
    expect(await codes(p.id)).toEqual([]);
    expect(await termination.sweep()).toEqual({ completed: 1, purged: 0 });
    expect(await codes(p.id)).toEqual([]);
  });
});

it('veri envanteri şemadaki her tabloyu anar (docs/security/veri-envanteri.md)', async () => {
  const doc = readFileSync(join(__dirname, '../../../docs/security/veri-envanteri.md'), 'utf8');
  const tables = await h.rows<{ name: string }>(
    `SELECT table_schema || '.' || table_name AS name FROM information_schema.tables
     WHERE table_type = 'BASE TABLE' AND table_schema IN
       ('audit', 'chain', 'device', 'event', 'health', 'identity', 'notify', 'profile', 'signal', 'telephony')`,
  );
  expect(tables.length).toBeGreaterThan(40);
  expect(tables.map((t) => t.name).filter((n) => !doc.includes(`\`${n}\``))).toEqual([]);
});

describe('destek bilgisi', () => {
  it('tanımsız alan null; eksik satıcı bilgisi yayımlanmaz', () => {
    expect(supportInfo({})).toEqual({ phone: null, email: null, serviceNumber: null, kvkkContact: null, seller: null });
    expect(supportInfo({ SELLER_NAME: 'A', SELLER_MERSIS: '1' }).seller).toBeNull();
    expect(
      supportInfo({
        SUPPORT_PHONE: ' +90 1 ',
        CPAAS_INBOUND_NUMBER: '+902',
        SELLER_NAME: 'A',
        SELLER_MERSIS: '1',
        SELLER_ADDRESS: 'B',
      }),
    ).toMatchObject({ phone: '+90 1', serviceNumber: '+902', seller: { name: 'A', mersis: '1', address: 'B' } });
  });
});
