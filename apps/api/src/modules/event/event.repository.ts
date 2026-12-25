import { Inject, Injectable } from '@nestjs/common';
import type { EventState, EventType, Signal } from '@yanimda/contracts';
import { and, arrayContains, asc, desc, eq, gt, inArray, isNull, lt, ne, or, sql } from 'drizzle-orm';
import { validate as isUuid } from 'uuid';

import { DB, type Db, type Tx } from '../../db/client';
import {
  assignment,
  auditLog,
  coverageState,
  event,
  type EventNote,
  supervisorAlert,
  transition,
} from '../../db/schema';
import type { DeviceFact } from './coverage';

export type ActorKind = 'SYSTEM' | 'USER' | 'OPERATOR';

export interface TransitionRecord {
  id: string;
  from?: EventState;
  to: EventState;
  actorKind: ActorKind;
  actorId?: string;
  at: string;
  note?: string;
}

export interface EventRecord {
  id: string;
  protectedPersonId: string;
  type: EventType;
  priority: number;
  state: EventState;
  createdAt: string;
  devicePromptUntil?: string;
  escalatedAt?: string;
  operatorId?: string;
  confirmedOutcome?: string;
  closedAt?: string;
  closeReason?: string;
  location?: Signal['location'];
  sourceSignalIds: string[];
  isTest: boolean;
  /** D-04 operatör kilidi bitişi (T-021). */
  lockUntil?: string;
  /** T-088 (docs/07 S3.3, S8.2): olayı bildiren farklı cihazlar (ilk eleman alarmı açan). */
  sourceDeviceIds: string[];
  /** İki farklı cihaz pencere içinde düşme bildirdi. */
  corroboratedAt?: string;
  /** Cihaz sorusunu "iyiyim" ile kapatan cihaz. */
  cancelledByDeviceId?: string;
  /** T-092 (S6.4): P2 değer kombinasyonu aynı öncelikte kuyruğun başına. */
  headOfQueue?: boolean;
  /** 0043: alarmın cihazda verildiği an; bilinmiyorsa null (tarama, arama, elle açılan olay). */
  signalAt: string | null;
  /** 0043: operatöre gösterilecek sistem notları (katalog kodu + an). */
  notes: EventNote[];
  /** 0050: olaya düşen alarm sayısı (aynı alarmın devamı sayılmaz; alarm olmayan olayda 0). */
  alarmCount: number;
  /** 0050: son alarm eklendiğinde `sourceSignalIds` uzunluğu; konsol daha azını gördüyse o alarmı görmemiştir. */
  lastAlarmSource: number;
  /** 0045: acil bildirim ailede kimseye ulaşmadı; sonradan ulaşırsa null. Bildirim modülü yazar (`toRow`'da yok). */
  familyUnreachableAt?: string | null;
  transitions: TransitionRecord[];
}

type Q = Db | Tx;

/** E-02 kuyruk satırı (T-022). Kişi bilgisi profile.protected_person'dan (yoksa null). */
export interface QueueItem {
  eventId: string;
  type: EventType;
  priority: number;
  state: EventState;
  createdAt: string;
  escalatedAt: string | null;
  lockedBy: string | null;
  lockUntil: string | null;
  isTest: boolean;
  /** T-092: aynı öncelikte önce (P2 değer kombinasyonu). */
  headOfQueue: boolean;
  /** 0039: otomatik atama teklifi `lockedBy`'ın kabulünü bekliyor; bu ana kadar açmazsa olay kuyruğa döner. */
  offerUntil: string | null;
  /** 0043: alarmın cihazda verildiği an (createdAt'ten belirgin eskiyse alarm geç ulaşmıştır). */
  signalAt: string | null;
  /** Acil bildirim ailede kimseye ulaşmadı (O-NOTE-FAMILY-UNREACHABLE); sonradan ulaşırsa null. */
  familyUnreachableAt: string | null;
  /** 0050: ilk alarmdan sonra kaç kez daha alarm geldi (yeniden basış, ikinci düşme). */
  repeatCount: number;
  /** Acil teyidi verildi (kuyruğa dönse de sürer): 112 aranmadıysa önce o. EventService kuralının aynısı. */
  emergencyConfirmed: boolean;
  person: { displayName: string; age: number | null } | null;
}

/** Kuyrukta görünen durumlar: bekleyen + operatördekiler (kilitli). */
export const QUEUE_STATES: EventState[] = [
  'OPERATOR_QUEUE',
  'OPERATOR_ASSIGNED',
  'CONTACT_CHAIN',
  'CONFIRMED_OK',
  'CONFIRMED_EMERGENCY',
  'DISPATCH',
];

/** Bundan küçük fark ağ gecikmesidir, saat hatası değil. */
const CLOCK_JITTER_MS = 2 * 60_000;
/** Saat sapması için okunan en çok geçmiş satır (5 dk'da bir kalp atışıyla iki haftadan uzun). */
const CLOCK_HISTORY_ROWS = 5000;

/**
 * Alım anına göre son 20 dakikanın her birinde alım anı ile cihaz saati arasındaki en küçük fark (ms). Kişi + zaman
 * dizininden okunur; 50.000 sinyallik cihaz geçmişinde PGlite'ta 5–30 ms sürer (T-113 ölçümü).
 */
export const clockLagSql = (s: Pick<Signal, 'receivedAt' | 'protectedPersonId' | 'deviceId'>) => sql`
  SELECT min(extract(epoch FROM received_at - time) * 1000)::float8 AS lag FROM (
    SELECT time, received_at FROM signal.signal
    WHERE protected_person_id = ${s.protectedPersonId} AND device_id = ${s.deviceId}
      AND received_at < ${new Date(s.receivedAt ?? Date.now()).toISOString()}::timestamptz
    ORDER BY time DESC LIMIT ${CLOCK_HISTORY_ROWS}) p
  GROUP BY date_trunc('minute', received_at)
  ORDER BY date_trunc('minute', received_at) DESC LIMIT 20`;

/** Takip araması en çok 7 gün sonraya planlanır (MAX_FOLLOW_UP_HOURS); bundan 3 gün geç kalan plan unutulmuştur. */
const FOLLOW_UP_MAX_MS = 7 * 86_400_000;
const FOLLOW_UP_LATE_MS = 3 * 86_400_000;
/** Zamanlayıcının kendi yedeğine tanınan süre. */
const FOLLOW_UP_GRACE_MS = 2 * 60_000;

/**
 * Planlanmış, vadesi geçmiş ve hiç açılmamış takip aramalarının kaynak olayları. Son kapanan olaylardan başlar
 * (event_closed_at_idx, 0051); plan denetim kaydındadır ({hours} ya da {minutes}).
 */
export const overdueFollowUpsSql = (now: Date) => {
  const at = (ms: number) => sql`${new Date(now.getTime() - ms).toISOString()}::timestamptz`;
  return sql`
    SELECT e.id::text AS id FROM event.event e
    CROSS JOIN LATERAL (
      SELECT a.at + make_interval(secs => coalesce((a.data ->> 'hours')::float8 * 3600,
                                                   (a.data ->> 'minutes')::float8 * 60)) AS due
      FROM audit.log a
      WHERE a.entity_type = 'event' AND a.entity_id = e.id::text AND a.action = 'event.follow_up_planned'
      ORDER BY a.id DESC LIMIT 1) p
    WHERE e.state = 'CLOSED' AND NOT e.is_test AND e.closed_at > ${at(FOLLOW_UP_MAX_MS + FOLLOW_UP_LATE_MS)}
      AND p.due < ${at(FOLLOW_UP_GRACE_MS)} AND p.due > ${at(FOLLOW_UP_LATE_MS)}
      AND NOT EXISTS (SELECT 1 FROM event.event f WHERE f.source_signal_ids @> ARRAY['follow-up:' || e.id::text])
    ORDER BY p.due LIMIT 100`;
};

interface QueueRow {
  id: string;
  type: string;
  priority: number;
  state: string;
  created_at: Date | string;
  escalated_at: Date | string | null;
  operator_id: string | null;
  lock_until: Date | string | null;
  is_test: boolean;
  head_of_queue: boolean;
  offer_until: Date | string | null;
  signal_at?: Date | string | null;
  family_unreachable_at?: Date | string | null;
  alarm_count?: number;
  emergency_confirmed?: boolean;
  display_name: string | null;
  birth_year: number | null;
  total?: number;
}
const isoOrNull = (d: Date | string | null) => (d === null ? null : new Date(d).toISOString());

function toQueueItem(r: QueueRow, now: Date): QueueItem {
  return {
    eventId: r.id,
    type: r.type as EventType,
    priority: r.priority,
    state: r.state as EventState,
    createdAt: new Date(r.created_at).toISOString(),
    escalatedAt: isoOrNull(r.escalated_at),
    lockedBy: r.operator_id,
    lockUntil: isoOrNull(r.lock_until),
    isTest: r.is_test,
    headOfQueue: !!r.head_of_queue,
    offerUntil: isoOrNull(r.offer_until ?? null),
    signalAt: isoOrNull(r.signal_at ?? null),
    familyUnreachableAt: isoOrNull(r.family_unreachable_at ?? null),
    repeatCount: Math.max(0, (r.alarm_count ?? 0) - 1),
    emergencyConfirmed: r.emergency_confirmed === true,
    person:
      r.display_name === null
        ? null
        : { displayName: r.display_name, age: r.birth_year ? now.getUTCFullYear() - r.birth_year : null },
  };
}

type EventRow = typeof event.$inferSelect;

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : undefined);
const date = (s: string | undefined) => (s ? new Date(s) : null);

function toRecord(r: EventRow, transitions: TransitionRecord[] = []): EventRecord {
  return {
    id: r.id,
    protectedPersonId: r.protectedPersonId,
    type: r.type as EventType,
    priority: r.priority,
    state: r.state as EventState,
    createdAt: r.createdAt.toISOString(),
    devicePromptUntil: iso(r.devicePromptUntil),
    escalatedAt: iso(r.escalatedAt),
    operatorId: r.operatorId ?? undefined,
    confirmedOutcome: r.confirmedOutcome ?? undefined,
    closedAt: iso(r.closedAt),
    closeReason: r.closeReason ?? undefined,
    location: (r.location as Signal['location']) ?? undefined,
    sourceSignalIds: r.sourceSignalIds,
    isTest: r.isTest,
    lockUntil: iso(r.lockUntil),
    sourceDeviceIds: r.sourceDeviceIds,
    corroboratedAt: iso(r.corroboratedAt),
    cancelledByDeviceId: r.cancelledByDeviceId ?? undefined,
    ...(r.headOfQueue ? { headOfQueue: true } : {}),
    signalAt: r.signalAt?.toISOString() ?? null,
    notes: r.notes,
    alarmCount: r.alarmCount,
    lastAlarmSource: r.lastAlarmSource,
    familyUnreachableAt: r.familyUnreachableAt?.toISOString() ?? null,
    transitions,
  };
}

function toRow(e: EventRecord) {
  return {
    protectedPersonId: e.protectedPersonId,
    type: e.type,
    priority: e.priority,
    state: e.state,
    createdAt: new Date(e.createdAt),
    devicePromptUntil: date(e.devicePromptUntil),
    escalatedAt: date(e.escalatedAt),
    operatorId: e.operatorId ?? null,
    confirmedOutcome: e.confirmedOutcome ?? null,
    closedAt: date(e.closedAt),
    closeReason: e.closeReason ?? null,
    location: e.location ?? null,
    sourceSignalIds: e.sourceSignalIds,
    isTest: e.isTest,
    lockUntil: date(e.lockUntil),
    sourceDeviceIds: e.sourceDeviceIds,
    corroboratedAt: date(e.corroboratedAt),
    cancelledByDeviceId: e.cancelledByDeviceId ?? null,
    headOfQueue: e.headOfQueue ?? false,
    signalAt: e.signalAt ? new Date(e.signalAt) : null,
    notes: e.notes,
    alarmCount: e.alarmCount,
    lastAlarmSource: e.lastAlarmSource,
  };
}

/** event.event / event.transition / audit.log erişimi (event modülünün kendi tabloları). */
@Injectable()
export class EventRepository {
  constructor(@Inject(DB) private readonly db: Db) {}

  private async transitions(q: Q, eventId: string): Promise<TransitionRecord[]> {
    const rows = await q.select().from(transition).where(eq(transition.eventId, eventId)).orderBy(asc(transition.seq));
    return rows.map((t) => ({
      id: t.id,
      from: (t.fromState as EventState) ?? undefined,
      to: t.toState as EventState,
      actorKind: t.actorKind as ActorKind,
      actorId: t.actorId ?? undefined,
      at: t.at.toISOString(),
      note: t.note ?? undefined,
    }));
  }

  /** Olayı satır kilidiyle yükler (transaction içinde). */
  async findForUpdate(tx: Tx, id: string): Promise<EventRecord | null> {
    if (!isUuid(id)) return null;
    const [r] = await tx.select().from(event).where(eq(event.id, id)).for('update');
    return r ? toRecord(r, await this.transitions(tx, id)) : null;
  }

  /** Kişinin açık olayı (state <> CLOSED), satır kilidiyle. Kişi başına en fazla bir tane (tekil indeks). */
  async findOpenForUpdate(tx: Tx, protectedPersonId: string): Promise<EventRecord | null> {
    const [r] = await tx
      .select()
      .from(event)
      .where(and(eq(event.protectedPersonId, protectedPersonId), ne(event.state, 'CLOSED')))
      .for('update');
    return r ? toRecord(r, await this.transitions(tx, r.id)) : null;
  }

  /** Bu kaynak (sinyal anahtarı / follow-up:<id>) kişinin bir olayına zaten bağlandı mı? Anahtar kişiye göredir (H13). */
  async hasSource(q: Q, sourceId: string, personId: string): Promise<boolean> {
    const [r] = await q
      .select({ id: event.id })
      .from(event)
      .where(and(arrayContains(event.sourceSignalIds, [sourceId]), eq(event.protectedPersonId, personId)))
      .limit(1);
    return !!r;
  }

  async appendSource(tx: Tx, eventId: string, sourceId: string): Promise<void> {
    await tx
      .update(event)
      .set({ sourceSignalIds: sql`array_append(${event.sourceSignalIds}, ${sourceId})` })
      .where(eq(event.id, eventId));
  }

  async insert(tx: Tx, e: EventRecord): Promise<void> {
    await tx.insert(event).values({ id: e.id, ...toRow(e) });
  }

  async update(tx: Tx, e: EventRecord): Promise<void> {
    await tx.update(event).set(toRow(e)).where(eq(event.id, e.id));
  }

  /** Geçişler + her geçiş için audit.log satırı (aynı transaction). */
  async insertTransitions(tx: Tx, eventId: string, ts: TransitionRecord[]): Promise<void> {
    if (!ts.length) return;
    await tx.insert(transition).values(
      ts.map((t) => ({
        id: t.id,
        eventId,
        fromState: t.from ?? null,
        toState: t.to,
        actorKind: t.actorKind,
        actorId: t.actorId ?? null,
        at: new Date(t.at),
        note: t.note ?? null,
      })),
    );
    await tx.insert(auditLog).values(
      ts.map((t) => ({
        at: new Date(t.at),
        actorKind: t.actorKind,
        actorId: t.actorId ?? null,
        action: 'event.transition',
        entityType: 'event',
        entityId: eventId,
        // Serbest not (ad, telefon, sağlık bilgisi içerebilir) yalnız event.transition'da kalır: o kayıt saklama
        // kararıyla anonimleştirilebilir, audit.log append-only'dir (docs/security/saklama.md). Burada yalnız varlığı.
        data: { from: t.from ?? null, to: t.to, noted: Boolean(t.note) },
      })),
    );
  }

  async get(id: string, q: Q = this.db): Promise<EventRecord | null> {
    if (!isUuid(id)) return null;
    const [r] = await q.select().from(event).where(eq(event.id, id));
    return r ? toRecord(r, await this.transitions(q, id)) : null;
  }

  /** Operatör kuyruğu: öncelik → yaş (E-02). Geçişler dahil değildir. */
  async queue(): Promise<EventRecord[]> {
    const rows = await this.db
      .select()
      .from(event)
      .where(inArray(event.state, QUEUE_STATES))
      .orderBy(asc(event.priority), desc(event.headOfQueue), asc(event.createdAt));
    return rows.map((r) => toRecord(r));
  }

  private queueSql(where: ReturnType<typeof sql>, page?: { limit: number; offset: number }) {
    return sql`
      SELECT e.id::text AS id, e.type, e.priority, e.state, e.created_at, e.escalated_at, e.operator_id, e.lock_until,
             e.is_test, e.head_of_queue, e.signal_at, e.family_unreachable_at, e.alarm_count, p.display_name,
             p.birth_year,
             count(*) OVER ()::int AS total,
             EXISTS (SELECT 1 FROM event.transition t WHERE t.event_id = e.id AND t.to_state = 'CONFIRMED_EMERGENCY')
               AS emergency_confirmed,
             (SELECT a.expires_at FROM event.assignment a WHERE a.event_id = e.id AND a.outcome IS NULL
              ORDER BY a.id DESC LIMIT 1) AS offer_until
      FROM ${event} e
      LEFT JOIN profile.protected_person p ON p.id::text = e.protected_person_id
      WHERE ${where}
      ORDER BY e.priority ASC, e.head_of_queue DESC, e.created_at ASC, e.id ASC
      ${page ? sql`LIMIT ${page.limit} OFFSET ${page.offset}` : sql``}`;
  }

  /** T-022 sayfalı kuyruk: öncelik → yaş; operatördeki olaylar `lockedBy` ile. */
  async queuePage(
    page: { limit: number; offset: number },
    now = new Date(),
  ): Promise<{ items: QueueItem[]; total: number }> {
    const states = sql.join(
      QUEUE_STATES.map((s) => sql`${s}`),
      sql`, `,
    );
    const r = (await this.db.execute(this.queueSql(sql`e.state IN (${states})`, page))) as unknown as {
      rows: QueueRow[];
    };
    // Sona gelmiş sayfada satır yok: toplam ayrıca sayılır (0 dönerse konsol kuyruğu boş sanar).
    const total =
      r.rows[0]?.total ?? (page.offset > 0 ? await this.db.$count(event, inArray(event.state, QUEUE_STATES)) : 0);
    return { items: r.rows.map((x) => toQueueItem(x, now)), total };
  }

  /** Tek olayın kuyruk satırı; kuyrukta değilse null (WS yayını için). */
  async queueItem(id: string, now = new Date()): Promise<QueueItem | null> {
    if (!isUuid(id)) return null;
    const r = (await this.db.execute(this.queueSql(sql`e.id = ${id}::uuid`))) as unknown as { rows: QueueRow[] };
    const row = r.rows[0];
    return row && QUEUE_STATES.includes(row.state as EventState) ? toQueueItem(row, now) : null;
  }

  async all(): Promise<EventRecord[]> {
    const rows = await this.db.select().from(event).orderBy(asc(event.createdAt));
    return rows.map((r) => toRecord(r));
  }

  /** 0039: bu operatöre verilmiş, kararı bekleyen otomatik atama teklifi kabul edildi. */
  async acceptAssignment(tx: Tx, eventId: string, operatorId: string, now: Date): Promise<boolean> {
    const r = await tx
      .update(assignment)
      .set({ outcome: 'ACCEPTED', decidedAt: now })
      .where(and(eq(assignment.eventId, eventId), eq(assignment.operatorId, operatorId), isNull(assignment.outcome)))
      .returning({ id: assignment.id });
    return r.length > 0;
  }

  /** Olayın kabul edilmemiş teklifini geri çeker. */
  async withdrawAssignment(tx: Tx, eventId: string, now: Date): Promise<boolean> {
    const r = await tx
      .update(assignment)
      .set({ outcome: 'SUPERSEDED', decidedAt: now })
      .where(and(eq(assignment.eventId, eventId), isNull(assignment.outcome)))
      .returning({ id: assignment.id });
    return r.length > 0;
  }

  /**
   * Olay `operatorId`'ye teklif edilmiş ama kimse sahiplenmemiş: teklifin süresi dolmuş ya da aynı operatör bu olayın
   * önceki teklifini (son kabulden sonra) kaçırmış ve olay ona yinelenmiş. İlk teklifin süresi içinde false.
   */
  async offerIgnored(tx: Tx, eventId: string, operatorId: string | undefined, now: Date): Promise<boolean> {
    if (!operatorId) return false;
    const r = (await tx.execute(sql`
      SELECT EXISTS (
        SELECT 1 FROM event.assignment a
        WHERE a.event_id = ${eventId}::uuid AND a.operator_id = ${operatorId} AND a.outcome IS NULL
          AND (a.expires_at <= ${now.toISOString()}::timestamptz
               OR EXISTS (SELECT 1 FROM event.assignment m
                          WHERE m.event_id = a.event_id AND m.operator_id = a.operator_id AND m.outcome = 'MISSED'
                            AND m.id > coalesce((SELECT max(k.id) FROM event.assignment k
                                                 WHERE k.event_id = a.event_id AND k.outcome = 'ACCEPTED'), 0)))
      ) AS ignored`)) as unknown as { rows: { ignored: boolean }[] };
    return r.rows[0]?.ignored === true;
  }

  async insertAudit(
    tx: Tx,
    a: { actorKind: ActorKind; actorId?: string; action: string; entityId: string; data?: unknown },
  ): Promise<void> {
    await tx.insert(auditLog).values({
      actorKind: a.actorKind,
      actorId: a.actorId ?? null,
      action: a.action,
      entityType: 'event',
      entityId: a.entityId,
      data: a.data ?? null,
    });
  }

  /** Operatör kilidi `now`'dan önce dolmuş olaylar (T-021). */
  async expiredLockIds(now: Date): Promise<string[]> {
    const rows = await this.db.select({ id: event.id }).from(event).where(lt(event.lockUntil, now));
    return rows.map((r) => r.id);
  }

  /**
   * T-102: teyitli / 112 yolundaki olay sahipsiz: kilidi yok ya da `now`'dan önce dolmuş. Test olayı hariç.
   */
  async unattendedIds(state: 'CONFIRMED_EMERGENCY' | 'DISPATCH' | 'CONFIRMED_OK', now: Date): Promise<string[]> {
    const rows = await this.db
      .select({ id: event.id })
      .from(event)
      .where(
        and(eq(event.state, state), eq(event.isTest, false), or(isNull(event.lockUntil), lt(event.lockUntil, now))),
      );
    return rows.map((r) => r.id);
  }

  /** Kişinin son kaydedilen cihaz olguları (kapsama hesabı çalışmadığında karar bunlarla verilir). */
  async lastDeviceFacts(protectedPersonId: string): Promise<Record<string, DeviceFact>> {
    const [r] = await this.db
      .select({ devices: coverageState.devices })
      .from(coverageState)
      .where(eq(coverageState.protectedPersonId, protectedPersonId));
    return (r?.devices as Record<string, DeviceFact> | undefined) ?? {};
  }

  /**
   * Cihaz saatinin sunucudan geriliği (ms; ileride eksi), bilinmiyorsa null. Bu sinyalden önce veri alınan son 20
   * dakikanın her birinde alım anı ile cihaz saati arasındaki en küçük farka bakılır. Biri sıfıra yakınsa saat
   * doğrudur (gerisi tamponda beklemiştir). Hepsi gecikmişse bu, saat hatası da tampon da olabilir: yalnız en az üç ayrı
   * dakikada aynı kalan fark saat hatası sayılır; tek seferde ya da azalarak boşalan tampon sayılmaz.
   */
  async clockLagMs(s: Signal): Promise<number | null> {
    const r = (await this.db.execute(clockLagSql(s))) as unknown as { rows: { lag: number }[] };
    if (!r.rows.length) return null;
    const lags = r.rows.map((x) => Number(x.lag));
    const least = Math.min(...lags);
    if (least <= CLOCK_JITTER_MS) return least;
    return lags.filter((l) => l <= least + CLOCK_JITTER_MS).length >= 3 ? least : null;
  }

  /** Olayın kaynaklarından bu cihazın verdiği alarmlar (`at`: cihaz saati, ms). Cihazın cevapsız sorusu alarm değildir. */
  async alarmsOfDevice(
    tx: Tx,
    sourceIds: string[],
    deviceId: string,
  ): Promise<{ key: string; kind: string; at: number }[]> {
    const r = (await tx.execute(sql`
      SELECT idempotency_key AS key, kind, extract(epoch FROM time)::float8 * 1000 AS at FROM signal.signal
      WHERE device_id = ${deviceId} AND kind IN ('SOS', 'FALL', 'INACTIVITY')
        AND payload->>'unconfirmed' IS DISTINCT FROM 'true' AND payload->>'unanswered' IS DISTINCT FROM 'true'
        AND idempotency_key IN (${sql.join(
          sourceIds.map((k) => sql`${k}`),
          sql`, `,
        )})`)) as unknown as { rows: { key: string; kind: string; at: number }[] };
    return r.rows.map((x) => ({ ...x, at: Math.round(Number(x.at)) }));
  }

  /** Olay için bu kodla `since`'ten beri amir uyarısı yazıldı mı. */
  async alertedSince(tx: Tx, eventId: string, code: string, since: Date): Promise<boolean> {
    const [r] = await tx
      .select({ id: supervisorAlert.id })
      .from(supervisorAlert)
      .where(and(eq(supervisorAlert.eventId, eventId), eq(supervisorAlert.code, code), gt(supervisorAlert.at, since)))
      .limit(1);
    return !!r;
  }

  /** Bu kaynağın kişide bağlı olduğu olay (en yenisi). Anahtar kişiye göredir (H13). */
  async idBySource(sourceId: string, personId: string): Promise<string | null> {
    const [r] = await this.db
      .select({ id: event.id })
      .from(event)
      .where(and(arrayContains(event.sourceSignalIds, [sourceId]), eq(event.protectedPersonId, personId)))
      .orderBy(desc(event.createdAt))
      .limit(1);
    return r?.id ?? null;
  }

  /**
   * T-102 kapanış denetimi: kişinin kendisiyle konuşuldu mu? Zincirde kişinin saatine / telefonuna adım REACHED,
   * kişinin yanında olduğu teyit edilen yakının "iyi" cevabı (T-105 withPerson), operatörün cihaz sorusuna "iyiyim"
   * cevabı ya da kişinin bu olaya bağlı, cevaplanmış gelen araması. Eşleşmemiş arayan (rolü boş) kişinin kendisi
   * sayılmaz: komşusu da olabilir. Olay görünümündeki `personReached` de budur.
   */
  async reachedPerson(tx: Q, eventId: string): Promise<boolean> {
    const r = (await tx.execute(sql`
      SELECT EXISTS (SELECT 1 FROM chain.chain_step s JOIN chain.chain_run r ON r.id = s.run_id
                     WHERE r.event_id = ${eventId}::uuid AND s.result = 'REACHED'
                       AND (s.target IN ('WATCH', 'ELDER_PHONE', 'VOICE_DEVICE')
                            OR (s.with_person IS TRUE AND s.assessment = 'OK')))
          OR EXISTS (SELECT 1 FROM event.device_prompt d WHERE d.event_id = ${eventId}::uuid AND d.answer = 'OK')
          OR EXISTS (SELECT 1 FROM telephony.inbound_call i
                     WHERE i.event_id = ${eventId}::uuid AND i.answered_at IS NOT NULL
                       AND i.caller_role = 'ELDER') AS reached`)) as unknown as {
      rows: { reached: boolean }[];
    };
    return r.rows[0]?.reached === true;
  }

  /** Vadesi geçmiş, açılmamış takip aramalarının kaynak olay kimlikleri. */
  async overdueFollowUps(now: Date): Promise<string[]> {
    const r = (await this.db.execute(overdueFollowUpsSql(now))) as unknown as { rows: { id: string }[] };
    return r.rows.map((x) => x.id);
  }

  /** `before`'dan önce açılmış, hâlâ bekleyen ve hatırlatılmamış "saat çıkarıldı" olayları. */
  async unremindedWatchOff(before: Date): Promise<string[]> {
    const rows = await this.db
      .select({ id: event.id })
      .from(event)
      .where(
        and(
          eq(event.state, 'DEVICE_PROMPT'),
          eq(event.type, 'WATCH_OFF'),
          eq(event.isTest, false),
          lt(event.createdAt, before),
          sql`NOT EXISTS (SELECT 1 FROM audit.log a WHERE a.entity_type = 'event' AND a.entity_id = ${event.id}::text
                          AND a.action = 'event.watch_off_reminded')`,
        ),
      );
    return rows.map((r) => r.id);
  }

  /** Olay için bu denetim eylemi yazılmış mı. */
  async audited(tx: Tx, eventId: string, action: string): Promise<boolean> {
    const [r] = await tx
      .select({ id: auditLog.id })
      .from(auditLog)
      .where(and(eq(auditLog.entityType, 'event'), eq(auditLog.entityId, eventId), eq(auditLog.action, action)))
      .limit(1);
    return !!r;
  }

  /** Cihaz sorusu süresi `before`'dan önce dolmuş, hâlâ DEVICE_PROMPT olan olaylar. */
  async overduePromptIds(before: Date): Promise<string[]> {
    const rows = await this.db
      .select({ id: event.id })
      .from(event)
      .where(and(eq(event.state, 'DEVICE_PROMPT'), lt(event.devicePromptUntil, before)));
    return rows.map((r) => r.id);
  }
}
