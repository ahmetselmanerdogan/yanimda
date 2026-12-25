import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { t } from '@yanimda/messages';
import { and, asc, count, desc, eq, isNotNull, or, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';

import { fail } from '../../common/catalog-error';
import { FieldCipher } from '../../common/field-cipher';
import { safeError } from '../../common/safe-error';
import { DB, type Db, type Tx } from '../../db/client';
import {
  accountTermination,
  auditLog,
  event,
  familyMember,
  medicalSummary,
  protectedPerson,
  subscription,
} from '../../db/schema';
import { assertLaunchOpen, launchBlockers } from '../billing/launch-gate';
import { kvkkNoticeVersionOf, legalTexts } from '../billing/legal-texts';
import { type EffectiveStatus, GRACE_DAYS, TRIAL_DAYS } from '../billing/lifecycle';
import { currentSubscription, effectiveNow, iso } from '../billing/subscription-protection';
import { EnrollmentService } from '../device/enrollment.service';
import { EventService } from '../event/event.service';
import { learningOf, loadRulePack, RULES, type RulesProvider, staticRules } from '../event/rules.loader';
import { normalizeAddress, provinceServed } from './address';
import { type ConsentChannel, latestConsent, recordConsents } from './consents';
import { addContact, deleteContact, items, orderContacts, patchContact, replaceAll } from './contact-items';
import type { Actor } from './contacts';
import { GEOCODER, type Geocoder } from './geocoder';
import { acceptMemberInvite, createMemberInvite, listMembers, removeMember, transferOwner } from './members';

export const FIELD_CIPHER = Symbol('FIELD_CIPHER');

export interface Address {
  line: string;
  district: string | null;
  city: string;
  postalCode: string | null;
  lat: number | null;
  lng: number | null;
}
export interface PersonView {
  id: string;
  displayName: string;
  birthYear: number | null;
  language: string;
  timezone: string;
  status: string;
  /** D-06 (T-070): bu ana kadar öğrenme modu; geçmişse null değil ama aktif değil. */
  learningModeUntil: string | null;
  address: Address | null;
  doorAccessNote: string | null;
  myRole: 'OWNER' | 'MEMBER' | null;
  /** F-DAILY günlük bildirimi açık mı (C-07). */
  dailySummary: boolean;
  /** T-061 (C-09): aile uygulaması son konumu görür mü. */
  locationSharing: boolean;
  /** T-087 (docs/07 S5.9): işitme/konuşma güçlüğü — otomatik cevap ulaşılamadı sayılır, yakınlara erken geçilir. */
  hearingSpeechImpaired: boolean;
  /**
   * S4.10 "hastanede / seyahatte" modu (bitiş tarihli): bu sürede kapsama uyarıları durur (T-085/T-086), SOS ve
   * düşme her zaman çalışır. Süresi geçmişse null.
   */
  holdMode: { kind: HoldKind; until: string } | null;
  /**
   * S4.10 kronik boşluk planı: kişiye özel tolerans (dk, 0–240). KAPSAMA BOŞLUĞU olay eşiğine (şarj 120 dk, kapsama
   * YOK 60 dk) eklenir; değişince kronik boşluk dönemi biter, sayım yeniden başlar.
   */
  coverageToleranceMin: number;
  medical: { present: boolean; consentAt: string | null; updatedAt: string | null };
  createdAt: string;
  // T-107 (sözleşme S5)
  /** Kurulum adımları; `complete` = adres + aranacak kişi + saat. `consentRenewal`: aydınlatma metni yenilendi. */
  setup: {
    address: boolean;
    contacts: boolean;
    device: boolean;
    test: boolean;
    complete: boolean;
    consentRenewal: boolean;
  };
  subscription: {
    effectiveStatus: EffectiveStatus | 'NONE';
    protectionActive: boolean;
    until: string | null;
    /** Hesap sahibinin ödeme adımı (aile web); ödeme gerekmiyorsa ya da çağıran sahip değilse null. */
    payUrl: string | null;
  };
  /** `myRole` ile aynı; yönetici çağrısında OWNER yetkisindedir. */
  role: 'OWNER' | 'MEMBER';
  /** 112'ye okunacak ad soyad (displayName ekranda görünen ad). */
  fullName: string | null;
  medicalUpdatedAt: string | null;
}

export interface CreateOptions {
  /** Onaylanan aydınlatma sürümü ve kanal; rıza kaydına yazılır. */
  consent?: { channel: ConsentChannel; kvkkNoticeVersion: string };
  /** Hesap sahibinin adı (üye listesi, "sizi ekledi" SMS'i). */
  ownerName?: string;
}
/** Bir hesabın koruyabileceği en çok kişi (`MAX_PERSONS_PER_OWNER`, varsayılan 4). */
export const maxPersonsPerOwner = (env: NodeJS.ProcessEnv = process.env): number => {
  const n = Number(env.MAX_PERSONS_PER_OWNER || 4);
  return Number.isInteger(n) && n > 0 ? n : 4;
};
const PHONE_KINDS = ['ANDROID_PHONE', 'IOS_PHONE'];
export const HOLD_KINDS = ['HOSPITAL', 'TRAVEL'] as const;
export type HoldKind = (typeof HOLD_KINDS)[number];
/** Bekleme modunun en uzun süresi. */
export const HOLD_MAX_DAYS = 180;
/** S4.10 kişiye özel kapsama boşluğu toleransının üst sınırı (dk; migration 0035 CHECK ile aynı). */
export const TOLERANCE_MAX_MIN = 240;
export const BLOOD_TYPES = ['0+', '0-', 'A+', 'A-', 'B+', 'B-', 'AB+', 'AB-'] as const;
export interface Medical {
  conditions: string[];
  medications: string[];
  allergies: string[];
  bloodType: (typeof BLOOD_TYPES)[number] | null;
  notes: string | null;
}
/** Olay anında operatöre: kişi + çözülmüş tıbbi özet + kapı notu (T-040, E-03/E-06). */
export interface EventPersonCard {
  displayName: string;
  age: number | null;
  address: string | null;
  location: { lat: number; lng: number } | null;
  doorAccessNote: string | null;
  medical: Medical | null;
  /**
   * T-089 (S7.7) aynı adreste (normalleştirilmiş adres) etkin başka korunan kişi: yalnız ad, kimlik ve açık olayı —
   * eş ilk ulaşılacak kişi olabilir. Onun sağlık verisi, kapı notu, numarası asla verilmez.
   */
  sameAddress: SameAddressPerson[];
}
export interface SameAddressPerson {
  protectedPersonId: string;
  displayName: string;
  /** Bu kişinin açık olayı (konsol bağlantısı); yoksa null. */
  openEventId: string | null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ctxDoor = (id: string) => `door:${id}`;
const ctxMedical = (id: string) => `medical:${id}`;

type Row = typeof protectedPerson.$inferSelect;
type Patch = Partial<Omit<typeof protectedPerson.$inferInsert, 'id'>>;

/**
 * T-040 profil (C-02, C-03, C-04). Yetki: ADMIN hepsini; FAMILY yalnız family_member kaydı olan kişileri görür,
 * diğerleri 404 (varlığı sızdırılmaz). Kapı notu ve tıbbi özet AES-256-GCM ile şifreli; tıbbi özet aileye de geri
 * okunmaz (yalnız var/yok ve rıza zamanı), yalnız olay anında olayı yürüten operatöre çözülür (`eventCard`).
 */
@Injectable()
export class ProfileService {
  private readonly log = new Logger('Profile');

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(FIELD_CIPHER) private readonly cipher: FieldCipher,
    @Optional() @Inject(EnrollmentService) private readonly enrollment?: Pick<EnrollmentService, 'createInvite'>,
    @Optional() @Inject(GEOCODER) private readonly geocoder?: Geocoder | null,
    @Optional() @Inject(EventService) private readonly events?: Pick<EventService, 'requestTest'>,
    @Optional() @Inject(RULES) rules?: RulesProvider,
  ) {
    this.rules = rules ?? staticRules(loadRulePack());
  }
  private readonly rules: RulesProvider;

  // ---- kişi ----

  /**
   * POST /v1/protected-persons — uygulamadan ekleme. Aile, web kaydındaki gibi güncel KVKK aydınlatma sürümünü ve
   * açık rızayı gönderir (`consents`); yönetici / kurum kişisinde rıza kurumun sürecindedir.
   */
  async add(actor: Actor, body: unknown, now = new Date()): Promise<PersonView> {
    if (actor.kind !== 'FAMILY') return this.create(actor, body, now);
    assertLaunchOpen();
    const kvkkNoticeVersion = this.assertConsents(obj(body).consents);
    return this.create(actor, body, now, { consent: { channel: 'FAMILY_APP', kvkkNoticeVersion } });
  }

  private assertConsents(v: unknown): string {
    const c = v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
    const current = kvkkNoticeVersionOf();
    if (c.kvkkNoticeVersion !== current) throw fail(BadRequestException, 'F-ERR-KVKK-VERSION');
    if (c.explicitConsent !== true) throw fail(BadRequestException, 'F-ERR-EXPLICIT-CONSENT');
    return current;
  }

  async create(actor: Actor, body: unknown, now = new Date(), opts: CreateOptions = {}): Promise<PersonView> {
    if (actor.kind === 'FAMILY') assertLaunchOpen();
    const b = obj(body);
    const displayName = str(b.displayName, 'displayName', 100);
    if (!displayName) throw fail(BadRequestException, 'A-ERR-FIELD-REQUIRED', { field: 'displayName' });
    const patch = await this.patchOf(b, now);
    const id = uuidv7();
    const doorAccessNoteEnc = this.door(id, b.doorAccessNote);
    // D-06 (T-070): yeni kişi öğrenme modunda başlar (kural paketi `learning.days`, varsayılan 30 gün).
    const learningModeUntil = new Date(now.getTime() + learningOf(this.rules.current()).days * 86_400_000);
    await this.db.transaction(async (tx) => {
      // İnceleme bulgusu 4: abonelik yalnız aile (tüketici) kişisine açılır. Yönetici/kurum eklediği kişi abonelik
      // dışıdır (koruma her zaman açık, subscriptionProtection → null); zorla denemeye sokulup askıya düşmez.
      const consumer = actor.kind === 'FAMILY';
      const trial = consumer && (await this.trialAvailable(tx, actor.id!));
      await tx.insert(protectedPerson).values({
        id,
        displayName,
        ...patch,
        doorAccessNoteEnc,
        learningModeUntil,
        status: !consumer ? 'ACTIVE' : trial ? 'TRIAL' : 'PAST_DUE',
        createdAt: now,
        updatedAt: now,
      });
      if (actor.kind === 'FAMILY')
        await tx.insert(familyMember).values({
          id: uuidv7(),
          protectedPersonId: id,
          subject: actor.id!,
          role: 'OWNER',
          relation: optStr(b.relation, 'relation', 50),
          displayName: opts.ownerName ?? (await this.accountName(tx, actor.id!)),
        });
      if (consumer)
        await tx.insert(subscription).values({
          id: uuidv7(),
          protectedPersonId: id,
          plan: 'STANDARD',
          status: trial ? 'TRIAL' : 'PAST_DUE',
          startedAt: now,
          trialUsed: true,
          trialSubject: actor.id!,
          // Denemesiz kişi: ödeme için 7 gün, koruma hemen başlar.
          ...(trial
            ? { trialEndsAt: new Date(now.getTime() + TRIAL_DAYS * 86_400_000) }
            : { pastDueSince: now, graceUntil: new Date(now.getTime() + GRACE_DAYS * 86_400_000) }),
          ...(opts.consent ? { kvkkNoticeVersion: opts.consent.kvkkNoticeVersion, explicitConsentAt: now } : {}),
        });
      if (consumer && opts.consent) await this.recordKvkk(tx, id, actor.id!, opts.consent, now);
      await this.audit(tx, actor, 'profile.person_created', id, {
        fields: Object.keys(patch),
        doorNote: !!doorAccessNoteEnc,
      });
    });
    return this.get(actor, id);
  }

  /**
   * Hesap başına bir deneme (kişiyi devretmiş ya da silinmiş olsa da hak geri gelmez) ve en çok
   * `MAX_PERSONS_PER_OWNER` kişi. Aynı hesabın eşzamanlı eklemeleri sıraya girer (iki deneme açılmasın).
   */
  private async trialAvailable(tx: Tx, subject: string): Promise<boolean> {
    await this.assertPersonLimit(tx, subject);
    const [used] = await tx
      .select({ id: subscription.id })
      .from(subscription)
      .leftJoin(
        familyMember,
        and(eq(familyMember.protectedPersonId, subscription.protectedPersonId), eq(familyMember.role, 'OWNER')),
      )
      .where(
        and(
          eq(subscription.trialUsed, true),
          or(eq(subscription.trialSubject, subject), eq(familyMember.subject, subject)),
        ),
      )
      .limit(1);
    return !used;
  }

  /** Sahibin etkin kişi sayısı sınırda ise 409 (kişi ekleme ve iptal edilmiş kişiyi yeniden başlatma). */
  async assertPersonLimit(tx: Tx, subject: string): Promise<void> {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`owner:${subject}`}))`);
    const [{ n }] = await tx
      .select({ n: count(sql`DISTINCT ${protectedPerson.id}`) })
      .from(familyMember)
      .innerJoin(protectedPerson, eq(protectedPerson.id, familyMember.protectedPersonId))
      .where(
        and(
          eq(familyMember.subject, subject),
          eq(familyMember.role, 'OWNER'),
          sql`${protectedPerson.status} <> 'CANCELED'`,
        ),
      );
    const max = maxPersonsPerOwner();
    if (Number(n) >= max) throw fail(ConflictException, 'F-ERR-PERSON-LIMIT', { max });
  }

  /** Hesabın başka kişide yazdığı ad (uygulamadan ikinci kişi eklerken). */
  private async accountName(tx: Tx, subject: string): Promise<string | null> {
    const [m] = await tx
      .select({ name: familyMember.displayName })
      .from(familyMember)
      .where(and(eq(familyMember.subject, subject), isNotNull(familyMember.displayName)))
      .orderBy(desc(familyMember.createdAt))
      .limit(1);
    return m?.name ?? null;
  }

  private async recordKvkk(
    tx: Tx,
    personId: string,
    subject: string,
    c: NonNullable<CreateOptions['consent']>,
    now: Date,
  ) {
    const texts = legalTexts(process.env, c.kvkkNoticeVersion);
    const e = { personId, subjectKind: 'OWNER', subjectId: subject, channel: c.channel } as const;
    await recordConsents(
      tx,
      [
        { ...e, purpose: 'KVKK_NOTICE', text: texts.kvkkNotice },
        { ...e, purpose: 'EXPLICIT_CONSENT', text: texts.explicitConsent },
      ],
      now,
    );
  }

  async list(actor: Actor, limit = 50, offset = 0): Promise<{ items: PersonView[]; total: number }> {
    const where = actor.kind === 'FAMILY' ? eq(familyMember.subject, actor.id!) : undefined;
    const base = this.db
      .selectDistinct({ id: protectedPerson.id, createdAt: protectedPerson.createdAt })
      .from(protectedPerson)
      .leftJoin(familyMember, eq(familyMember.protectedPersonId, protectedPerson.id));
    const ids = await base.where(where).orderBy(asc(protectedPerson.createdAt)).limit(limit).offset(offset);
    const [{ n }] = await this.db
      .select({ n: count(sql`DISTINCT ${protectedPerson.id}`) })
      .from(protectedPerson)
      .leftJoin(familyMember, eq(familyMember.protectedPersonId, protectedPerson.id))
      .where(where);
    return { items: await Promise.all(ids.map((r) => this.get(actor, r.id))), total: Number(n) };
  }

  async get(actor: Actor, id: string): Promise<PersonView> {
    const { row, role } = await this.access(actor, id);
    const [med] = await this.db
      .select({ consentAt: medicalSummary.consentAt, updatedAt: medicalSummary.updatedAt })
      .from(medicalSummary)
      .where(eq(medicalSummary.protectedPersonId, id));
    const f = await this.facts(id);
    const setup = {
      address: !!row.addressLine && !!row.city,
      contacts: f.contacts,
      device: f.device,
      test: f.test,
    };
    return {
      id: row.id,
      displayName: row.displayName,
      birthYear: row.birthYear,
      language: row.language,
      timezone: row.timezone,
      status: row.status,
      learningModeUntil: row.learningModeUntil?.toISOString() ?? null,
      address: row.addressLine
        ? {
            line: row.addressLine,
            district: row.district,
            city: row.city ?? '',
            postalCode: row.postalCode,
            lat: row.lat,
            lng: row.lng,
          }
        : null,
      // Kapı kodu evin anahtarıdır: aile üyesi yalnız acil olay (P1–P2) sürerken görür, sahip her zaman.
      doorAccessNote:
        row.doorAccessNoteEnc && (role !== 'MEMBER' || f.urgent)
          ? this.cipher.decrypt(row.doorAccessNoteEnc, ctxDoor(id))
          : null,
      myRole: role,
      dailySummary: row.dailySummaryEnabled,
      locationSharing: row.locationSharing,
      hearingSpeechImpaired: row.hearingSpeechImpaired,
      holdMode:
        // Kapatılmış hesaptaki süresiz susturma iç işarettir; "hastanede / seyahatte" diye gösterilmez.
        row.holdMode &&
        row.holdUntil &&
        row.holdUntil > new Date() &&
        row.holdUntil.getTime() <= Date.now() + HOLD_MAX_DAYS * 86_400_000
          ? { kind: row.holdMode as HoldKind, until: row.holdUntil.toISOString() }
          : null,
      coverageToleranceMin: row.coverageToleranceMin,
      medical: {
        present: !!med,
        consentAt: med?.consentAt.toISOString() ?? null,
        updatedAt: med?.updatedAt.toISOString() ?? null,
      },
      createdAt: row.createdAt.toISOString(),
      setup: {
        ...setup,
        complete: setup.address && setup.contacts && setup.device,
        consentRenewal: await this.consentRenewal(id),
      },
      subscription: await this.subscriptionOf(id, role),
      role: role ?? 'OWNER',
      fullName: row.fullName,
      medicalUpdatedAt: med?.updatedAt.toISOString() ?? null,
    };
  }

  /** Kurulumun tamamlanma durumu. Cihaz: takılan / taşınan cihaz (yalnız telefon düşmeyi algılamaz). */
  private async facts(id: string) {
    const r = (await this.db.execute(sql`
      SELECT
        EXISTS (SELECT 1 FROM profile.contact WHERE protected_person_id = ${id} AND role = 'CONTACT' AND active) AS contacts,
        EXISTS (SELECT 1 FROM device.device WHERE protected_person_id = ${id}::uuid AND revoked_at IS NULL
                AND retired_at IS NULL AND kind NOT IN (${sql.join(
                  PHONE_KINDS.map((k) => sql`${k}`),
                  sql`, `,
                )})) AS device,
        EXISTS (SELECT 1 FROM event.event WHERE protected_person_id = ${id} AND is_test AND state = 'CLOSED') AS test,
        EXISTS (SELECT 1 FROM event.event WHERE protected_person_id = ${id} AND NOT is_test AND state <> 'CLOSED'
                AND priority <= 2) AS urgent`)) as unknown as {
      rows: { contacts: boolean; device: boolean; test: boolean; urgent: boolean }[];
    };
    return r.rows[0]!;
  }

  /**
   * Hesap sahibinin güncel aydınlatma metnini onaylaması gerekiyor mu. Yalnız şimdiki sahibin kendi kaydı sayılır:
   * davetle gelen üyenin onayı ya da eski sahibinki yerine geçmez.
   */
  private async consentRenewal(id: string): Promise<boolean> {
    const sub = await currentSubscription(this.db, id);
    if (!sub) return false; // kurum kişisi: rıza kurumun sürecinde
    const current = kvkkNoticeVersionOf();
    // 0044 öncesi kayıtlarda sürüm yalnız abonelikte durur.
    if (!(await latestConsent(this.db, id, 'KVKK_NOTICE', { kind: 'OWNER' }))) return sub.kvkkNoticeVersion !== current;
    const owners = await this.db
      .select({ subject: familyMember.subject })
      .from(familyMember)
      .where(and(eq(familyMember.protectedPersonId, id), eq(familyMember.role, 'OWNER')));
    for (const { subject } of owners) {
      const own = await latestConsent(this.db, id, 'KVKK_NOTICE', { kind: 'OWNER', id: subject });
      if (own?.textVersion === current) return false;
    }
    return true;
  }

  private async subscriptionOf(id: string, role: 'OWNER' | 'MEMBER' | null): Promise<PersonView['subscription']> {
    const sub = await currentSubscription(this.db, id);
    const e = await effectiveNow(this.db, sub, new Date());
    const status = e.status ?? 'NONE';
    // Kapı kapalıyken ödeme 503 döner: çalışmayan ödeme adımı gösterilmez.
    const payable =
      role === 'OWNER' &&
      !launchBlockers().length &&
      ['TRIAL', 'PAYMENT_PENDING', 'SUSPENDED', 'CANCELED'].includes(status) &&
      !(await this.termination(id));
    const web = (process.env.FAMILY_WEB_URL || 'http://localhost:5175').replace(/\/+$/, '');
    return {
      effectiveStatus: status,
      protectionActive: e.protectionActive,
      until: iso(e.until),
      payUrl: payable ? `${web}/hesap?kisi=${id}` : null,
    };
  }

  /** Hesap kapatıldı. Süren acil olayı bekleyen istek sayılmaz: olay sürerken adres ve kapı notu düzeltilebilir. */
  private async closed(id: string): Promise<boolean> {
    return !!(await this.termination(id))?.completedAt;
  }
  private async termination(id: string) {
    const [r] = await this.db
      .select({ completedAt: accountTermination.completedAt })
      .from(accountTermination)
      .where(eq(accountTermination.protectedPersonId, id));
    return r;
  }

  /** Kişi bilgisi (ad, adres, kapı notu, konum paylaşımı …) 112'ye okunur: yalnız OWNER (veya yönetici); MEMBER 403. */
  async update(actor: Actor, id: string, body: unknown, now = new Date()): Promise<PersonView> {
    await this.authorizeOwner(actor, id);
    const b = obj(body);
    if (await this.closed(id)) throw fail(ConflictException, 'F-ERR-ACCOUNT-CLOSED');
    const patch = await this.patchOf(b, now, id);
    if (b.displayName !== undefined) {
      const n = str(b.displayName, 'displayName', 100);
      if (!n) throw fail(BadRequestException, 'A-ERR-FIELD-REQUIRED', { field: 'displayName' });
      patch.displayName = n;
    }
    if ('doorAccessNote' in b) patch.doorAccessNoteEnc = this.door(id, b.doorAccessNote);
    // Aydınlatma metni yenilendiğinde (`setup.consentRenewal`) sahip yeni sürümü buradan onaylar.
    const renewed = b.consents !== undefined && actor.kind === 'FAMILY' ? this.assertConsents(b.consents) : null;
    await this.db.transaction(async (tx) => {
      if (renewed) await this.recordKvkk(tx, id, actor.id!, { channel: 'FAMILY_APP', kvkkNoticeVersion: renewed }, now);
      await tx
        .update(protectedPerson)
        .set({ ...patch, updatedAt: now })
        .where(eq(protectedPerson.id, id));
      // S4.10: plan yapıldı (tolerans değişti) → kronik boşluk dönemi biter, sayım bu andan başlar.
      if (patch.coverageToleranceMin !== undefined)
        await tx.execute(sql`
          UPDATE event.coverage_state SET chronic_gap_since = NULL, chronic_cleared_at = ${now.toISOString()}::timestamptz
          WHERE protected_person_id = ${id}`);
      await this.audit(tx, actor, 'profile.person_updated', id, { fields: Object.keys(patch) });
    });
    return this.get(actor, id);
  }

  // ---- tıbbi özet (C-03) ----

  /** Tıbbi özet 112'ye okunur: yalnız OWNER (veya yönetici); MEMBER 403 F-MEMBER-OWNER-ONLY. */
  async setMedical(actor: Actor, id: string, body: unknown, now = new Date()) {
    await this.authorizeOwner(actor, id);
    const b = obj(body);
    // Rıza kaydı yalnız istemci gösterdiği metnin sürümünü bildirirse yazılır: gösterilmeyen metin onaylanmış sayılmaz.
    // Yönetici düzeltmesi rıza değildir (denetim kaydı kalır).
    const shown = actor.kind === 'FAMILY' && b.consents != null ? obj(b.consents).kvkkNoticeVersion : undefined;
    if (shown !== undefined && shown !== kvkkNoticeVersionOf()) throw fail(BadRequestException, 'F-ERR-KVKK-VERSION');
    // Rıza anı sunucunun saatidir; eski uygulamanın gönderdiği `consentAt` okunmaz (telefon saati kanıt sayılmaz).
    const medical: Medical = {
      conditions: list(b.conditions, 'conditions'),
      medications: list(b.medications, 'medications'),
      allergies: list(b.allergies, 'allergies'),
      bloodType: b.bloodType == null ? null : oneOf(b.bloodType, BLOOD_TYPES, 'bloodType'),
      notes: optStr(b.notes, 'notes', 1000),
    };
    const ciphertext = this.cipher.encrypt(JSON.stringify(medical), ctxMedical(id));
    const values = { ciphertext, consentAt: now, consentBy: actor.id ?? actor.kind, updatedAt: now };
    // Yönetici düzeltmesi ailenin rıza anını değiştirmez.
    const set = actor.kind === 'ADMIN' ? { ciphertext, updatedAt: now } : values;
    const consentAt = await this.db.transaction(async (tx) => {
      const [saved] = await tx
        .insert(medicalSummary)
        .values({ protectedPersonId: id, ...values })
        .onConflictDoUpdate({ target: medicalSummary.protectedPersonId, set })
        .returning({ consentAt: medicalSummary.consentAt });
      if (shown !== undefined)
        await recordConsents(
          tx,
          [
            {
              personId: id,
              subjectKind: 'OWNER',
              subjectId: actor.id!,
              purpose: 'MEDICAL',
              text: legalTexts().medical,
              channel: 'FAMILY_APP',
            },
          ],
          now,
        );
      // İçerik yazılmaz; yalnız hangi alanların dolu olduğu.
      await this.audit(tx, actor, 'health.medical_set', id, {
        consentAt: saved!.consentAt.toISOString(),
        filled: Object.entries(medical)
          .filter(([, v]) => (Array.isArray(v) ? v.length : v))
          .map(([k]) => k),
      });
      return saved!.consentAt;
    });
    return { present: true, consentAt: consentAt.toISOString(), updatedAt: now.toISOString() };
  }

  /** Rızanın geri alınması: tıbbi özet silinir (KVKK). Yalnız OWNER (veya yönetici). */
  async deleteMedical(actor: Actor, id: string) {
    await this.authorizeOwner(actor, id);
    await this.db.transaction(async (tx) => {
      await tx.delete(medicalSummary).where(eq(medicalSummary.protectedPersonId, id));
      await this.audit(tx, actor, 'health.medical_deleted', id, {});
    });
  }

  // ---- rehber ve davet ----

  async setContacts(actor: Actor, id: string, body: unknown) {
    // Yönetici: simülatör kişileri (uuid olmayan kimlik) için de yazabilir; aile yalnız kendi kişisine.
    // Aranacak kişiler acil zincirini belirler: yalnız sahip değiştirir (bulgu 10).
    if (actor.kind !== 'ADMIN') await this.authorizeOwner(actor, id);
    return replaceAll(this.db, id, body, actor);
  }

  async contacts(actor: Actor, id: string) {
    if (actor.kind !== 'ADMIN') await this.access(actor, id);
    return items(this.db, id);
  }

  async addContact(actor: Actor, id: string, body: unknown) {
    await this.authorizeOwner(actor, id);
    return addContact(this.db, id, body, actor);
  }
  async patchContact(actor: Actor, id: string, contactId: string, body: unknown) {
    await this.authorizeOwner(actor, id);
    return patchContact(this.db, id, contactId, body, actor);
  }
  async deleteContact(actor: Actor, id: string, contactId: string) {
    await this.authorizeOwner(actor, id);
    await deleteContact(this.db, id, contactId, actor);
  }
  async orderContacts(actor: Actor, id: string, body: unknown) {
    await this.authorizeOwner(actor, id);
    return orderContacts(this.db, id, body, actor);
  }

  /** C-02 davet: 6 haneli kod, 15 dk; SMS metni katalogdan (gönderim T-053). */
  async invite(actor: Actor, id: string, now = new Date()) {
    // Eşleştirme kodu korumayı taşıyan cihazı bağlar: yalnız hesap sahibi (veya yönetici).
    await this.authorizeOwner(actor, id);
    if (!this.enrollment) throw new Error('EnrollmentService yok');
    const r = await this.enrollment.createInvite(id, now);
    await this.db.insert(auditLog).values({
      actorKind: actor.kind,
      actorId: actor.id ?? null,
      action: 'profile.invite_created',
      entityType: 'protected_person',
      entityId: id,
      data: { expiresAt: r.expiresAt },
    });
    return { ...r, smsText: t('S-INVITE', 'tr', { code: r.code }) };
  }

  // ---- aile üyeleri (C-02, C-04) ----

  /** POST /v1/protected-persons/{id}/members/invite — yalnız OWNER (veya yönetici); MEMBER 403, erişimsiz 404. */
  async createMemberInvite(actor: Actor, id: string, body: unknown, now = new Date()) {
    const { role } = await this.access(actor, id);
    if (actor.kind === 'FAMILY' && role !== 'OWNER') throw fail(ForbiddenException, 'F-MEMBER-OWNER-ONLY');
    return createMemberInvite(this.db, actor, id, body, now);
  }

  /** POST /v1/family/members/accept — davet kodunu giren aile hesabı MEMBER olur. */
  acceptMemberInvite(actor: Actor, body: unknown, now = new Date()) {
    // Metin sürümünü göndermeyen eski uygulamada rıza kaydı yazılmaz: gösterilmeyen metin onaylanmış sayılmaz. Yanıttaki
    // `consentPending` ile uygulama aydınlatma metnini göstermesi gerektiğini öğrenir.
    const version = (body as Record<string, unknown> | null)?.kvkkVersion;
    if (version === undefined || version === null) return acceptMemberInvite(this.db, actor, body, now);
    if (version !== kvkkNoticeVersionOf()) throw fail(BadRequestException, 'F-ERR-KVKK-VERSION');
    const channel = actor.client === 'family-app' ? 'FAMILY_APP' : 'WEB';
    return acceptMemberInvite(this.db, actor, body, now, { text: legalTexts().kvkkNotice, channel });
  }

  /** POST …/owner/transfer — sahip (yeniden giriş yapmış) hesabı bir üyeye devreder. */
  async transferOwner(actor: Actor, id: string, body: unknown) {
    await this.authorizeOwner(actor, id);
    await transferOwner(this.db, actor, id, obj(body).memberId);
  }

  /** GET /v1/protected-persons/{id}/members — OWNER ve MEMBER görür. */
  async members(actor: Actor, id: string) {
    await this.access(actor, id);
    return listMembers(this.db, actor, id);
  }

  /** DELETE /v1/protected-persons/{id}/members/{memberId} — OWNER herkesi, MEMBER yalnız kendini; son sahip kalır. */
  async removeMember(actor: Actor, id: string, memberId: string) {
    const { role } = await this.access(actor, id);
    await removeMember(this.db, actor, role, id, memberId);
  }

  // ---- test çağrısı (C-05, T-063) ----

  /** Aile "Test et": TEST olayı açılır, operatör kurulum metniyle arar. Aynı anahtar aynı olayı döner. */
  async testSos(actor: Actor, id: string, key: string | undefined, now = new Date()) {
    await this.access(actor, id);
    if (!this.events) throw new Error('EventService yok');
    const requestKey = key && /^[A-Za-z0-9_.:-]{8,100}$/.test(key) ? `${actor.id ?? actor.kind}:${key}` : uuidv7();
    const r = await this.events.requestTest(id, requestKey, now);
    await this.db.insert(auditLog).values({
      actorKind: actor.kind,
      actorId: actor.id ?? null,
      action: 'profile.test_requested',
      entityType: 'event',
      entityId: r.eventId,
      data: {},
    });
    return this.testStatus(actor, id, r.eventId);
  }

  /** Aile uygulamasında ilerleme: durum, sonuç ve operatör notu (yalnız bu kişinin TEST olayları). */
  async testStatus(actor: Actor, id: string, eventId: string) {
    await this.access(actor, id);
    if (!UUID.test(eventId)) throw fail(NotFoundException, 'F-ERR-TEST-NOT-FOUND');
    const [e] = await this.db
      .select({
        id: event.id,
        state: event.state,
        createdAt: event.createdAt,
        closedAt: event.closedAt,
        outcome: event.confirmedOutcome,
        note: event.closeReason,
      })
      .from(event)
      .where(and(eq(event.id, eventId), eq(event.protectedPersonId, id), eq(event.isTest, true)));
    if (!e) throw fail(NotFoundException, 'F-ERR-TEST-NOT-FOUND');
    return {
      eventId: e.id,
      state: e.state,
      completed: e.state === 'CLOSED',
      outcome: e.outcome,
      operatorNote: e.state === 'CLOSED' && e.note ? e.note : null,
      createdAt: e.createdAt.toISOString(),
      closedAt: e.closedAt?.toISOString() ?? null,
    };
  }

  // ---- olay anı (operatör) ----

  /**
   * Olayı yürüten operatöre kişi kartı: tıbbi özet ve kapı notu yalnız burada çözülür; her çözüm denetim kaydına
   * (operatör, olay) yazılır. Kişi profili yoksa (simülatör kimliği) null.
   */
  async eventCard(
    tx: Tx,
    personId: string,
    audit: { eventId: string; operatorId: string; purpose: string },
    now: Date,
  ) {
    if (!UUID.test(personId)) return null;
    const [row] = await tx.select().from(protectedPerson).where(eq(protectedPerson.id, personId));
    if (!row) return null;
    const [med] = await tx.select().from(medicalSummary).where(eq(medicalSummary.protectedPersonId, personId));
    let medical: Medical | null = null;
    try {
      medical = med ? (JSON.parse(this.cipher.decrypt(med.ciphertext, ctxMedical(personId))) as Medical) : null;
    } catch (e) {
      this.log.error(`Tıbbi özet çözülemedi: ${safeError(e)}`); // anahtar eksik/döndürülmüş: operatör "kayıtlı değil" görür
    }
    let doorAccessNote: string | null = null;
    try {
      doorAccessNote = row.doorAccessNoteEnc ? this.cipher.decrypt(row.doorAccessNoteEnc, ctxDoor(personId)) : null;
    } catch (e) {
      this.log.error(`Kapı notu çözülemedi: ${safeError(e)}`);
    }
    await tx.insert(auditLog).values({
      actorKind: 'OPERATOR',
      actorId: audit.operatorId,
      action: 'health.medical_viewed',
      entityType: 'event',
      entityId: audit.eventId,
      data: { purpose: audit.purpose, medical: !!medical, doorNote: !!doorAccessNote },
    });
    const card: EventPersonCard = {
      displayName: row.displayName,
      age: row.birthYear ? now.getUTCFullYear() - row.birthYear : null,
      address: row.addressLine ? [row.addressLine, row.district, row.city].filter(Boolean).join(', ') : null,
      location: row.lat != null && row.lng != null ? { lat: row.lat, lng: row.lng } : null,
      doorAccessNote,
      medical,
      sameAddress: await this.sameAddress(tx, row),
    };
    return card;
  }

  /** S7.7: aynı şehirde, normalleştirilmiş adresi aynı olan etkin (iptal / askıda olmayan) diğer kişiler. */
  private async sameAddress(tx: Tx, row: Row): Promise<SameAddressPerson[]> {
    if (!row.addressLine || !row.city) return [];
    const key = normalizeAddress([row.addressLine, row.district, row.city]);
    const r = (await tx.execute(sql`
      SELECT p.id::text AS id, p.display_name, p.address_line, p.district, p.city,
             (SELECT e.id::text FROM event.event e
              WHERE e.protected_person_id = p.id::text AND e.state <> 'CLOSED' AND NOT e.is_test
              ORDER BY e.created_at DESC LIMIT 1) AS open_event_id
      FROM profile.protected_person p
      WHERE p.id <> ${row.id}::uuid AND p.address_line IS NOT NULL
        AND translate(lower(p.city), 'İIıŞşĞğÜüÖöÇç', 'iiissgguuoocc')
          = translate(lower(${row.city}), 'İIıŞşĞğÜüÖöÇç', 'iiissgguuoocc') AND p.status NOT IN ('CANCELED', 'SUSPENDED')
      ORDER BY p.created_at, p.id`)) as unknown as {
      rows: {
        id: string;
        display_name: string;
        address_line: string;
        district: string | null;
        city: string;
        open_event_id: string | null;
      }[];
    };
    return r.rows
      .filter((x) => normalizeAddress([x.address_line, x.district, x.city]) === key)
      .map((x) => ({ protectedPersonId: x.id, displayName: x.display_name, openEventId: x.open_event_id }));
  }

  // ---- iç ----

  /** Diğer modüller (T-070/T-071 aile uçları) için erişim denetimi: yoksa veya yetki yoksa 404. */
  async authorize(actor: Actor, id: string): Promise<void> {
    await this.access(actor, id);
  }

  /**
   * İnceleme bulgusu 10: güvenlik ayarları (eşikler, uyku penceresi, aranacak kişiler) yalnız hesap sahibi (OWNER)
   * veya yönetici tarafından değiştirilir. MEMBER 403, erişimi olmayan 404.
   */
  async authorizeOwner(actor: Actor, id: string): Promise<void> {
    const { role } = await this.access(actor, id);
    if (actor.kind === 'FAMILY' && role !== 'OWNER') throw fail(ForbiddenException, 'F-MEMBER-OWNER-ONLY');
  }

  /** Erişim: ADMIN her kişiyi; FAMILY yalnız üyesi olduğu kişiyi. Diğer her durum 404. */
  private async access(actor: Actor, id: string): Promise<{ row: Row; role: 'OWNER' | 'MEMBER' | null }> {
    if (!UUID.test(id)) throw fail(NotFoundException, 'F-ERR-PERSON-NOT-FOUND');
    const [r] = await this.db
      .select({ row: protectedPerson, role: familyMember.role })
      .from(protectedPerson)
      .leftJoin(
        familyMember,
        and(eq(familyMember.protectedPersonId, protectedPerson.id), eq(familyMember.subject, actor.id ?? '')),
      )
      .where(eq(protectedPerson.id, id));
    if (!r || (actor.kind === 'FAMILY' && !r.role)) throw fail(NotFoundException, 'F-ERR-PERSON-NOT-FOUND');
    return { row: r.row, role: (r.role as 'OWNER' | 'MEMBER' | null) ?? null };
  }

  private door(id: string, v: unknown): string | null {
    const note = optStr(v, 'doorAccessNote', 500);
    return note ? this.cipher.encrypt(note, ctxDoor(id)) : null;
  }

  /** Ortak alanlar (oluşturma ve güncelleme). Adres değişirse yeniden konumlanır. */
  private async patchOf(b: Record<string, unknown>, now: Date, id?: string): Promise<Patch> {
    const p: Patch = {};
    if (b.fullName !== undefined) p.fullName = optStr(b.fullName, 'fullName', 100);
    if (b.birthYear !== undefined) {
      const y = b.birthYear;
      if (y !== null && (!Number.isInteger(y) || (y as number) < 1900 || (y as number) > now.getUTCFullYear()))
        throw fail(BadRequestException, 'A-ERR-FIELD-INVALID', { field: 'birthYear' });
      p.birthYear = y as number | null;
    }
    if (b.dailySummary !== undefined) {
      if (typeof b.dailySummary !== 'boolean')
        throw fail(BadRequestException, 'A-ERR-FIELD-BOOLEAN', { field: 'dailySummary' });
      p.dailySummaryEnabled = b.dailySummary;
    }
    if (b.locationSharing !== undefined) {
      if (typeof b.locationSharing !== 'boolean')
        throw fail(BadRequestException, 'A-ERR-FIELD-BOOLEAN', { field: 'locationSharing' });
      p.locationSharing = b.locationSharing;
    }
    if (b.hearingSpeechImpaired !== undefined) {
      if (typeof b.hearingSpeechImpaired !== 'boolean')
        throw fail(BadRequestException, 'A-ERR-FIELD-BOOLEAN', { field: 'hearingSpeechImpaired' });
      p.hearingSpeechImpaired = b.hearingSpeechImpaired;
    }
    if (b.holdMode !== undefined) {
      if (b.holdMode === null) Object.assign(p, { holdMode: null, holdUntil: null });
      else {
        const h = obj(b.holdMode);
        const until = typeof h.until === 'string' ? new Date(h.until) : null;
        if (
          !until ||
          Number.isNaN(until.getTime()) ||
          until <= now ||
          until.getTime() - now.getTime() > HOLD_MAX_DAYS * 86_400_000
        )
          throw fail(BadRequestException, 'F-ERR-HOLD-UNTIL', { days: HOLD_MAX_DAYS });
        Object.assign(p, { holdMode: oneOf(h.kind, HOLD_KINDS, 'holdMode.kind'), holdUntil: until });
      }
    }
    if (b.coverageToleranceMin !== undefined) {
      const v = b.coverageToleranceMin;
      if (!Number.isInteger(v) || (v as number) < 0 || (v as number) > TOLERANCE_MAX_MIN)
        throw fail(BadRequestException, 'A-ERR-FIELD-RANGE', {
          field: 'coverageToleranceMin',
          min: 0,
          max: TOLERANCE_MAX_MIN,
        });
      p.coverageToleranceMin = v as number;
    }
    if (b.language !== undefined) p.language = oneOf(b.language, ['tr'] as const, 'language');
    if (b.timezone !== undefined) {
      const tz = str(b.timezone, 'timezone', 64);
      try {
        new Intl.DateTimeFormat('tr', { timeZone: tz });
      } catch {
        throw fail(BadRequestException, 'A-ERR-FIELD-INVALID', { field: 'timezone' });
      }
      p.timezone = tz;
    }
    if (b.address !== undefined) {
      if (b.address === null) {
        Object.assign(p, {
          addressLine: null,
          district: null,
          city: null,
          postalCode: null,
          lat: null,
          lng: null,
          geocodedAt: null,
        });
      } else {
        const a = obj(b.address);
        const line = str(a.line, 'address.line', 200);
        const city = str(a.city, 'address.city', 60);
        if (!line || !city) throw fail(BadRequestException, 'F-ERR-ADDRESS-REQUIRED');
        const district = optStr(a.district, 'address.district', 60);
        await this.assertProvince(city, id);
        Object.assign(p, {
          addressLine: line,
          district,
          city,
          postalCode: optStr(a.postalCode, 'address.postalCode', 10),
        });
        const pin = coord(a.lat, a.lng);
        const geo = pin ?? (await this.geocode([line, district, city].filter(Boolean).join(', ')));
        Object.assign(p, { lat: geo?.lat ?? null, lng: geo?.lng ?? null, geocodedAt: geo && !pin ? now : null });
      }
    }
    return p;
  }

  /** Hizmet verilmeyen il 409. Kayıtlı kişinin aynı ildeki adres düzeltmesi engellenmez (112'ye doğru adres gitsin). */
  private async assertProvince(city: string, id?: string) {
    if (provinceServed(this.rules.current(), city)) return;
    if (id) {
      const [p] = await this.db
        .select({ city: protectedPerson.city })
        .from(protectedPerson)
        .where(eq(protectedPerson.id, id));
      if (p?.city && normalizeAddress([p.city]) === normalizeAddress([city])) return;
    }
    throw fail(ConflictException, 'F-ERR-PROVINCE-OFF');
  }

  private async geocode(address: string) {
    if (!this.geocoder) return null;
    try {
      return await this.geocoder.geocode(address, 'TR');
    } catch (e) {
      this.log.warn(`Adres konumlanamadı: ${safeError(e)}`);
      return null;
    }
  }

  private audit(tx: Tx, actor: Actor, action: string, id: string, data: Record<string, unknown>) {
    return tx.insert(auditLog).values({
      actorKind: actor.kind,
      actorId: actor.id ?? null,
      action,
      entityType: 'protected_person',
      entityId: id,
      data,
    });
  }
}

// ---- doğrulama yardımcıları ----

function obj(v: unknown): Record<string, unknown> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw fail(BadRequestException, 'A-ERR-OBJECT-EXPECTED');
  return v as Record<string, unknown>;
}
function str(v: unknown, name: string, max: number): string {
  if (typeof v !== 'string') throw fail(BadRequestException, 'A-ERR-FIELD-TEXT', { field: name });
  const s = v.trim();
  if (s.length > max) throw fail(BadRequestException, 'A-ERR-FIELD-MAX', { field: name, max });
  return s;
}
function optStr(v: unknown, name: string, max: number): string | null {
  if (v === undefined || v === null) return null;
  return str(v, name, max) || null;
}
function oneOf<T extends string>(v: unknown, values: readonly T[], name: string): T {
  if (!values.includes(v as T)) throw fail(BadRequestException, 'A-ERR-FIELD-INVALID', { field: name });
  return v as T;
}
function list(v: unknown, name: string): string[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.length > 20)
    throw fail(BadRequestException, 'A-ERR-FIELD-MAX-ITEMS', { field: name, max: 20 });
  return v.map((x) => str(x, name, 200)).filter(Boolean);
}
function coord(lat: unknown, lng: unknown) {
  if (lat === undefined && lng === undefined) return null;
  if (typeof lat !== 'number' || typeof lng !== 'number' || Math.abs(lat) > 90 || Math.abs(lng) > 180)
    throw fail(BadRequestException, 'F-ERR-ADDRESS-LATLNG');
  return { lat, lng };
}
