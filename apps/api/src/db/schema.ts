import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  doublePrecision,
  integer,
  jsonb,
  pgSchema,
  primaryKey,
  smallint,
  text,
  time,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';

/**
 * Drizzle tablo tanımları. Kaynak gerçek: drizzle/migrations/*.sql (geri alınabilir, X-05).
 * Burada yalnız sorgulanan tablolar tanımlıdır; yeni modül kendi tablosunu kendi görevinde ekler.
 */
const timestamptz = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

export const signalSchema = pgSchema('signal');
export const eventSchema = pgSchema('event');
export const deviceSchema = pgSchema('device');

export const signal = signalSchema.table('signal', {
  time: timestamptz('time').notNull(),
  deviceId: text('device_id').notNull(),
  protectedPersonId: text('protected_person_id').notNull(),
  kind: text('kind').notNull(),
  value: doublePrecision('value'),
  payload: jsonb('payload').notNull(),
  idempotencyKey: text('idempotency_key').notNull(),
  receivedAt: timestamptz('received_at').notNull().defaultNow(),
});

/** T-062 günlük özet (kişinin yerel günü). */
export const dailySummary = signalSchema.table(
  'daily_summary',
  {
    protectedPersonId: text('protected_person_id').notNull(),
    day: text('day').notNull(),
    steps: integer('steps'),
    hrMin: integer('hr_min'),
    hrAvg: integer('hr_avg'),
    hrMax: integer('hr_max'),
    wristMinutes: integer('wrist_minutes').notNull().default(0),
    restStart: timestamptz('rest_start'),
    restEnd: timestamptz('rest_end'),
    computedAt: timestamptz('computed_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.protectedPersonId, t.day] })],
);

export const outbox = eventSchema.table('outbox', {
  id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
  topic: text('topic').notNull(),
  envelope: jsonb('envelope').notNull(),
  createdAt: timestamptz('created_at').notNull().defaultNow(),
  processedAt: timestamptz('processed_at'),
  /** Kalıcı (geçici olmayan) teslim hataları; maxAttempts'a ulaşınca DLQ. */
  attempts: integer('attempts').notNull().default(0),
  /** 0029: geçici altyapı hataları (bağlantı/failover/zaman aşımı); ayrı ve çok daha yüksek sınır (~1 saat). */
  transientAttempts: integer('transient_attempts').notNull().default(0),
  nextAttemptAt: timestamptz('next_attempt_at').notNull().defaultNow(),
  lastError: text('last_error'),
  /** 0038: sıra anahtarı (kişi, yoksa zarfın konu kimliği); aynı anahtarın satırları id sırasıyla teslim edilir. */
  pkey: text('pkey')
    .notNull()
    .generatedAlwaysAs(sql`coalesce(envelope #>> '{payload,protectedPersonId}', envelope ->> 'subjectUserId', '')`),
  /** 0038: core bölümü (pkey'e göre 0–31). Bölümler paralel işlenir. Veritabanı üretir. */
  part: smallint('part')
    .notNull()
    .generatedAlwaysAs(
      sql`((((hashtext(coalesce(envelope #>> '{payload,protectedPersonId}', envelope ->> 'subjectUserId', ''))) % 32) + 32) % 32)::smallint`,
    ),
  /** 0038: rutin ölçüm sinyali değil (alarm, cevap, olay geçişi …): anahtarı bölümde önce işlenir. */
  urgent: boolean('urgent')
    .notNull()
    .generatedAlwaysAs(
      sql`NOT (topic = 'signal.received' AND coalesce(envelope #>> '{payload,kind}', '') IN ('HEARTBEAT', 'HEART_RATE', 'STEPS', 'LOCATION', 'BATTERY', 'SPO2', 'SKIN_TEMP_DEVIATION'))`,
    ),
});

/** 0020: kritik olmayan (side) abonelerin teslim kuyruğu; abone başına sıralı, dead_at = abone DLQ'su. */
export const outboxSide = eventSchema.table('outbox_side', {
  id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
  outboxId: bigint('outbox_id', { mode: 'number' }).notNull(),
  topic: text('topic').notNull(),
  handler: text('handler').notNull(),
  envelope: jsonb('envelope').notNull(),
  createdAt: timestamptz('created_at').notNull().defaultNow(),
  processedAt: timestamptz('processed_at'),
  attempts: integer('attempts').notNull().default(0),
  nextAttemptAt: timestamptz('next_attempt_at').notNull().defaultNow(),
  lastError: text('last_error'),
  deadAt: timestamptz('dead_at'),
});

export const outboxDlq = eventSchema.table('outbox_dlq', {
  id: bigint('id', { mode: 'number' }).primaryKey(),
  topic: text('topic').notNull(),
  envelope: jsonb('envelope').notNull(),
  createdAt: timestamptz('created_at').notNull(),
  failedAt: timestamptz('failed_at').notNull().defaultNow(),
  attempts: integer('attempts').notNull(),
  lastError: text('last_error'),
});

export const device = deviceSchema.table('device', {
  id: uuid('id').primaryKey(),
  protectedPersonId: uuid('protected_person_id').notNull(),
  kind: text('kind').notNull(),
  model: text('model'),
  lastSeenAt: timestamptz('last_seen_at'),
  batteryPct: integer('battery_pct'),
  onWrist: boolean('on_wrist'),
  connectivity: text('connectivity'),
  createdAt: timestamptz('created_at').notNull().defaultNow(),
  // T-041
  enrolledAt: timestamptz('enrolled_at'),
  revokedAt: timestamptz('revoked_at'),
  osVersion: text('os_version'),
  appVersion: text('app_version'),
  pushProvider: text('push_provider'),
  pushToken: text('push_token'),
  pushSandbox: boolean('push_sandbox'),
  pushUpdatedAt: timestamptz('push_updated_at'),
  // T-085 (0030): çoklu cihaz modeli. Takılı bilgisi on_wrist (API'de onBody).
  modelId: text('model_id'),
  category: text('category'),
  tier: text('tier'),
  bodyLocation: text('body_location'),
  connectionPath: text('connection_path'),
  bridgeDeviceId: uuid('bridge_device_id'),
  voiceOrder: integer('voice_order'),
  nickname: text('nickname'),
  vendorDeviceId: text('vendor_device_id'),
  retiredAt: timestamptz('retired_at'),
  // T-086 (0030): şarj durumu (sinyal alımında yazılır).
  charging: boolean('charging').notNull().default(false),
  chargingSince: timestamptz('charging_since'),
  /** 0033 (T-087, S5.2): cihaza özel sesli arama numarası (E.164); yalnız arama anında okunur, log'a yazılmaz. */
  voiceNumber:
    text(
      'voice_number',
    ) /** 0037 (T-092): BLE köprülü cihazın adres özeti (HMAC; ham MAC tutulmaz). Köprü telefon bridgeDeviceId. */,
  bridgeAddressHash: text('bridge_address_hash'),
  /** 0041 (T-103): son HEARTBEAT payload.health ve sinyalin zamanı; hiç bildirmemiş cihazda null. */
  health: jsonb('health'),
  healthAt: timestamptz('health_at'),
  /** 0041 (docs/07 S2): aile Galaxy Watch'ta düşme algılamayı açtığını onayladı (hesap kimliği; ad yok). */
  fallConfirmedAt: timestamptz('fall_confirmed_at'),
  fallConfirmedBy: text('fall_confirmed_by'),
  /** 0041: eşleştirme koduyla gelen yeni cihaz bunu emekli etti (24 saat içinde geri alınabilir). */
  replacedBy: uuid('replaced_by'),
});

/** T-085 (0030) cihaz modeli kataloğu: yetenekler, pil ömrü. Kimlik bugün cihaz türüyle aynı. */
export const deviceModel = deviceSchema.table('device_model', {
  id: text('id').primaryKey(),
  vendor: text('vendor').notNull(),
  model: text('model').notNull(),
  category: text('category').notNull(),
  tier: text('tier').notNull(),
  capabilities: jsonb('capabilities').notNull(),
  batteryLifeH: integer('battery_life_h'),
  chargeTimeMin: integer('charge_time_min'),
  certifiedSw: text('certified_sw'),
  createdAt: timestamptz('created_at').notNull().defaultNow(),
});

export const profileSchema = pgSchema('profile');
export const healthSchema = pgSchema('health');

/** T-040 korunan kişi (0001 + 0009). Kapı notu şifreli (`v1:` FieldCipher). */
export const protectedPerson = profileSchema.table('protected_person', {
  id: uuid('id').primaryKey(),
  displayName: text('display_name').notNull(),
  birthYear: integer('birth_year'),
  language: text('language').notNull().default('tr'),
  countryCode: text('country_code').notNull().default('TR'),
  timezone: text('timezone').notNull().default('Europe/Istanbul'),
  status: text('status').notNull().default('TRIAL'),
  learningModeUntil: timestamptz('learning_mode_until'),
  addressLine: text('address_line'),
  district: text('district'),
  city: text('city'),
  postalCode: text('postal_code'),
  lat: doublePrecision('lat'),
  lng: doublePrecision('lng'),
  geocodedAt: timestamptz('geocoded_at'),
  doorAccessNoteEnc: text('door_access_note_enc'),
  dailySummaryEnabled: boolean('daily_summary_enabled').notNull().default(true),
  /** T-061: aile uygulaması son konumu görebilir mi (0041: varsayılan kapalı). */
  locationSharing: boolean('location_sharing').notNull().default(false),
  /** 0041 (T-103): yaşlı telefonundan aileye konumu kapattı; ailenin ayarını ezer, olay anındaki konumu etkilemez. */
  elderLocationOptout: boolean('elder_location_optout').notNull().default(false),
  /** 0031 (T-087, S5.9): işitme/konuşma güçlüğü — otomatik cevap "ulaşılamadı" sayılır. */
  hearingSpeechImpaired: boolean('hearing_speech_impaired').notNull().default(false),
  /** 0031 (S4.10): "hastanede / seyahatte" modu (HOSPITAL | TRAVEL) ve bitişi; ikisi birlikte dolu/boş. */
  holdMode: text('hold_mode'),
  holdUntil: timestamptz('hold_until'),
  /** 0035 (S4.10): kişiye özel tolerans (dk), kapsama boşluğu olay eşiğine eklenir. */
  coverageToleranceMin: integer('coverage_tolerance_min').notNull().default(0),
  /** 0044 (T-107): 112'ye okunacak ad soyad; displayName ekranda görünen ad. */
  fullName: text('full_name'),
  /** 0044: kurulum hatırlatmasının son gönderilen sırası. */
  setupNoticeSlot: integer('setup_notice_slot').notNull().default(0),
  createdAt: timestamptz('created_at').notNull().defaultNow(),
  updatedAt: timestamptz('updated_at').notNull().defaultNow(),
});

/** T-040 aile hesabı ↔ kişi (sahiplik). `subject` = consumers realm `sub`. */
export const familyMember = profileSchema.table('family_member', {
  id: uuid('id').primaryKey(),
  protectedPersonId: uuid('protected_person_id').notNull(),
  subject: text('subject').notNull(),
  role: text('role').notNull(),
  relation: text('relation'),
  createdAt: timestamptz('created_at').notNull().defaultNow(),
  /** 0044 (T-107): üyenin daveti kabul ederken yazdığı görünen ad. */
  displayName: text('display_name'),
});

/** 0044 (T-107) rıza kaydı: metin sürümü + sha256, sunucu zamanı. Kişi silinince kalır (yabancı anahtar yok). */
export const consent = profileSchema.table('consent', {
  id: uuid('id').primaryKey(),
  personId: uuid('person_id'),
  subjectKind: text('subject_kind').notNull(),
  subjectId: text('subject_id').notNull(),
  purpose: text('purpose').notNull(),
  textVersion: text('text_version').notNull(),
  textHash: text('text_hash').notNull(),
  accepted: boolean('accepted').notNull().default(true),
  channel: text('channel').notNull(),
  appVersion: text('app_version'),
  at: timestamptz('at').notNull().defaultNow(),
});

/** T-040 tıbbi özet: tek şifreli JSON; rıza zamanı zorunlu. */
export const medicalSummary = healthSchema.table('medical_summary', {
  protectedPersonId: uuid('protected_person_id').primaryKey(),
  ciphertext: text('ciphertext').notNull(),
  consentAt: timestamptz('consent_at').notNull(),
  consentBy: text('consent_by').notNull(),
  updatedAt: timestamptz('updated_at').notNull().defaultNow(),
});

export const subscription = profileSchema.table('subscription', {
  id: uuid('id').primaryKey(),
  protectedPersonId: uuid('protected_person_id').notNull(),
  plan: text('plan').notNull(),
  status: text('status').notNull(),
  startedAt: timestamptz('started_at').notNull().defaultNow(),
  renewsAt: timestamptz('renews_at'),
  canceledAt: timestamptz('canceled_at'),
  // T-060 (0016)
  countryCode: text('country_code').notNull().default('TR'),
  provider: text('provider'),
  providerCustomerRef: text('provider_customer_ref'),
  providerSubscriptionRef: text('provider_subscription_ref'),
  checkoutRef: text('checkout_ref'),
  trialEndsAt: timestamptz('trial_ends_at'),
  pastDueSince: timestamptz('past_due_since'),
  graceUntil: timestamptz('grace_until'),
  suspendedAt: timestamptz('suspended_at'),
  lastProviderEventAt: timestamptz('last_provider_event_at'),
  kvkkNoticeVersion: text('kvkk_notice_version'),
  explicitConsentAt: timestamptz('explicit_consent_at'),
  updatedAt: timestamptz('updated_at').notNull().defaultNow(),
  // 0045 (T-107)
  cancelAt: timestamptz('cancel_at'),
  trialUsed: boolean('trial_used').notNull().default(false),
  trialSubject: text('trial_subject'),
  trialEndNoticeAt: timestamptz('trial_end_notice_at'),
  renewNoticeAt: timestamptz('renew_notice_at'),
  reconciledAt: timestamptz('reconciled_at'),
  refundMinor: integer('refund_minor'),
});

/** 0045 (T-107) açılan her ödeme sayfası; iki sekmede açılanların ikisi de tamamlanabilir. */
export const checkoutSession = profileSchema.table(
  'checkout_session',
  {
    provider: text('provider').notNull(),
    ref: text('ref').notNull(),
    subscriptionId: uuid('subscription_id').notNull(),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
    completedAt: timestamptz('completed_at'),
    providerSubscriptionRef: text('provider_subscription_ref'),
    doubleCharge: boolean('double_charge').notNull().default(false),
    /** 0048: ödeyen sağlayıcı müşterisi (iade / ters ibraz eşlemesi). */
    providerCustomerRef: text('provider_customer_ref'),
    /** 0048: sonucu bilinmeyen sayfanın yeniden sorulması. */
    checkAttempts: integer('check_attempts').notNull().default(0),
    nextCheckAt: timestamptz('next_check_at'),
  },
  (t) => [primaryKey({ columns: [t.provider, t.ref] })],
);

/** 0045 (T-107) sağlayıcıda sonlandırılacak abonelikler (yeniden denemeli). */
export const providerCancel = profileSchema.table(
  'provider_cancel',
  {
    provider: text('provider').notNull(),
    providerSubscriptionRef: text('provider_subscription_ref').notNull(),
    subscriptionId: uuid('subscription_id'),
    reason: text('reason').notNull(),
    requestedAt: timestamptz('requested_at').notNull().defaultNow(),
    nextAttemptAt: timestamptz('next_attempt_at').notNull().defaultNow(),
    attempts: integer('attempts').notNull().default(0),
    doneAt: timestamptz('done_at'),
  },
  (t) => [primaryKey({ columns: [t.provider, t.providerSubscriptionRef] })],
);

/** 0045 (T-107) hizmeti sonlandırma ve 30 gün sonraki silme işi. */
export const accountTermination = profileSchema.table('account_termination', {
  protectedPersonId: uuid('protected_person_id').primaryKey(),
  reason: text('reason').notNull(),
  requestedAt: timestamptz('requested_at').notNull().defaultNow(),
  requestedBy: text('requested_by').notNull(),
  completedAt: timestamptz('completed_at'),
  purgeAt: timestamptz('purge_at').notNull(),
  purgedAt: timestamptz('purged_at'),
  restore: jsonb('restore'),
});

/** T-060 ödeme webhook'u tekrar ayıklama: (sağlayıcı, olay kimliği) bir kez. */
export const paymentWebhook = profileSchema.table(
  'payment_webhook',
  {
    provider: text('provider').notNull(),
    providerEventId: text('provider_event_id').notNull(),
    type: text('type').notNull(),
    subscriptionId: uuid('subscription_id'),
    outcome: text('outcome').notNull(),
    receivedAt: timestamptz('received_at').notNull().defaultNow(),
    providerSubscriptionRef: text('provider_subscription_ref'),
    /** 0048: para alındı, abonelik bulunamadı; taramada yeniden eşlenir, olmazsa O-PAYMENT-REVIEW. */
    needsReview: boolean('needs_review').notNull().default(false),
  },
  (t) => [primaryKey({ columns: [t.provider, t.providerEventId] })],
);

/** T-040/T-041 davet kodu: sha256(kod) saklanır; 15 dk, tek kullanım. */
export const invite = profileSchema.table('invite', {
  id: uuid('id').primaryKey(),
  protectedPersonId: uuid('protected_person_id').notNull(),
  codeHash: text('code_hash').notNull(),
  expiresAt: timestamptz('expires_at').notNull(),
  usedAt: timestamptz('used_at'),
  usedByDeviceId: uuid('used_by_device_id'),
  createdAt: timestamptz('created_at').notNull().defaultNow(),
});

/** T-040 aile üyesi (MEMBER) daveti: sha256(kod) saklanır; 72 saat, tek kullanım. created_by/used_by = OIDC sub. */
export const memberInvite = profileSchema.table('member_invite', {
  id: uuid('id').primaryKey(),
  protectedPersonId: uuid('protected_person_id').notNull(),
  codeHash: text('code_hash').notNull(),
  createdBy: text('created_by').notNull(),
  relation: text('relation'),
  expiresAt: timestamptz('expires_at').notNull(),
  usedAt: timestamptz('used_at'),
  usedBy: text('used_by'),
  createdAt: timestamptz('created_at').notNull().defaultNow(),
});

/** T-050 aranacak numaralar (asgari; tam profil T-040). */
export const contact = profileSchema.table('contact', {
  id: uuid('id').primaryKey(),
  protectedPersonId: text('protected_person_id').notNull(),
  role: text('role').notNull(),
  priority: integer('priority').notNull().default(1),
  displayName: text('display_name'),
  phoneE164: text('phone_e164').notNull(),
  createdAt: timestamptz('created_at').notNull().defaultNow(),
  /** 0031 (T-087, S5.6) anahtar sahibi: anahtarı var, eve varma süresi (dk), ulaşılabilir saatler "HH:MM-HH:MM". */
  hasKey: boolean('has_key').notNull().default(false),
  arrivalMin: integer('arrival_min'),
  reachableHours: text('reachable_hours'),
  /** 0044 (T-107): kişi "Beni çıkar" dediyse false (satır silinmez, öncelik 101+). */
  active: boolean('active').notNull().default(true),
  relation: text('relation'),
  noticeDue: boolean('notice_due').notNull().default(false),
  noticeSentAt: timestamptz('notice_sent_at'),
});

export const notifySchema = pgSchema('notify');

/** T-053 aile/kişi uygulamasının push token'ı. */
export const pushTarget = notifySchema.table('push_target', {
  id: uuid('id').primaryKey(),
  subject: text('subject').notNull(),
  platform: text('platform').notNull(),
  token: text('token').notNull(),
  updatedAt: timestamptz('updated_at').notNull().defaultNow(),
});

/** T-053 bildirim (alıcı × kanal). Metin ve numara yok: kod + alıcı kimliği. */
export const notification = notifySchema.table('notification', {
  id: uuid('id').primaryKey(),
  dedupeKey: text('dedupe_key').notNull(),
  code: text('code').notNull(),
  audience: text('audience').notNull(),
  urgency: text('urgency').notNull(),
  protectedPersonId: text('protected_person_id').notNull(),
  eventId: uuid('event_id'),
  channel: text('channel').notNull(),
  recipientKind: text('recipient_kind').notNull(),
  recipientId: text('recipient_id').notNull(),
  vars: jsonb('vars'),
  status: text('status').notNull().default('queued'),
  attempts: integer('attempts').notNull().default(0),
  nextAttemptAt: timestamptz('next_attempt_at').notNull().defaultNow(),
  leaseUntil: timestamptz('lease_until'),
  fallbackAt: timestamptz('fallback_at'),
  fallbackDone: boolean('fallback_done').notNull().default(false),
  fallbackOf: uuid('fallback_of'),
  providerId: text('provider_id'),
  error: text('error'),
  createdAt: timestamptz('created_at').notNull().defaultNow(),
  sentAt: timestamptz('sent_at'),
  deliveredAt: timestamptz('delivered_at'),
});

export const telephonySchema = pgSchema('telephony');

/** T-050 CPaaS araması. Numara tutulmaz (contact_id). */
export const call = telephonySchema.table('call', {
  id: uuid('id').primaryKey(),
  eventId: uuid('event_id').notNull(),
  stepN: integer('step_n').notNull(),
  operatorId: text('operator_id').notNull(),
  contactId: uuid('contact_id'),
  provider: text('provider').notNull(),
  providerCallId: text('provider_call_id'),
  status: text('status').notNull().default('queued'),
  answered: boolean('answered').notNull().default(false),
  suggestedResult: text('suggested_result'),
  durationSec: integer('duration_sec'),
  recordingRef: text('recording_ref'),
  recordingProviderId: text('recording_provider_id'),
  /** T-051: aranan bacak (konferans ve bekletme). */
  providerLegId: text('provider_leg_id'),
  conference: boolean('conference').notNull().default(false),
  held: boolean('held').notNull().default(false),
  /** 0033 (T-087): cihaz numarasıyla arandıysa aranan cihaz (rehber satırı yok). */
  deviceId: uuid('device_id'),
  parties: integer('parties').notNull().default(0),
  error: text('error'),
  createdAt: timestamptz('created_at').notNull().defaultNow(),
  updatedAt: timestamptz('updated_at').notNull().defaultNow(),
});

/** T-051 kalan: gelen SOS aramaları (numara yok; yalnız eşleşen kişi ve olay). */
export interface InboundAttempt {
  op: string;
  at: string;
  result: 'ringing' | 'answered' | 'no-answer' | 'busy' | 'failed' | 'canceled';
}
/** 0043: cevapsız gelen aramanın geri aranması (numara yok). */
export interface InboundCallback {
  by: string;
  at: string;
  sid?: string;
  answeredAt?: string;
  endedAt?: string;
}
export const inboundCall = telephonySchema.table('inbound_call', {
  id: uuid('id').primaryKey(),
  provider: text('provider').notNull(),
  providerCallId: text('provider_call_id').notNull(),
  protectedPersonId: text('protected_person_id'),
  eventId: uuid('event_id'),
  status: text('status').notNull().default('routing'),
  operatorId: text('operator_id'),
  attempts: jsonb('attempts').$type<InboundAttempt[]>().notNull().default([]),
  queuedAt: timestamptz('queued_at'),
  answeredAt: timestamptz('answered_at'),
  endedAt: timestamptz('ended_at'),
  durationSec: integer('duration_sec'),
  recordingRef: text('recording_ref'),
  recordingProviderId: text('recording_provider_id'),
  createdAt: timestamptz('created_at').notNull().defaultNow(),
  updatedAt: timestamptz('updated_at').notNull().defaultNow(),
  /** 0043: arayanın rehberdeki rolü (ELDER | CONTACT | NEIGHBOR | KEY_HOLDER). */
  callerRole: text('caller_role'),
  /** 0043: bağlanamayan arayanın numarası, yalnız şifreli ve en çok 24 saat (`caller_expires_at`). */
  callerEnc: text('caller_enc'),
  callerExpiresAt: timestamptz('caller_expires_at'),
  /** 0043: arayan numara birden çok korunan kişide kayıtlıysa adaylar; operatör seçer (`caller_expires_at`). */
  candidateIds: text('candidate_ids').array(),
  callback: jsonb('callback').$type<InboundCallback>(),
});

/** 0034 (T-089, S7.1): operatörün "Soru gönder" komutu ve cihazın cevabı (OK / HELP; boşsa bekliyor / cevapsız). */
export const devicePrompt = eventSchema.table('device_prompt', {
  id: uuid('id').primaryKey(),
  eventId: uuid('event_id').notNull(),
  deviceId: text('device_id').notNull(),
  operatorId: text('operator_id'),
  sentAt: timestamptz('sent_at').notNull(),
  until: timestamptz('until').notNull(),
  delivered: boolean('delivered').notNull(),
  answer: text('answer'),
  answeredAt: timestamptz('answered_at'),
  answeredBy: text('answered_by'),
});

/** T-072 (D-12) otomatik sesli ön eleme: olay başına bir arama. Numara ve konuşma dökümü tutulmaz. */
export const voiceScreening = eventSchema.table('voice_screening', {
  id: uuid('id').primaryKey(),
  eventId: uuid('event_id').notNull(),
  protectedPersonId: text('protected_person_id').notNull(),
  eventType: text('event_type').notNull(),
  contactId: uuid('contact_id'),
  provider: text('provider').notNull(),
  providerCallId: text('provider_call_id'),
  config: jsonb('config').notNull(),
  status: text('status').notNull().default('PENDING'),
  reason: text('reason'),
  input: text('input'),
  matched: text('matched'),
  confidence: doublePrecision('confidence'),
  callStatus: text('call_status'),
  sampled: boolean('sampled').notNull().default(false),
  createdAt: timestamptz('created_at').notNull().defaultNow(),
  finishedAt: timestamptz('finished_at'),
});

export const auditSchema = pgSchema('audit');

/** 0043: olay notu. `code` katalog anahtarıdır (O-NOTE-*). */
export interface EventNote {
  code: string;
  at: string;
}
export const event = eventSchema.table('event', {
  id: uuid('id').primaryKey(),
  protectedPersonId: text('protected_person_id').notNull(),
  type: text('type').notNull(),
  priority: integer('priority').notNull(),
  state: text('state').notNull(),
  createdAt: timestamptz('created_at').notNull().defaultNow(),
  devicePromptUntil: timestamptz('device_prompt_until'),
  escalatedAt: timestamptz('escalated_at'),
  operatorId: text('operator_id'),
  confirmedOutcome: text('confirmed_outcome'),
  closedAt: timestamptz('closed_at'),
  closeReason: text('close_reason'),
  location: jsonb('location'),
  sourceSignalIds: text('source_signal_ids').array().notNull().default([]),
  isTest: boolean('is_test').notNull().default(false),
  lockUntil: timestamptz('lock_until'),
  /** 0031 (T-088, S8.2): olayı bildiren cihazlar, doğrulanma zamanı, iptal eden cihaz. */
  sourceDeviceIds: text('source_device_ids').array().notNull().default([]),
  corroboratedAt: timestamptz('corroborated_at'),
  cancelledByDeviceId:
    text('cancelled_by_device_id') /** 0037 (T-092, S6.4): P2 değer kombinasyonu aynı öncelikte kuyruğun başına. */,
  headOfQueue: boolean('head_of_queue').notNull().default(false),
  /** 0042 (T-105): kapanışta aileye bırakılan özet { code, note }. */
  familySummary: jsonb('family_summary'),
  /** 0043: alarmın cihazda verildiği an (alım anından ileri değilse). */
  signalAt: timestamptz('signal_at'),
  /** 0043: operatöre gösterilecek sistem notları (katalog kodu + an; serbest metin yok). */
  notes: jsonb('notes').$type<EventNote[]>().notNull().default([]),
  /** 0046 (T-106): acil bildirim için hiçbir aile kanalına ulaşılamadığı ilk an. */
  familyUnreachableAt: timestamptz('family_unreachable_at'),
  /** 0050: alarm sayısı ve son alarm eklendiğindeki kaynak sayısı. */
  alarmCount: integer('alarm_count').notNull().default(0),
  lastAlarmSource: integer('last_alarm_source').notNull().default(0),
});

export const transition = eventSchema.table('transition', {
  id: uuid('id').primaryKey(),
  eventId: uuid('event_id').notNull(),
  fromState: text('from_state'),
  toState: text('to_state').notNull(),
  actorKind: text('actor_kind').notNull(),
  actorId: text('actor_id'),
  at: timestamptz('at').notNull().defaultNow(),
  note: text('note'),
  seq: bigint('seq', { mode: 'number' }).generatedAlwaysAsIdentity(),
});

export const auditLog = auditSchema.table('log', {
  id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
  at: timestamptz('at').notNull().defaultNow(),
  actorKind: text('actor_kind').notNull(),
  actorId: text('actor_id'),
  action: text('action').notNull(),
  entityType: text('entity_type').notNull(),
  entityId: text('entity_id').notNull(),
  data: jsonb('data'),
});

export const chainSchema = pgSchema('chain');

export const procedureTemplate = chainSchema.table(
  'procedure_template',
  {
    country: text('country').notNull(),
    version: integer('version').notNull(),
    checksum: text('checksum').notNull(),
    content: jsonb('content').notNull(),
    loadedAt: timestamptz('loaded_at').notNull().defaultNow(),
    loadedBy: text('loaded_by'),
  },
  (t) => [primaryKey({ columns: [t.country, t.version] })],
);

/** T-021 zincir: olay başına bir koşu, adımlar sırayla. */
export const chainRun = chainSchema.table('chain_run', {
  id: uuid('id').primaryKey(),
  eventId: uuid('event_id').notNull(),
  procedureCountry: text('procedure_country').notNull(),
  procedureVersion: integer('procedure_version').notNull(),
  rulesVersion: integer('rules_version').notNull(),
  createdAt: timestamptz('created_at').notNull().defaultNow(),
  /** 0019: zincirin planlandığı olay türü / test bayrağı (olay yükseltilince yeniden planlanır). */
  eventType: text('event_type'),
  isTest: boolean('is_test'),
});

export const chainStep = chainSchema.table(
  'chain_step',
  {
    runId: uuid('run_id').notNull(),
    n: integer('n').notNull(),
    kind: text('kind').notNull(),
    target: text('target').notNull(),
    contactIndex: integer('contact_index'),
    labelCode: text('label_code').notNull(),
    scriptCode: text('script_code'),
    timeoutSec: integer('timeout_sec').notNull(),
    required: boolean('required').notNull(),
    calledAt: timestamptz('called_at'),
    result: text('result'),
    assessment: text('assessment'),
    note: text('note'),
    reason: text('reason'),
    operatorId: text('operator_id'),
    completedAt: timestamptz('completed_at'),
    scriptReadAt: timestamptz('script_read_at'),
    /** 0031 (T-087): P1 sesli cihaz adımında otomatik cevap süresi (sn). */
    autoAnswerSec: integer('auto_answer_sec'),
    /** 0042 (T-105): dört soru, yakının kişinin yanında olması, operatörün geri açtığı adım. */
    triage: jsonb('triage'),
    withPerson: boolean('with_person'),
    reopenedAt: timestamptz('reopened_at'),
    /** 0042: 112 betiğinin operatöre gösterdiği yer (yalnız 112 adımında; '' = yer yoktu). Kişisel veri. */
    spokenPlace: text('spoken_place'),
  },
  (t) => [primaryKey({ columns: [t.runId, t.n] })],
);

export const protectionState = eventSchema.table('protection_state', {
  protectedPersonId: text('protected_person_id').primaryKey(),
  state: text('state').notNull(),
  since: timestamptz('since').notNull().defaultNow(),
  reason: text('reason'),
  watchOnWrist: boolean('watch_on_wrist'),
  watchSeenAt: timestamptz('watch_seen_at'),
  phoneSeenAt: timestamptz('phone_seen_at'),
  updatedAt: timestamptz('updated_at').notNull().defaultNow(),
});

/** T-085/T-086 (0030) kapsama durumu; olgular (cihaz başına son durum) `devices` JSON'unda. */
export const coverageState = eventSchema.table('coverage_state', {
  protectedPersonId: text('protected_person_id').primaryKey(),
  level: text('level').notNull(),
  rawLevel: text('raw_level').notNull(),
  since: timestamptz('since').notNull(),
  reasons: text('reasons').array().notNull().default([]),
  capabilities: jsonb('capabilities').notNull(),
  devices: jsonb('devices').notNull().default({}),
  bridgeSeenAt: timestamptz('bridge_seen_at'),
  gapSince: timestamptz('gap_since'),
  gapCause: text('gap_cause'),
  gapOffPlan: boolean('gap_off_plan').notNull().default(false),
  gapSent: text('gap_sent').array().notNull().default([]),
  noneSince: timestamptz('none_since'),
  noneSent: text('none_sent').array().notNull().default([]),
  intentUntil: timestamptz('intent_until'),
  planCheckedOn: text('plan_checked_on'),
  updatedAt: timestamptz('updated_at').notNull().defaultNow(),
  /** 0035 (S4.3): şarj penceresi öğrenmesinin yapıldığı yerel gün. */
  planLearnedOn: text('plan_learned_on'),
  /** 0035 (S4.10): kronik boşluk dönemi (P3 yerine plan) ve son temizlenme. */
  chronicGapSince: timestamptz('chronic_gap_since'),
  chronicClearedAt: timestamptz('chronic_cleared_at'),
});

export const coverageHistory = eventSchema.table('coverage_history', {
  id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
  protectedPersonId: text('protected_person_id').notNull(),
  fromLevel: text('from_level'),
  level: text('level').notNull(),
  reasons: text('reasons').array().notNull().default([]),
  at: timestamptz('at').notNull(),
});

/** T-086 (0030) şarj penceresi (S4.3). */
export const chargingPlan = eventSchema.table('charging_plan', {
  protectedPersonId: text('protected_person_id').primaryKey(),
  windowStart: text('window_start').notNull(),
  windowEnd: text('window_end').notNull(),
  source: text('source').notNull().default('DEFAULT'),
  nightChargeAllowed: boolean('night_charge_allowed').notNull().default(false),
  nightAckAt: timestamptz('night_ack_at'),
  nightAckBy: text('night_ack_by'),
  updatedAt: timestamptz('updated_at').notNull().defaultNow(),
  updatedBy: text('updated_by'),
  /** 0035 (S4.3): öğrenilmiş pencerenin geçerli gün sayısı ve zamanı. */
  learnedDays: integer('learned_days'),
  learnedAt: timestamptz('learned_at'),
});

/** 0035 (S4.10): olay eşiğine ulaşan kapsama boşlukları (kronik boşluk sayımı). */
export const coverageGap = eventSchema.table('coverage_gap', {
  sourceId: text('source_id').primaryKey(),
  protectedPersonId: text('protected_person_id').notNull(),
  reason: text('reason').notNull(),
  at: timestamptz('at').notNull(),
  chronic: boolean('chronic').notNull().default(false),
});

/** T-014 kişiye özel eşikler (0005) + T-070 öğrenme (0011). Saatler kişinin saat diliminde. */
export const threshold = eventSchema.table('threshold', {
  protectedPersonId: text('protected_person_id').primaryKey(),
  sleepStart: time('sleep_start').notNull().default('22:00'),
  sleepEnd: time('sleep_end').notNull().default('08:00'),
  inactivityMin: integer('inactivity_min'),
  /** T-061: düşme sorusu cevap süresi (sn, 30–90); null → kural paketi. */
  fallPromptSec: integer('fall_prompt_sec'),
  sleepSource: text('sleep_source').notNull().default('DEFAULT'),
  inactivitySource: text('inactivity_source').notNull().default('DEFAULT'),
  learnedAt: timestamptz('learned_at'),
  learnedDays: integer('learned_days'),
  reportSentAt: timestamptz('report_sent_at'),
  updatedAt: timestamptz('updated_at').notNull().defaultNow(),
});

/** T-071 yanlış alarm (olay başına bir kayıt). */
export const falseAlarm = eventSchema.table('false_alarm', {
  id: uuid('id').primaryKey(),
  eventId: uuid('event_id').notNull(),
  protectedPersonId: text('protected_person_id').notNull(),
  eventType: text('event_type').notNull(),
  cause: text('cause').notNull(),
  at: timestamptz('at').notNull().defaultNow(),
  reviewAt: timestamptz('review_at'),
});

/** T-071 C-12 aile geri bildirimi. */
export const familyFeedback = eventSchema.table(
  'family_feedback',
  {
    eventId: uuid('event_id').notNull(),
    subject: text('subject').notNull(),
    real: boolean('real').notNull(),
    at: timestamptz('at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.eventId, t.subject] })],
);

/** T-074 (E-11) operatör durumu ve son görülme (WS bağlantısı). */
export const identitySchema = pgSchema('identity');
export const operator = identitySchema.table('operator', {
  subject: text('subject').primaryKey(),
  displayName: text('display_name'),
  kind: text('kind').notNull().default('OPERATOR'),
  status: text('status').notNull().default('AVAILABLE'),
  statusAt: timestamptz('status_at').notNull().defaultNow(),
  statusBy: text('status_by'),
  lastSeenAt: timestamptz('last_seen_at'),
  /** 0040: amirin nöbet numarası (FieldCipher, AAD `oncall:<subject>`); log'a ve denetime yazılmaz. */
  oncallPhone: text('oncall_phone'),
  /** 0040: durum nedeni (MEAL | TRAINING | TECH | ASSIGN_MISSED). */
  statusReason: text('status_reason'),
});

/** 0040: kimlik sunucusu kapalıyken soğuk başlangıç için son başarılı JWKS (açık anahtarlar). */
export const jwksCache = identitySchema.table('jwks_cache', {
  issuer: text('issuer').primaryKey(),
  jwks: jsonb('jwks').notNull(),
  fetchedAt: timestamptz('fetched_at').notNull(),
});

/** T-074 amir bayrakları (ör. `overflow`: yedek merkeze taşma; v2.0'da gerçek yönlendirme). */
export const supervisorFlag = eventSchema.table('supervisor_flag', {
  key: text('key').primaryKey(),
  enabled: boolean('enabled').notNull(),
  changedAt: timestamptz('changed_at').notNull().defaultNow(),
  changedBy: text('changed_by'),
});

/** 0039: otomatik atama teklifi; outcome null = operatörün kabulünü bekliyor. */
export const assignment = eventSchema.table('assignment', {
  id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
  eventId: uuid('event_id').notNull(),
  operatorId: text('operator_id').notNull(),
  offeredAt: timestamptz('offered_at').notNull(),
  expiresAt: timestamptz('expires_at').notNull(),
  outcome: text('outcome'),
  decidedAt: timestamptz('decided_at'),
});

/** 0022: 112 bildirim ve intikal takibi. */
export const dispatch = eventSchema.table('dispatch', {
  eventId: uuid('event_id').primaryKey(),
  protectedPersonId: text('protected_person_id').notNull(),
  status: text('status').notNull().default('NOTIFIED'),
  notifiedAt: timestamptz('notified_at').notNull(),
  notifiedBy: text('notified_by'),
  caseRef: text('case_ref'),
  etaMin: integer('eta_min'),
  hospital: text('hospital'),
  acceptedAt: timestamptz('accepted_at'),
  enRouteAt: timestamptz('en_route_at'),
  onSceneAt: timestamptz('on_scene_at'),
  transportingAt: timestamptz('transporting_at'),
  atHospitalAt: timestamptz('at_hospital_at'),
  completedAt: timestamptz('completed_at'),
  cancelledAt: timestamptz('cancelled_at'),
  checks: integer('checks').notNull().default(0),
  lastCheckAt: timestamptz('last_check_at'),
  updatedAt: timestamptz('updated_at').notNull().defaultNow(),
  /** 0042 (T-105): aranma nedeni ve 112'ye söylenen yer. */
  reason: text('reason'),
  spokenPlace: text('spoken_place'),
});

export const dispatchUpdate = eventSchema.table('dispatch_update', {
  id: uuid('id').primaryKey(),
  eventId: uuid('event_id').notNull(),
  status: text('status').notNull(),
  at: timestamptz('at').notNull(),
  actorKind: text('actor_kind').notNull(),
  actorId: text('actor_id'),
  source: text('source').notNull(),
  note: text('note'),
  followUp: boolean('follow_up').notNull().default(false),
});

/** 0023: düzenli "yanınızdayız" arama planı ve dönem satırları. */
export const checkPlan = profileSchema.table('check_plan', {
  protectedPersonId: uuid('protected_person_id').primaryKey(),
  enabled: boolean('enabled').notNull().default(true),
  frequency: text('frequency').notNull().default('WEEKLY'),
  weekday: integer('weekday').notNull().default(3),
  localTime: text('local_time').notNull().default('11:00'),
  channel: text('channel').notNull().default('BOTH'),
  windowMin: integer('window_min').notNull().default(120),
  updatedAt: timestamptz('updated_at').notNull().defaultNow(),
  updatedBy: text('updated_by'),
});

export const checkCall = eventSchema.table('check_call', {
  id: uuid('id').primaryKey(),
  protectedPersonId: uuid('protected_person_id').notNull(),
  dueAt: timestamptz('due_at').notNull(),
  windowUntil: timestamptz('window_until').notNull(),
  channel: text('channel').notNull(),
  status: text('status').notNull().default('SCHEDULED'),
  eventId: uuid('event_id'),
  startedAt: timestamptz('started_at'),
  completedAt: timestamptz('completed_at'),
  operatorId: text('operator_id'),
  outcome: text('outcome'),
  attempts: integer('attempts').notNull().default(0),
});

/** 0025: kalıcı amir uyarıları ve "gördüm". */
export const supervisorAlert = eventSchema.table('supervisor_alert', {
  id: uuid('id').primaryKey(),
  dedupeKey: text('dedupe_key').notNull().unique(),
  code: text('code').notNull(),
  /** 0040: olayı olmayan uyarıda (O-NO-OPERATOR) boş. */
  eventId: text('event_id'),
  eventType: text('event_type').notNull(),
  operatorId: text('operator_id'),
  at: timestamptz('at').notNull(),
  ackedAt: timestamptz('acked_at'),
  ackedBy: text('acked_by'),
  /** 0040: "Gördüm" kapatmaz; koşul bitince sistem `resolvedAt` yazar. */
  persistent: boolean('persistent').notNull().default(false),
  resolvedAt: timestamptz('resolved_at'),
  /** 0043: olayı olmayan alarm uyarısında aranacak kişi. */
  protectedPersonId: text('protected_person_id'),
});

/** 0040: nöbetçi araması (olay + kod başına bir); numara burada tutulmaz. */
export const oncallCall = eventSchema.table('oncall_call', {
  dedupeKey: text('dedupe_key').primaryKey(),
  code: text('code').notNull(),
  eventId: uuid('event_id'),
  createdAt: timestamptz('created_at').notNull(),
  nextAt: timestamptz('next_at').notNull(),
  attempts: integer('attempts').notNull().default(0),
  status: text('status').notNull().default('PENDING'),
  decidedAt: timestamptz('decided_at'),
});

/** 0024: personel web push aboneliği (amir uyarıları). */
export const webPushSubscription = identitySchema.table('web_push_subscription', {
  endpoint: text('endpoint').primaryKey(),
  subject: text('subject').notNull(),
  roles: text('roles').array().notNull().default([]),
  p256dh: text('p256dh').notNull(),
  auth: text('auth').notNull(),
  createdAt: timestamptz('created_at').notNull().defaultNow(),
  lastOkAt: timestamptz('last_ok_at'),
  failures: integer('failures').notNull().default(0),
});

// ---- 0036 · T-085 OEM ortak cihazları (docs/07 S2.5–S2.7, S4.9) ----

/** Kişi/cihaz ↔ üretici bağlantısı. Üretici hesap kimliği ve belirteç yalnız şifreli (FieldCipher). */
export const vendorLink = deviceSchema.table('vendor_link', {
  id: uuid('id').primaryKey(),
  partner: text('partner').notNull(),
  vendorDeviceId: text('vendor_device_id').notNull(),
  vendorAccountEnc: text('vendor_account_enc'),
  tokenEnc: text('token_enc'),
  deviceId: uuid('device_id').notNull(),
  protectedPersonId: uuid('protected_person_id').notNull(),
  modelId: text('model_id').notNull(),
  status: text('status').notNull().default('ACTIVE'),
  dataRegion: text('data_region').notNull(),
  consentBasis: text('consent_basis').notNull(),
  consentAt: timestamptz('consent_at'),
  createdAt: timestamptz('created_at').notNull().defaultNow(),
  createdBy: text('created_by'),
  revokedAt: timestamptz('revoked_at'),
});

/** Webhook tekrar koruması: (ortak, nonce) bir kez. */
export const partnerDelivery = deviceSchema.table(
  'partner_delivery',
  {
    partner: text('partner').notNull(),
    nonce: text('nonce').notNull(),
    receivedAt: timestamptz('received_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.partner, t.nonce] })],
);

/** Ortak gecikmesi örnekleri (ms). */
export const partnerLatency = deviceSchema.table('partner_latency', {
  id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
  partner: text('partner').notNull(),
  at: timestamptz('at').notNull(),
  latencyMs: integer('latency_ms').notNull(),
});

/** Ortak başına son gecikme değerlendirmesi; degraded_since → kapsamada PARTNER_LATENCY. */
export const partnerStatus = deviceSchema.table('partner_status', {
  partner: text('partner').primaryKey(),
  samples: integer('samples').notNull().default(0),
  p95Ms: integer('p95_ms'),
  p99Ms: integer('p99_ms'),
  degradedSince: timestamptz('degraded_since'),
  checkedAt: timestamptz('checked_at'),
});

/** Operasyon iş emri (S4.9): kolye pil değişimi. */
export const workOrder = deviceSchema.table('work_order', {
  id: uuid('id').primaryKey(),
  kind: text('kind').notNull(),
  status: text('status').notNull().default('OPEN'),
  reason: text('reason').notNull(),
  deviceId: uuid('device_id').notNull(),
  protectedPersonId: uuid('protected_person_id').notNull(),
  batteryPct: integer('battery_pct'),
  predictedEndAt: timestamptz('predicted_end_at'),
  dueAt: timestamptz('due_at').notNull(),
  createdAt: timestamptz('created_at').notNull(),
  closedAt: timestamptz('closed_at'),
  closedBy: text('closed_by'),
  closeReason: text('close_reason'),
});

/** Uzun ömürlü pilli cihazın pil eğilimi ve aylık test hatırlatması. */
export const pendantMaintenance = deviceSchema.table('pendant_maintenance', {
  deviceId: uuid('device_id').primaryKey(),
  protectedPersonId: uuid('protected_person_id').notNull(),
  baselinePct: integer('baseline_pct'),
  baselineAt: timestamptz('baseline_at'),
  lastPct: integer('last_pct'),
  lastAt: timestamptz('last_at'),
  testRemindedAt: timestamptz('test_reminded_at'),
});

// ---- 0037 · T-092 değer kuralları (docs/07 S6). health şeması: yalnız olay anında çözülür, log'a yazılmaz. ----

/** Geçerli ham örnekler (30 gün). kind HR / SPO2 / SKIN_TEMP; slice SLEEP / REST / ACTIVE. */
export const vitalSample = healthSchema.table('vital_sample', {
  id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
  protectedPersonId: text('protected_person_id').notNull(),
  deviceId: text('device_id').notNull(),
  kind: text('kind').notNull(),
  value: doublePrecision('value').notNull(),
  at: timestamptz('at').notNull(),
  quality: text('quality').notNull(),
  slice: text('slice').notNull(),
  worn: boolean('worn').notNull(),
  still: boolean('still').notNull(),
  eligible: boolean('eligible').notNull(),
  sourceKey: text('source_key').notNull(),
});

/** Kişi başına değer ayarları: öğrenme başlangıcı, kişiye özel eşikler (aile onayı + doktor notu işareti). */
export const vitalProfile = healthSchema.table('vital_profile', {
  protectedPersonId: text('protected_person_id').primaryKey(),
  learningStartedAt: timestamptz('learning_started_at'),
  lowHr: integer('low_hr'),
  highHr: integer('high_hr'),
  spo2Low: integer('spo2_low'),
  copd: boolean('copd').notNull().default(false),
  trendsMuted: boolean('trends_muted').notNull().default(false),
  familyConsentBy: text('family_consent_by'),
  familyConsentAt: timestamptz('family_consent_at'),
  doctorNote: boolean('doctor_note').notNull().default(false),
  doctorNoteRef: text('doctor_note_ref'),
  updatedAt: timestamptz('updated_at').notNull().defaultNow(),
  updatedBy: text('updated_by'),
});

/** Tetiklenen değer kuralları (olay, aile eğilimi, haftalık sınır, düşme vurgusu). */
export const vitalAlert = healthSchema.table('vital_alert', {
  id: uuid('id').primaryKey(),
  protectedPersonId: text('protected_person_id').notNull(),
  rule: text('rule').notNull(),
  outcome: text('outcome').notNull(),
  priority: integer('priority'),
  value: doublePrecision('value').notNull(),
  runStart: timestamptz('run_start').notNull(),
  at: timestamptz('at').notNull(),
  eventId: uuid('event_id'),
  escalatedAt: timestamptz('escalated_at'),
  falseAlarmAt: timestamptz('false_alarm_at'),
});

/** Amirin eşik incelemesi kuyruğu (değer yazılmaz). */
export const vitalReview = healthSchema.table('vital_review', {
  id: uuid('id').primaryKey(),
  protectedPersonId: text('protected_person_id').notNull(),
  rule: text('rule').notNull(),
  reason: text('reason').notNull(),
  dedupeKey: text('dedupe_key').notNull(),
  createdAt: timestamptz('created_at').notNull(),
  resolvedAt: timestamptz('resolved_at'),
  resolvedBy: text('resolved_by'),
  note: text('note'),
});
