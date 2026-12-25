import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  type OnModuleDestroy,
  type OnModuleInit,
  Optional,
} from '@nestjs/common';
import { type EventState, type EventType, type KafkaEnvelope, type NotifyRequest, TOPICS } from '@yanimda/contracts';
import { catalogs, t } from '@yanimda/messages';
import { and, asc, eq, gt, inArray, isNotNull, isNull, lte, ne, notInArray, or, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';

import { bus as globalBus, type LocalBus } from '../../common/bus';
import { fail } from '../../common/catalog-error';
import { OutboxBus } from '../../common/outbox';
import { safeError } from '../../common/safe-error';
import { DB, type Db, type Tx } from '../../db/client';
import {
  auditLog,
  contact,
  device,
  deviceModel,
  event,
  familyMember,
  notification,
  protectedPerson,
  pushTarget,
  voiceScreening,
} from '../../db/schema';
import { DevicePush } from '../device/device-push';
import { PUSH, type PushPort } from '../device/push.port';
import { type CpaasProvider, EMPTY_TWIML, sayAndHangupTwiml, type TtsAsk, ttsTwiml } from '../telephony/cpaas';
import { CPAAS } from '../telephony/telephony.service';
import { FCM, type FcmClient } from './fcm-client';
import { OWNER_CONTACTS, type OwnerContacts } from './owner-contacts';
import { deliveryFor, familyNoticeFor, notifyCode, queueNotice } from './policy';

export const NOTIFY_ENV = Symbol('NOTIFY_ENV');

type Row = typeof notification.$inferSelect;
type Channel = 'PUSH' | 'SMS' | 'VOICE' | 'DEVICE';
type Outcome =
  | { kind: 'sent'; providerId?: string }
  /** Bu bildirim aynı numaraya zaten gidiyor. */
  | { kind: 'skipped'; error: string }
  | { kind: 'retry'; error: string }
  | { kind: 'failed'; error: string; invalidTarget?: boolean };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_ATTEMPTS = 5;
const LEASE_MS = 30_000;
/** Önceki sürümün düşürdüğü sahip satırı bu süre içinde yeniden denenir; daha eskisi artık yanıltır. */
const OWNER_RESCUE_MS = 15 * 60_000;
const BATCH = 20;
const PUSH_TTL_SEC = 3600;
/** Acil bildirim bu sürede (sn) aileden kimseye ulaşmadıysa olay işaretlenir. */
const UNREACHED_SEC = 60;
/** Aileye giden acil bildirim satırları. */
const urgentFamily = and(eq(notification.audience, 'FAMILY'), eq(notification.urgency, 'URGENT'));
/** Ailenin haberi olmayan ya da bitmiş olay durumları. */
const UNTOLD: EventState[] = ['CREATED', 'DEVICE_PROMPT', 'CANCELLED_BY_USER', 'CLOSED'];
/** Mesaj telefonda tuşla en çok bu kadar kez yeniden okutulur. */
const MAX_VOICE_REPEATS = 2;

/**
 * T-053 (D-08) bildirim modülü. İki aşama:
 *  1. Planlama (outbox teslimi içinde, hızlı): `notify.requested` ve `event.transitioned` → alıcı × kanal başına
 *     `notify.notification` satırı (tekrar teslimde aynı satır: dedupe). Ağ çağrısı yok; olay akışı beklemez.
 *  2. Dağıtım (arka plan): kira ile satır alınır, kanaldan gönderilir; geçici hata üstel geri çekilmeyle 5 deneme.
 *     INFO push teslim edilmezse (uygulama onayı yok / push başarısız / hedef yok) ilk yakına SMS (yedek);
 *     üstlenilmeyen acil durumda sesli aramayı bir insan dinlediğini tuşla onaylamazsa sıradaki yakın aranır.
 *  3. Aileden kimseye ulaşılamadıysa (T-106; 60 sn'de teslim onayı yok) olay işaretlenir ve denetime yazılır: operatör aileye haber
 *     gittiğini sanmasın.
 * Hesap sahibinin doğrulanmış telefonu (OWNER satırı) rehberde olmasa da acil SMS alır; numara gönderimde okunur.
 * Metin gönderim anında katalogdan (`t()`); satırda metin ve numara yok. Log'da kişi adı, numara, token yok.
 */
@Injectable()
export class NotifyService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('Notify');
  private readonly outbox: OutboxBus;
  private unsub: (() => void)[] = [];
  private timer?: NodeJS.Timeout;
  private readonly lanes: Record<LaneName, { running?: Promise<void>; again: boolean }> = {
    main: { again: false },
    owner: { again: false },
  };

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(PUSH) private readonly devicePush: PushPort,
    @Optional() @Inject(FCM) private readonly fcm: Pick<FcmClient, 'send'> | null = null,
    @Optional()
    @Inject(CPAAS)
    private readonly cpaas: Pick<CpaasProvider, 'sendSms' | 'ttsCall' | 'verify'> | null = null,
    @Optional() @Inject(NOTIFY_ENV) private readonly env: NodeJS.ProcessEnv = process.env,
    @Optional() @Inject(OWNER_CONTACTS) private readonly owners: OwnerContacts | null = null,
    @Optional() @Inject(OutboxBus) outbox?: OutboxBus,
  ) {
    this.outbox = outbox ?? new OutboxBus(db);
  }

  onModuleInit() {
    if (this.cpaas && !this.webhookBase) {
      // Arama açıldı mı, SMS ulaştı mı, kimse bilemez: üretimde bu ayarla açılmaz.
      if (this.env.NODE_ENV === 'production') throw new Error('Üretimde CPAAS_WEBHOOK_BASE gerekli');
      this.log.warn('CPAAS_WEBHOOK_BASE yok: SMS ve arama sonucu alınamaz, sesli zincirde yalnız 1. yakın aranır');
    }
    this.subscribe();
    const every = Number(this.env.NOTIFY_SWEEP_MS ?? 2000);
    if (every > 0) {
      this.timer = setInterval(() => this.kick(), every);
      this.timer.unref();
    }
  }

  onModuleDestroy() {
    this.unsub.forEach((u) => u());
    if (this.timer) clearInterval(this.timer);
  }

  /** Testler için ayrı bus. */
  subscribe(bus: LocalBus = globalBus) {
    this.unsub.forEach((u) => u());
    this.unsub = [
      bus.subscribe<NotifyRequest>(TOPICS.notifyRequested, (e) => this.onRequest(e)),
      bus.subscribe<Transitioned>(TOPICS.eventTransitioned, (e) => this.onTransition(e)),
    ];
  }

  // ---- 1. planlama ----

  async onRequest(e: KafkaEnvelope<NotifyRequest>) {
    await this.plan(e.payload);
  }

  async onTransition(e: KafkaEnvelope<Transitioned>) {
    const { eventId, from, to, actorKind } = e.payload;
    if (!['OPERATOR_QUEUE', 'DISPATCH', 'CLOSED'].includes(to)) return;
    const [ev] = await this.db
      .select({
        id: event.id,
        type: event.type,
        isTest: event.isTest,
        confirmedOutcome: event.confirmedOutcome,
        protectedPersonId: event.protectedPersonId,
        createdAt: event.createdAt,
        screening: voiceScreening.status, // olay başına en çok bir ön eleme
      })
      .from(event)
      .leftJoin(voiceScreening, eq(voiceScreening.eventId, event.id))
      .where(eq(event.id, eventId));
    if (!ev) return;
    const notice = queueNotice(ev.type as EventType);
    const facts = {
      ...ev,
      helpAsked: ev.screening === 'HELP',
      told: to === 'CLOSED' && !!notice && (await this.told(ev.id, notice)),
    } as Parameters<typeof familyNoticeFor>[0];
    const code = familyNoticeFor(facts, { from, to, actorKind });
    if (!code) return;
    await this.plan({
      code,
      audience: 'FAMILY',
      protectedPersonId: ev.protectedPersonId,
      eventId: ev.id,
      dedupeKey: `event:${ev.id}:${code}`,
      ...(code === 'F-WATCH-OFF-4H' ? { vars: { hours: hoursSince(ev.createdAt) } } : {}),
    });
  }

  /** Bu olayın `code` bildirimi aileden birine gitti ya da gidiyor (gönderilemeyen ve atlanan sayılmaz). */
  private async told(eventId: string, code: string): Promise<boolean> {
    const [r] = await this.db
      .select({ id: notification.id })
      .from(notification)
      .where(
        and(
          eq(notification.eventId, eventId),
          eq(notification.code, code),
          eq(notification.audience, 'FAMILY'),
          notInArray(notification.status, ['failed', 'skipped']),
        ),
      )
      .limit(1);
    return !!r;
  }

  private async plannedAs(dedupeKey: string, personId: string): Promise<boolean> {
    const [r] = await this.db
      .select({ id: notification.id })
      .from(notification)
      .where(and(eq(notification.dedupeKey, dedupeKey), eq(notification.protectedPersonId, personId)))
      .limit(1);
    return !!r;
  }

  /** Alıcıları çözüp satırları yazar (idempotent). Kaç satır yazıldığını döner. */
  async plan(req: NotifyRequest, now = new Date()): Promise<number> {
    const code = notifyCode(req.code);
    if (req.legacyDedupeKey && (await this.plannedAs(req.legacyDedupeKey, req.protectedPersonId))) return 0;
    const d = deliveryFor(code);
    const base = {
      dedupeKey: req.dedupeKey,
      code,
      audience: req.audience,
      urgency: d.urgency,
      protectedPersonId: req.protectedPersonId,
      eventId: req.eventId && UUID.test(req.eventId) ? req.eventId : null,
      vars: req.vars ?? null,
      createdAt: now,
      nextAttemptAt: now,
    };
    const rows: (typeof notification.$inferInsert)[] = [];
    const add = (channel: Channel, recipientKind: Row['recipientKind'], recipientId: string, extra = {}) =>
      rows.push({ ...base, id: uuidv7(), channel, recipientKind, recipientId, ...extra });

    if (d.elderVoice) {
      // T-087 (S4.7): yaşlının kendi numarasına sesli arama (CPaaS ttsCall); numara gönderimde okunur, satırda yok.
      const elder = await this.elderNumber(req.protectedPersonId);
      if (elder) add('VOICE', 'CONTACT', elder);
    } else if (req.audience === 'ELDER') {
      for (const r of await this.elderRecipients(req.protectedPersonId, code)) add('DEVICE', r.kind, r.id);
    } else {
      const alerted = d.goodNews && base.eventId ? await this.alertedByPhone(base.eventId) : [];
      const smsFallbackSec = alerted.length ? null : d.smsFallbackSec;
      const after = (sec?: number | null) => (sec != null ? { fallbackAt: new Date(now.getTime() + sec * 1000) } : {});
      const targets = await this.familyTargets(req.protectedPersonId, d.ownerOnly ? 'OWNER' : req.memberRole);
      for (const id of targets) add('PUSH', 'PUSH_TARGET', id, after(smsFallbackSec));
      for (const r of alerted) add('SMS', r.kind, r.id);
      if (d.parallelSmsVoice) {
        const contacts = await this.familyContacts(req.protectedPersonId);
        const owners = await this.ownerSubjects(req.protectedPersonId);
        for (const c of contacts) add('SMS', 'CONTACT', c);
        for (const o of owners) add('SMS', 'OWNER', o); // numarası rehberdeyse gönderimde atlanır
        // Sonucu öğrenemediğimiz aramada (webhook tabanı yok) zincir kurulmaz: mesajı dinlemiş kişiden sonra
        // herkes sırayla aranırdı.
        const chain = after(this.webhookBase ? d.voiceFallbackSec : null);
        if (contacts[0]) add('VOICE', 'CONTACT', contacts[0], chain);
        else if (owners[0]) add('VOICE', 'OWNER', owners[0], chain);
      } else if (!targets.length && smsFallbackSec != null) {
        const r = await this.smsBackup(req.protectedPersonId, d.ownerOnly); // push hedefi yok: yedek hemen
        if (r) add('SMS', r.kind, r.id);
      }
    }
    if (!rows.length) {
      if (d.parallelSmsVoice || d.ownerOnly) await this.reportUnreached({ ...base, id: '' }, now);
      return 0;
    }
    const inserted = await this.db
      .insert(notification)
      .values(rows)
      .onConflictDoNothing({ target: [notification.dedupeKey, notification.channel, notification.recipientId] })
      .returning({ id: notification.id });
    if (inserted.length) this.kick();
    return inserted.length;
  }

  // ---- 2. dağıtım ----

  /**
   * Arka planda boşalt. İki bağımsız hat: hesap sahibi satırları numarayı dış servisten (Keycloak) okur; o servis
   * yanıt vermezken yakınların SMS'i ve araması beklemesin.
   */
  kick() {
    this.run('main');
    this.run('owner');
  }

  /** Hat başına tek uçuş; çalışırken gelen istek bir tur daha ister. */
  private run(name: LaneName) {
    const lane = this.lanes[name];
    if (lane.running) {
      lane.again = true;
      return;
    }
    lane.running = (async () => {
      do {
        lane.again = false;
        await this.pass(name, () => new Date()).catch((e) => this.log.warn(`Dağıtım (${name}): ${safeError(e)}`));
      } while (lane.again);
    })().finally(() => (lane.running = undefined));
  }

  /** Testler: arka plan turlarının bitmesini bekle. */
  async settled() {
    const running = () => Object.values(this.lanes).flatMap((l) => l.running ?? []);
    while (running().length) await Promise.all(running());
  }

  /** İki hattı da `now`'dan ilerleyen saatle boşaltır (testler). Gönderilen satır sayısı. */
  async drain(now = new Date()): Promise<number> {
    const skew = now.getTime() - Date.now();
    const clock = () => new Date(Date.now() + skew);
    let total = 0;
    for (;;) {
      const n = (await this.pass('main', clock)) + (await this.pass('owner', clock));
      if (!n) return total;
      total += n;
    }
  }

  /**
   * Bir hattın turu: vadesi gelen satırlar, sonra (ana hatta) süresi dolan yedekler. Saat her adımda yeniden okunur:
   * uzun turda sonraki partinin kirası geçmişte kalıp başka API örneği aynı SMS'i yeniden göndermesin.
   */
  private async pass(lane: LaneName, clock: () => Date): Promise<number> {
    let n = 0;
    if (lane === 'owner') await this.rescueOwner(clock());
    for (;;) {
      const batch = await this.claim(clock(), lane);
      if (lane === 'owner') await Promise.all(batch.map((row) => this.dispatch(row, clock)));
      else for (const row of batch) await this.dispatch(row, clock);
      n += batch.length;
      if (batch.length) continue;
      if (lane === 'main') {
        if (!(await this.fallbacks(clock()))) {
          await this.sweepUnreached(clock());
          break;
        }
        this.run('owner'); // yedek sahibe planlanmış olabilir
      } else {
        if (n) this.run('main'); // ulaşılamayan sahibin yedeği (sıradaki arama)
        break;
      }
    }
    return n;
  }

  /**
   * Kademeli geçiş: OWNER satırını tanımayan önceki sürümün dağıtıcısı satırı alıp `no-contact` ile düşürebilir (bu
   * sürüm sahibe bu hatayı yazmaz). Yeni düşenler yeniden kuyruğa alınır; acil SMS sessizce kaybolmaz.
   */
  private async rescueOwner(now: Date): Promise<void> {
    await this.db
      .update(notification)
      .set({ status: 'queued', error: null, leaseUntil: null, nextAttemptAt: now })
      .where(
        and(
          eq(notification.recipientKind, 'OWNER'),
          eq(notification.status, 'failed'),
          eq(notification.error, 'no-contact'),
          gt(notification.createdAt, new Date(now.getTime() - OWNER_RESCUE_MS)),
        ),
      );
  }

  private async dispatch(row: Row, clock: () => Date) {
    if (!(await this.renew(row, clock()))) return;
    await this.finish(row, await this.send(row), clock());
  }

  /** Sıra bu satıra gelene kadar kira dolduysa ve başka örnek aldıysa (deneme sayısı arttı) gönderilmez. */
  private async renew(row: Row, now: Date): Promise<boolean> {
    const [mine] = await this.db
      .update(notification)
      .set({ leaseUntil: new Date(now.getTime() + LEASE_MS) })
      .where(claimed(row))
      .returning({ id: notification.id });
    return !!mine;
  }

  private async claim(now: Date, lane: LaneName): Promise<Row[]> {
    const r = (await this.db.execute(sql`
      UPDATE notify.notification SET status = 'sending', attempts = attempts + 1,
        lease_until = ${new Date(now.getTime() + LEASE_MS)}
      WHERE id IN (
        SELECT id FROM notify.notification
        WHERE ((status = 'queued' AND next_attempt_at <= ${now}) OR (status = 'sending' AND lease_until < ${now}))
          AND (recipient_kind = 'OWNER') = ${lane === 'owner'}
        ORDER BY urgency DESC, created_at
        LIMIT ${BATCH} FOR UPDATE SKIP LOCKED)
      RETURNING id`)) as unknown as { rows: { id: string }[] };
    if (!r.rows.length) return [];
    return this.db
      .select()
      .from(notification)
      .where(
        inArray(
          notification.id,
          r.rows.map((x) => x.id),
        ),
      )
      .orderBy(asc(notification.createdAt), asc(notification.id)); // aynı anda yazılanlar: yakın önceliği sırası
  }

  private async finish(row: Row, o: Outcome, now: Date) {
    if (o.kind === 'sent') {
      await this.db
        .update(notification)
        .set({ status: 'sent', sentAt: now, providerId: o.providerId ?? null, leaseUntil: null, error: null })
        // Sağlayıcının teslim raporu bu yazımdan önce geldiyse sonucu ezilmez.
        .where(claimed(row));
      return;
    }
    if (o.kind === 'skipped') {
      await this.db
        .update(notification)
        .set({ status: 'skipped', error: o.error, leaseUntil: null, fallbackAt: row.fallbackAt ? now : null })
        .where(claimed(row));
      if (o.error !== 'taken-over') await this.checkUnreached(row, now);
      return;
    }
    const giveUp = o.kind === 'failed' || row.attempts >= MAX_ATTEMPTS;
    await this.db
      .update(notification)
      .set(
        giveUp
          ? // Push / arama başarısızsa yedeği bekletme: hemen.
            { status: 'failed', error: o.error, leaseUntil: null, ...(row.fallbackAt ? { fallbackAt: now } : {}) }
          : {
              status: 'queued',
              error: o.error,
              leaseUntil: null,
              nextAttemptAt: new Date(now.getTime() + 1000 * 2 ** row.attempts),
            },
      )
      .where(claimed(row));
    if (o.kind === 'failed' && o.invalidTarget && row.recipientKind === 'PUSH_TARGET')
      await this.db.delete(pushTarget).where(eq(pushTarget.id, row.recipientId));
    if (giveUp) {
      this.log.warn(`Bildirim gönderilemedi: ${row.code} ${row.channel} (${o.error})`);
      await this.checkUnreached(row, now);
    }
  }

  /** Süresi dolan yedekler: push → SMS, sesli arama → sıradaki yakın. Planlanan satır sayısı. */
  private async fallbacks(now: Date): Promise<number> {
    const due = await this.db
      .select()
      .from(notification)
      .where(
        and(
          eq(notification.fallbackDone, false),
          isNotNull(notification.fallbackAt),
          sql`${notification.fallbackAt} <= ${now}`,
        ),
      );
    let planned = 0;
    for (const row of due) if (row.channel === 'VOICE') planned += await this.voiceFallback(row, now);
    planned += await this.pushFallbacks(
      due.filter((r) => r.channel === 'PUSH'),
      now,
    );
    return planned;
  }

  /**
   * Sesli arama onaylanmadı (cevapsız, meşgul, hata, telesekreter, tuşa basılmadı ya da süre doldu): henüz aranmamış
   * sıradaki yakın; liste bitince hesap sahibi. Biri tuşla onayladıysa (delivered) ya da olay üstlenildiyse biter.
   */
  private async voiceFallback(row: Row, now: Date): Promise<number> {
    const next = await this.nextToCall(row);
    const wait = (deliveryFor(row.code).voiceFallbackSec ?? 60) * 1000;
    const n = await this.db.transaction(async (tx) => {
      // Yarış: aynı satırın yedeğini yalnız bir süreç planlar.
      const [mine] = await tx
        .update(notification)
        .set({ fallbackDone: true })
        .where(and(eq(notification.id, row.id), eq(notification.fallbackDone, false)))
        .returning({ id: notification.id });
      if (!mine || !next) return 0;
      const ins = await tx
        .insert(notification)
        .values({
          ...pick(row),
          id: uuidv7(),
          channel: 'VOICE',
          recipientKind: next.kind,
          recipientId: next.id,
          fallbackOf: row.id,
          fallbackAt: new Date(now.getTime() + wait),
          createdAt: now,
          nextAttemptAt: now,
        })
        .onConflictDoNothing({ target: [notification.dedupeKey, notification.channel, notification.recipientId] })
        .returning({ id: notification.id });
      return ins.length;
    });
    if (!n) await this.checkUnreached(row, now);
    return n;
  }

  private async nextToCall(row: Row): Promise<Recipient | null> {
    if (await this.takenOver(row)) return null;
    const called = await this.db
      .select({ id: notification.recipientId, status: notification.status })
      .from(notification)
      .where(and(eq(notification.dedupeKey, row.dedupeKey), eq(notification.channel, 'VOICE')));
    if (called.some((c) => c.status === 'delivered')) return null; // biri dinledi (önceki aranan da olabilir)
    const seen = new Set(called.map((c) => c.id));
    const contact = (await this.familyContacts(row.protectedPersonId)).find((id) => !seen.has(id));
    if (contact) return { kind: 'CONTACT', id: contact };
    const owner = (await this.ownerSubjects(row.protectedPersonId)).find((id) => !seen.has(id));
    return owner ? { kind: 'OWNER', id: owner } : null;
  }

  /**
   * "Henüz görüşemedik" yalnız olay sahipsizken doğrudur: bir operatör üstlendiyse ya da olay kapandıysa bu bildirim
   * artık gönderilmez. Kabul bekleyen otomatik atama teklifi üstlenme sayılmaz (kabul edilmezse olay kuyruğa döner).
   * Olayın durumunu döner; olay hâlâ sahipsizse null.
   */
  private async takenOver(row: Pick<Row, 'code' | 'eventId'>): Promise<string | null> {
    if (!row.eventId || !deliveryFor(row.code).voiceFallbackSec) return null;
    const r = (await this.db.execute(sql`
      SELECT e.state FROM event.event e
      WHERE e.id = ${row.eventId} AND e.state NOT IN ('ESCALATED', 'OPERATOR_QUEUE')
        AND NOT (e.state = 'OPERATOR_ASSIGNED' AND EXISTS (
          SELECT 1 FROM event.assignment a WHERE a.event_id = e.id AND a.outcome IS NULL))`)) as unknown as {
      rows: { state: string }[];
    };
    return r.rows[0]?.state ?? null;
  }

  /**
   * İyi haber ("durum iyi", "yanlış alarm") kişinin yeni alarmından sonra ulaşırsa aileyi yanlış rahatlatır: kişinin
   * kuyruğa düşmüş başka P1/P2 olayı varsa gönderilmez, aile yeni olayın bildirimlerini alır.
   */
  private async alarmedAgain(row: Pick<Row, 'code' | 'eventId' | 'protectedPersonId'>): Promise<boolean> {
    if (!row.eventId || !deliveryFor(row.code).goodNews) return false;
    const [open] = await this.db
      .select({ id: event.id })
      .from(event)
      .where(
        and(
          eq(event.protectedPersonId, row.protectedPersonId),
          ne(event.id, row.eventId),
          notInArray(event.state, UNTOLD),
          eq(event.isTest, false),
          lte(event.priority, 2),
        ),
      )
      .limit(1);
    return !!open;
  }

  /** INFO push yedeği: aynı bildirimin hiçbir push'u teslim edilmediyse ilk yakına (sahip kodunda sahibe) SMS. */
  private async pushFallbacks(due: Row[], now: Date): Promise<number> {
    let planned = 0;
    for (const key of new Set(due.map((r) => r.dedupeKey))) {
      const all = due.filter((r) => r.dedupeKey === key);
      const siblings = await this.db
        .select({ status: notification.status, fallbackAt: notification.fallbackAt })
        .from(notification)
        .where(and(eq(notification.dedupeKey, key), eq(notification.channel, 'PUSH')));
      const delivered = siblings.some((s) => s.status === 'delivered');
      // Henüz gönderilmeye çalışılan (vadesi gelmemiş) kardeş varsa bekle.
      const pending = siblings.some((s) => s.fallbackAt && s.fallbackAt > now && s.status !== 'failed');
      if (pending && !delivered) continue;
      const first = all[0]!;
      const to = delivered
        ? null
        : await this.smsBackup(first.protectedPersonId, deliveryFor(first.code).ownerOnly ?? false);
      await this.db.transaction(async (tx) => {
        await tx
          .update(notification)
          .set({ fallbackDone: true })
          .where(and(eq(notification.dedupeKey, key), eq(notification.channel, 'PUSH')));
        if (!to) return;
        const ins = await tx
          .insert(notification)
          .values({
            ...pick(first),
            id: uuidv7(),
            channel: 'SMS',
            recipientKind: to.kind,
            recipientId: to.id,
            fallbackOf: first.id,
            createdAt: now,
            nextAttemptAt: now,
          })
          .onConflictDoNothing({ target: [notification.dedupeKey, notification.channel, notification.recipientId] })
          .returning({ id: notification.id });
        planned += ins.length;
      });
      if (!to && !delivered) await this.checkUnreached(first, now);
    }
    return planned;
  }

  /** Bu bildirimin bütün satırları sonuçsuz kaldıysa beklemeden ulaşılamadı sayılır (yalnız acil ve sahip kodları). */
  private async checkUnreached(row: Row, now: Date) {
    const d = deliveryFor(row.code);
    if (row.audience !== 'FAMILY' || !(d.parallelSmsVoice || d.ownerOnly)) return;
    const [alive] = await this.db
      .select({ id: notification.id })
      .from(notification)
      .where(
        and(
          eq(notification.dedupeKey, row.dedupeKey),
          or(
            notInArray(notification.status, ['failed', 'skipped']),
            and(isNotNull(notification.fallbackAt), eq(notification.fallbackDone, false)),
            eq(notification.error, 'taken-over'), // denenmedi: olay üstlenildi
          ),
        ),
      )
      .limit(1);
    if (alive || (d.parallelSmsVoice && row.eventId && (await this.familyReached(row.eventId)))) return;
    await this.reportUnreached(row, now);
  }

  /** Bu olayın acil bildirimlerinden biri aileden birine gerçekten ulaştı mı (uygulama onayı, SMS raporu, tuş). */
  private async familyReached(eventId: string): Promise<boolean> {
    const [r] = await this.db
      .select({ id: notification.id })
      .from(notification)
      .where(and(eq(notification.eventId, eventId), urgentFamily, eq(notification.status, 'delivered')))
      .limit(1);
    return !!r;
  }

  /**
   * "Gönderildi" ulaştı demek değildir: FCM eski telefondaki token'ı da kabul eder, SMS raporu hiç gelmeyebilir. Açık
   * olayda acil bildirim çıkalı UNREACHED_SEC olduysa ve hiçbiri teslim edilmediyse olay işaretlenir; teslim sonradan
   * gelirse işaret kalkar (`reached`).
   */
  private async sweepUnreached(now: Date) {
    const due = await this.db
      .selectDistinctOn([notification.eventId], {
        id: notification.id,
        code: notification.code,
        dedupeKey: notification.dedupeKey,
        eventId: notification.eventId,
        protectedPersonId: notification.protectedPersonId,
      })
      .from(notification)
      .innerJoin(event, eq(event.id, notification.eventId))
      .where(
        and(
          ne(event.state, 'CLOSED'),
          isNull(event.familyUnreachableAt),
          urgentFamily,
          ne(notification.status, 'skipped'),
          sql`${notification.createdAt} <= ${new Date(now.getTime() - UNREACHED_SEC * 1000)}`,
          sql`NOT EXISTS (SELECT 1 FROM notify.notification d WHERE d.event_id = ${notification.eventId}
            AND d.audience = 'FAMILY' AND d.urgency = 'URGENT' AND d.status = 'delivered')`,
        ),
      )
      .orderBy(notification.eventId, asc(notification.createdAt));
    for (const row of due) await this.reportUnreached(row, now);
  }

  /** Acil bildirim aileden birine ulaştı: olaydaki "ulaşılamadı" işareti kalkar (denetimde iki kayıt da durur). */
  private async reached(row: Pick<Row, 'code' | 'eventId' | 'audience'>) {
    if (!row.eventId || row.audience !== 'FAMILY' || !deliveryFor(row.code).parallelSmsVoice) return;
    const eventId = row.eventId;
    const cleared = await this.db.transaction(async (tx) => {
      const [cleared] = await tx
        .update(event)
        .set({ familyUnreachableAt: null })
        .where(and(eq(event.id, eventId), isNotNull(event.familyUnreachableAt)))
        .returning({ personId: event.protectedPersonId });
      if (!cleared) return false;
      await tx.insert(auditLog).values({
        actorKind: 'SYSTEM',
        actorId: 'notify',
        action: 'notify.reached_late',
        entityType: 'event',
        entityId: eventId,
        data: { code: row.code },
      });
      await this.eventUpdated(tx, eventId, cleared.personId, null);
      return true;
    });
    if (cleared) this.outbox.notifyCommitted();
  }

  /** İşaret değişti: kart ve kuyruk hemen yenilensin (aynı transaction'da outbox'a). */
  private async eventUpdated(tx: Tx, eventId: string, personId: string, at: Date | null) {
    await this.outbox.publish(
      TOPICS.eventUpdated,
      {
        eventId: uuidv7(),
        type: TOPICS.eventUpdated,
        version: 1,
        occurredAt: new Date().toISOString(),
        countryCode: this.env.COUNTRY_CODE ?? 'TR',
        subjectUserId: personId,
        payload: {
          eventId,
          reason: at ? 'FAMILY_UNREACHABLE' : 'FAMILY_REACHED',
          familyUnreachableAt: at?.toISOString() ?? null,
        },
      },
      tx,
    );
  }

  /**
   * Hiçbir alıcıya ulaşılamadı. Acil bildirim: olaya "Aileye bildirim ulaşmadı" (O-NOTE-FAMILY-UNREACHABLE) işareti
   * konur, işaret başına bir kez denetlenir. Hesap sahibi bildirimi: yalnız denetim. Denetimde numara ve ad yok.
   */
  private async reportUnreached(
    n: Pick<Row, 'code' | 'dedupeKey' | 'eventId' | 'protectedPersonId'> & { id: string },
    now: Date,
  ) {
    const urgent = deliveryFor(n.code).parallelSmsVoice;
    const written = await this.db.transaction(async (tx) => {
      if (urgent && n.eventId) {
        const [first] = await tx
          .update(event)
          .set({ familyUnreachableAt: now })
          .where(and(eq(event.id, n.eventId), isNull(event.familyUnreachableAt)))
          .returning({ id: event.id });
        if (!first) return false;
        await this.eventUpdated(tx, n.eventId, n.protectedPersonId, now);
      } else {
        const [seen] = await tx
          .select({ id: auditLog.id })
          .from(auditLog)
          .where(and(eq(auditLog.action, 'notify.undeliverable'), sql`${auditLog.data}->>'key' = ${n.dedupeKey}`))
          .limit(1);
        if (seen) return false; // yeniden teslim
      }
      await tx.insert(auditLog).values({
        actorKind: 'SYSTEM',
        actorId: 'notify',
        action: 'notify.undeliverable',
        entityType: n.eventId ? 'event' : 'person',
        entityId: n.eventId ?? n.protectedPersonId,
        data: { code: n.code, key: n.dedupeKey, ...(urgent ? { note: 'O-NOTE-FAMILY-UNREACHABLE' } : {}) },
      });
      return true;
    });
    if (written && urgent) this.outbox.notifyCommitted();
    if (written) this.log.warn(`Bildirim hiçbir alıcıya ulaştırılamadı: ${n.code}`);
  }

  private async send(row: Row): Promise<Outcome> {
    try {
      if (await this.takenOver(row)) return { kind: 'skipped', error: 'taken-over' };
      if (await this.alarmedAgain(row)) return { kind: 'skipped', error: 'newer-alarm' };
      const text = await this.render(row);
      switch (row.channel as Channel) {
        case 'PUSH':
          return await this.sendPush(row, text);
        case 'DEVICE':
          return await this.sendDevice(row);
        case 'SMS':
        case 'VOICE':
          return await this.sendPhone(row, text);
      }
    } catch (e) {
      return { kind: 'retry', error: safeError(e) };
    }
    return { kind: 'failed', error: 'channel' };
  }

  private async sendPush(row: Row, text: string): Promise<Outcome> {
    if (!this.fcm) return { kind: 'failed', error: 'unconfigured' };
    const [target] = await this.db.select().from(pushTarget).where(eq(pushTarget.id, row.recipientId));
    if (!target) return { kind: 'failed', error: 'no-target' };
    const r = await this.fcm.send({
      token: target.token,
      body: text,
      data: {
        type: 'NOTICE',
        code: row.code,
        notificationId: row.id,
        ...(row.eventId ? { eventId: row.eventId } : {}),
        // T-061: aile uygulaması bildirime dokununca olay ekranını açar (kişi + olay).
        ...(row.protectedPersonId ? { protectedPersonId: row.protectedPersonId } : {}),
      },
      priority: row.urgency === 'URGENT' ? 'high' : 'normal',
      ttlSec: PUSH_TTL_SEC,
      collapseKey: row.dedupeKey.slice(0, 64),
    });
    if (r.status === 'ok') return { kind: 'sent', providerId: r.id };
    if (r.status === 'retry') return { kind: 'retry', error: r.reason };
    return { kind: 'failed', error: r.reason, invalidTarget: r.status === 'invalid-token' };
  }

  /**
   * Cihaz bildirimi: `{type: NOTICE, code, notificationId}`. DEVICE_RELAY (token'sız saat): köprü telefona
   * `forDeviceId` = saat ile gider; telefon bunu göstermez, Data Layer'dan saate `/yanimda/prompt` NOTICE iletir.
   */
  private async sendDevice(row: Row): Promise<Outcome> {
    const relay = row.recipientKind === 'DEVICE_RELAY';
    const target = relay ? await this.bridgeOf(row.protectedPersonId) : row.recipientId;
    if (!target) return { kind: 'failed', error: 'no-bridge' };
    const msg = {
      deviceId: target,
      priority: 'high' as const,
      ttlSec: PUSH_TTL_SEC,
      data: {
        type: 'NOTICE',
        code: row.code,
        notificationId: row.id,
        ...(relay ? { forDeviceId: row.recipientId } : {}),
      },
    };
    if (!(this.devicePush instanceof DevicePush)) {
      await this.devicePush.send(msg);
      return { kind: 'sent' };
    }
    const r = await this.devicePush.deliver(msg);
    if (r === 'sent' || r === 'relayed') return { kind: 'sent' };
    if (r === 'retry') return { kind: 'retry', error: r };
    return { kind: 'failed', error: r };
  }

  private async sendPhone(row: Row, text: string): Promise<Outcome> {
    if (!this.cpaas) return { kind: 'failed', error: 'unconfigured' };
    let phone: string | null | undefined;
    if (row.recipientKind === 'OWNER') {
      phone = await this.owners?.phoneOf(row.recipientId);
      if (!phone) return { kind: 'failed', error: 'no-owner-phone' };
      if (await this.alreadyTo(row, phone)) return { kind: 'skipped', error: 'duplicate' };
    } else {
      const [c] = await this.db
        .select({ phone: contact.phoneE164 })
        .from(contact)
        .where(and(eq(contact.id, row.recipientId), eq(contact.active, true))); // sıradayken listeden çıkmış olabilir
      phone = c?.phone;
      if (!phone) return { kind: 'failed', error: 'no-contact' };
    }
    if (row.channel === 'VOICE') {
      const statusUrl = this.callback('voice', row.id);
      const ask = needsKey(row) ? this.askOf(row.id, 1) : undefined;
      const opts = { ...(statusUrl ? { statusUrl } : {}), ...(ask ? { ask } : {}) };
      return { kind: 'sent', providerId: (await this.cpaas.ttsCall(phone, text, opts)).providerCallId };
    }
    return {
      kind: 'sent',
      providerId: (await this.cpaas.sendSms(phone, text, this.callback('sms', row.id))).providerId,
    };
  }

  /** Sahip rehberde de kayıtlıysa aynı bildirim aynı numaraya iki kez gitmez. */
  private async alreadyTo(row: Row, phone: string): Promise<boolean> {
    const [same] = await this.db
      .select({ id: notification.id })
      .from(notification)
      .innerJoin(contact, sql`${contact.id}::text = ${notification.recipientId}`)
      .where(
        and(
          eq(notification.dedupeKey, row.dedupeKey),
          eq(notification.channel, row.channel),
          eq(notification.recipientKind, 'CONTACT'),
          eq(contact.phoneE164, phone),
          eq(contact.active, true),
        ),
      )
      .limit(1);
    return !!same;
  }

  /**
   * Katalog metni (SMS ve sesli aramada kanala özel metin); {name} gönderim anında profilden (satırda saklanmaz).
   * Adres hiçbir kanala yazılmaz (docs/security/aktarim-envanteri.md).
   */
  private async render(row: Row): Promise<string> {
    const vars: Record<string, string | number> = { ...((row.vars as Record<string, string | number>) ?? {}) };
    const opts = row.channel === 'SMS' ? ({ channel: 'sms' } as const) : row.channel === 'VOICE' ? VOICE : {};
    if (t(row.code, 'tr', {}, opts).includes('{name}')) {
      const p = UUID.test(row.protectedPersonId)
        ? (
            await this.db
              .select({ name: protectedPerson.displayName })
              .from(protectedPerson)
              .where(eq(protectedPerson.id, row.protectedPersonId))
          )[0]
        : undefined;
      vars.name ??= p?.name ?? t('F-NAME-UNKNOWN');
    }
    return t(row.code, 'tr', vars, opts);
  }

  private callback(kind: 'sms' | 'voice' | 'voice-repeat', id: string) {
    const base = this.webhookBase;
    return base ? `${base}/v1/webhooks/notify/${kind}?n=${id}` : undefined;
  }

  private get webhookBase(): string {
    return (this.env.CPAAS_WEBHOOK_BASE ?? '').replace(/\/+$/, '');
  }

  /** Kaçıncı tuş istemi; hak bittiyse ya da webhook tabanı yoksa istem okunmaz (tutulamayacak söz verilmez). */
  private askOf(id: string, round: number): TtsAsk | undefined {
    const url = this.callback('voice-repeat', id);
    return url && round <= MAX_VOICE_REPEATS ? { prompt: t('V-NOTICE-KEYS'), url: `${url}&r=${round}` } : undefined;
  }

  // ---- alıcılar ----

  /** Hesap sahipleri (Keycloak `sub`). Numara kaynağı bağlı değilse boş: satır planlanmaz. */
  private async ownerSubjects(personId: string): Promise<string[]> {
    if (!this.owners || !UUID.test(personId)) return [];
    const rows = await this.db
      .select({ subject: familyMember.subject })
      .from(familyMember)
      .where(and(eq(familyMember.protectedPersonId, personId), eq(familyMember.role, 'OWNER')))
      .orderBy(asc(familyMember.createdAt));
    return rows.map((r) => r.subject);
  }

  /** Bilgi bildiriminin SMS yedeği: ilk yakın, rehber boşsa sahip; sahip kodlarında yalnız sahip. */
  private async smsBackup(personId: string, ownerOnly = false): Promise<Recipient | null> {
    const [c] = ownerOnly ? [] : await this.familyContacts(personId);
    if (c) return { kind: 'CONTACT', id: c };
    const [o] = await this.ownerSubjects(personId);
    return o ? { kind: 'OWNER', id: o } : null;
  }

  /**
   * Bu olayı SMS ya da aramayla öğrenenler. Sonucu bilinmeyen ya da başarısız görünen satır da sayılır: tuşa basmadan
   * dinlemiş olabilir. Numarası gönderim anında yeniden okunur (listeden çıkmış yakına gitmez).
   */
  private async alertedByPhone(eventId: string): Promise<Recipient[]> {
    const rows = await this.db
      .select({ kind: notification.recipientKind, id: notification.recipientId })
      .from(notification)
      .where(
        and(
          eq(notification.eventId, eventId),
          eq(notification.audience, 'FAMILY'),
          inArray(notification.channel, ['SMS', 'VOICE']),
        ),
      )
      .orderBy(asc(notification.id)); // yazılma sırası: yakın önceliği
    return [...new Map(rows.map((r) => [r.id, r])).values()];
  }

  private async familyTargets(personId: string, role?: NotifyRequest['memberRole']): Promise<string[]> {
    if (!UUID.test(personId)) return [];
    const rows = await this.db
      .selectDistinct({ id: pushTarget.id })
      .from(pushTarget)
      .innerJoin(familyMember, eq(familyMember.subject, pushTarget.subject))
      .where(and(eq(familyMember.protectedPersonId, personId), role ? eq(familyMember.role, role) : undefined));
    return rows.map((r) => r.id);
  }

  /** Yaşlının aranacak numarası: rehberde ELDER (telefon), yoksa WATCH (LTE saat); öncelik sırasıyla ilki. */
  private async elderNumber(personId: string): Promise<string | null> {
    for (const role of ['ELDER', 'WATCH']) {
      const [c] = await this.db
        .select({ id: contact.id })
        .from(contact)
        .where(and(eq(contact.protectedPersonId, personId), eq(contact.role, role), eq(contact.active, true)))
        .orderBy(asc(contact.priority))
        .limit(1);
      if (c) return c.id;
    }
    return null;
  }

  /** Yakınlar (rehber CONTACT, öncelik sırasıyla). Listeden çıkan yakın bildirim almaz. */
  private async familyContacts(personId: string): Promise<string[]> {
    const rows = await this.db
      .select({ id: contact.id })
      .from(contact)
      .where(and(eq(contact.protectedPersonId, personId), eq(contact.role, 'CONTACT'), eq(contact.active, true)))
      .orderBy(asc(contact.priority));
    return rows.map((r) => r.id);
  }

  /** Kişinin etkin cihazları: kategori (kayıt, katalog, yoksa türden), push token'ı var mı; en son görülen önce. */
  private async elderDevices(personId: string) {
    if (!UUID.test(personId)) return [];
    const rows = await this.db
      .select({
        id: device.id,
        kind: device.kind,
        category: sql<string | null>`coalesce(${device.category}, ${deviceModel.category})`,
        hasToken: sql<boolean>`${device.pushToken} IS NOT NULL`,
      })
      .from(device)
      .leftJoin(deviceModel, sql`${deviceModel.id} = coalesce(${device.modelId}, ${device.kind})`)
      .where(and(eq(device.protectedPersonId, personId), isNull(device.revokedAt), isNull(device.retiredAt)))
      .orderBy(sql`${device.lastSeenAt} DESC NULLS LAST`, asc(device.id));
    return rows.map((r) => ({
      id: r.id,
      hasToken: r.hasToken,
      category: r.category ?? (r.kind.endsWith('PHONE') ? 'PHONE' : 'WATCH'),
    }));
  }

  /**
   * Yaşlıya giden bildirimin alıcıları, kodun katalog kanalına göre: saat metni (W-*, `watch`) yalnız saat
   * kategorisindeki cihazlara, telefon metni (P-*, `phone`) yalnız telefona; diğerleri push token'ı olan her cihaza.
   * Kendi push token'ı olmayan saat (Wear OS: FCM yok, telefona bağlı) bildirimi telefon üzerinden alır
   * (DEVICE_RELAY: alıcı saat, gönderimde köprü telefon çözülür).
   */
  private async elderRecipients(personId: string, code: string): Promise<{ kind: Row['recipientKind']; id: string }[]> {
    const devices = await this.elderDevices(personId);
    const channel = catalogs.tr[code]?.channel;
    if (channel === 'watch')
      return devices
        .filter((d) => d.category === 'WATCH')
        .map((d) => ({ kind: d.hasToken ? 'DEVICE' : 'DEVICE_RELAY', id: d.id }));
    const own = devices.filter((d) => d.hasToken && (channel !== 'phone' || d.category === 'PHONE'));
    return own.map((d) => ({ kind: 'DEVICE', id: d.id }));
  }

  /** Saatin köprüsü: kişinin push token'ı olan, en son görülen telefonu. */
  private async bridgeOf(personId: string): Promise<string | undefined> {
    return (await this.elderDevices(personId)).find((d) => d.category === 'PHONE' && d.hasToken)?.id;
  }

  // ---- uygulama uçları ----

  /** Aile/kişi uygulaması push token'ı (aynı token başka hesaba geçmişse taşınır). */
  async setPushTarget(subject: string, body: unknown, now = new Date()) {
    const b = (body ?? {}) as { platform?: unknown; token?: unknown };
    if (b.platform !== 'FCM') throw fail(BadRequestException, 'A-ERR-FIELD-ENUM', { field: 'platform', values: 'FCM' });
    if (typeof b.token !== 'string' || b.token.length < 20 || b.token.length > 4096)
      throw fail(BadRequestException, 'A-ERR-FIELD-INVALID', { field: 'token' });
    await this.db
      .insert(pushTarget)
      .values({ id: uuidv7(), subject, platform: 'FCM', token: b.token, updatedAt: now })
      .onConflictDoUpdate({ target: pushTarget.token, set: { subject, updatedAt: now } });
  }

  async deletePushTarget(subject: string, token: string) {
    await this.db.delete(pushTarget).where(and(eq(pushTarget.subject, subject), eq(pushTarget.token, token)));
  }

  /** Uygulama bildirimi gösterdi: teslim edildi (INFO yedeği iptal). Başkasının bildirimi 404. */
  async ack(subject: string, id: string, now = new Date()) {
    if (!UUID.test(id)) throw new NotFoundException();
    const r = (await this.db.execute(sql`
      UPDATE notify.notification n SET status = 'delivered', delivered_at = ${now}
      FROM notify.push_target p
      WHERE n.id = ${id} AND n.recipient_kind = 'PUSH_TARGET' AND p.id::text = n.recipient_id AND p.subject = ${subject}
      RETURNING n.code, n.audience, n.event_id AS "eventId"`)) as unknown as {
      rows: Pick<Row, 'code' | 'audience' | 'eventId'>[];
    };
    const [row] = r.rows;
    if (!row) throw new NotFoundException();
    await this.reached(row);
  }

  /** CPaaS SMS teslim raporu (imza denetleyicide doğrulanır). Durum geri gitmez. */
  async smsStatus(id: string, params: Record<string, string>, now = new Date()) {
    if (!UUID.test(id)) return;
    const s = params.MessageStatus ?? params.SmsStatus;
    const status = s === 'delivered' ? 'delivered' : s === 'failed' || s === 'undelivered' ? 'failed' : null;
    if (!status) return;
    const [row] = await this.db
      .update(notification)
      .set(
        status === 'delivered'
          ? { status, deliveredAt: now }
          : { status, error: (params.ErrorCode ?? 'undelivered').slice(0, 40) },
      )
      .where(
        and(
          eq(notification.id, id),
          eq(notification.channel, 'SMS'),
          inArray(notification.status, ['sent', 'sending']),
        ),
      )
      .returning();
    if (row && status === 'failed') await this.checkUnreached(row, now);
    else if (row) await this.reached(row);
  }

  /**
   * Sesli bildirimin arama durumu. Aile aramasında "açıldı" teslim sayılmaz: telesekreter ve operatör anonsu da açar.
   * Teslim yalnız tuşla (`voiceKey`). Açılınca dinleme süresi tanınır; cevapsız, meşgul, hata, telesekreter
   * (`AnsweredBy`) ya da tuşa basılmadan biten arama başarısızdır ve sıradaki yakın hemen aranır.
   */
  async voiceStatus(id: string, params: Record<string, string>, now = new Date()) {
    if (!UUID.test(id)) return;
    const [row] = await this.db
      .select()
      .from(notification)
      .where(and(eq(notification.id, id), eq(notification.channel, 'VOICE')));
    if (!row) return;
    const s = params.CallStatus ?? '';
    const open = and(eq(notification.id, id), inArray(notification.status, ['sent', 'sending']));
    let error: string;
    if (/^(machine|fax)/.test(params.AnsweredBy ?? '')) error = 'machine';
    else if (['no-answer', 'busy', 'failed', 'canceled'].includes(s)) error = s;
    else if (s !== 'in-progress' && s !== 'completed') return;
    else if (!needsKey(row)) {
      await this.db.update(notification).set({ status: 'delivered', deliveredAt: now }).where(open);
      return;
    } else if (s === 'in-progress') {
      const listen = new Date(now.getTime() + (deliveryFor(row.code).voiceFallbackSec ?? 0) * 1000);
      await this.db
        .update(notification)
        .set({ fallbackAt: listen })
        .where(and(open, isNotNull(notification.fallbackAt), eq(notification.fallbackDone, false)));
      return;
    } else error = 'unconfirmed';
    const [failed] = await this.db
      .update(notification)
      .set({
        status: 'failed',
        error,
        fallbackAt: sql`CASE WHEN ${notification.fallbackAt} IS NULL THEN NULL ELSE ${now}::timestamptz END`,
      })
      .where(open)
      .returning();
    if (!failed) return;
    if (failed.fallbackAt && !failed.fallbackDone) this.kick();
    else await this.checkUnreached(failed, now);
  }

  /**
   * "Duyduysanız 1'e basın. Tekrar dinlemek için 2'ye basın." cevabı. 1 ve 2 insan onayıdır: bildirim teslim edildi,
   * başka yakın aranmaz (telesekreter sanılıp başarısız yazılmış arama da düzelir). 2 metni yeniden okur (en çok 2 kez).
   * Başka tuş (kulağa değen ekran) onay değildir: istem yeniden okunur.
   */
  async voiceKey(id: string, round: number, params: Record<string, string>, now = new Date()): Promise<string> {
    if (!UUID.test(id) || !(round >= 1 && round <= MAX_VOICE_REPEATS)) return EMPTY_TWIML;
    const [row] = await this.db
      .select()
      .from(notification)
      .where(and(eq(notification.id, id), eq(notification.channel, 'VOICE')));
    if (!row) return EMPTY_TWIML;
    const key = params.Digits;
    if (key !== '1' && key !== '2') {
      const ask = this.askOf(id, round + 1);
      return ask ? ttsTwiml(null, ask) : EMPTY_TWIML;
    }
    await this.db
      .update(notification)
      .set({ status: 'delivered', deliveredAt: now, error: null })
      .where(and(eq(notification.id, id), inArray(notification.status, ['sent', 'sending', 'failed'])));
    await this.reached(row);
    const taken = await this.takenOver(row);
    if (key === '2' && !taken) return ttsTwiml(await this.render(row), this.askOf(id, round + 1));
    return sayAndHangupTwiml(t(taken && taken !== 'CLOSED' ? 'V-NOTICE-TAKEN' : 'V-SCREEN-OK'));
  }

  verifyWebhook(url: string, params: Record<string, string>, signature: string | undefined) {
    return !!this.cpaas?.verify(url, params, signature);
  }
}

type Transitioned = { eventId: string; from?: EventState; to: EventState; actorKind?: string };
type LaneName = 'main' | 'owner';
/** Satır hâlâ bizim aldığımız denemede: rapor gelmedi, başka örnek yeniden almadı. */
const claimed = (row: Pick<Row, 'id' | 'attempts'>) =>
  and(eq(notification.id, row.id), eq(notification.status, 'sending'), eq(notification.attempts, row.attempts));

type Recipient = { kind: Row['recipientKind']; id: string };
const VOICE = { channel: 'voice' } as const;
/** Aile araması tuşla onaylanır; yaşlıya giden otomatik arama (V-COVERAGE-NONE) düz okunur. */
const needsKey = (row: Pick<Row, 'code'>) => !deliveryFor(row.code).elderVoice;

/** Olay açılalı kaç saat oldu (en az 1): F-WATCH-OFF-4H "saat {hours} saattir takılı değil". */
const hoursSince = (at: Date, now = new Date()) =>
  Math.max(1, Math.round((now.getTime() - new Date(at).getTime()) / 3_600_000));

function pick(r: Row) {
  return {
    dedupeKey: r.dedupeKey,
    code: r.code,
    audience: r.audience,
    urgency: r.urgency,
    protectedPersonId: r.protectedPersonId,
    eventId: r.eventId,
    vars: r.vars,
  };
}
