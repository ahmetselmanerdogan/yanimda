import {
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  type OnModuleDestroy,
  type OnModuleInit,
  Optional,
} from '@nestjs/common';
import { type EventType, type KafkaEnvelope, type SupervisorAlert, TOPICS } from '@yanimda/contracts';
import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { v7 as uuidv7, validate as isUuid } from 'uuid';

import { bus as globalBus, type LocalBus } from '../../common/bus';
import { fail } from '../../common/catalog-error';
import { OutboxBus } from '../../common/outbox';
import { safeError } from '../../common/safe-error';
import { DB, type Db } from '../../db/client';
import { auditLog, protectedPerson, supervisorAlert } from '../../db/schema';
import { loadRulePack, RULES, type RulesProvider, staticRules } from '../event/rules.loader';
import { raiseAlert, resolveAlerts } from './alert-writer';
import { ONLINE_WINDOW_SEC, respondingOperator, unclaimedEvent, unresponsiveSince } from './operators';
import { claimSlaSec } from './sla';

/** Müsait operatör bu kadar süre sıfırsa O-NO-OPERATOR (sayfa yenileme, kısa ağ kopması uyarı üretmesin). */
const NO_OPERATOR_SEC = 30;
/** EventService.revokeAssignment'ın geçiş notu: cevapsız teklifle dönüş yeni bir kuyruk girişi sayılmaz. */
const OFFER_MISSED_NOTE = 'atama cevapsız';

/**
 * Kalıcı amir uyarıları (gece karar listesi 2).
 *  - Her `supervisor.alert` çekirdek şeritten `event.supervisor_alert`'e yazılır (tekrar teslim tekilleştirilir:
 *    yükteki `dedupeKey` ya da outbox zarf kimliği). Amir "gördüm" der (kim/ne zaman; audit `supervisor.alert_acked`).
 *  - Kalıcı uyarı (T-104, `persistent`): "Gördüm" yalnız kimin gördüğünü yazar; açık listeden koşul bitince çıkar.
 *  - Tarama (`ALERT_SWEEP_MS`, 5 sn): üstlenme hedefi (O-QUEUE-UNCLAIMED), operatör yükü (O-OPERATOR-OVERLOAD), müsait
 *    operatör (O-NO-OPERATOR).
 */
export interface AlertView {
  id: string;
  code: string;
  /** Olay kimliği; olaya bağlı olmayan uyarıda (O-NO-OPERATOR, ortak cihaz uyarısı) null. */
  eventId: string | null;
  eventType: string;
  operatorId: string | null;
  /** 0043: olayı olmayan alarm uyarısında aranacak kişi (O-ALARM-NO-EVENT). */
  protectedPersonId: string | null;
  /** `protectedPersonId`'nin görünen adı; yalnız amirin listesinde (canlı yayın ve web push ad taşımaz). */
  personName: string | null;
  at: string;
  ackedAt: string | null;
  ackedBy: string | null;
  /** true: "Gördüm" kapatmaz, koşul bitince `resolvedAt` dolar. */
  persistent: boolean;
  resolvedAt: string | null;
  /** O-PAYMENT-REVIEW'da bakılacak kayıt: `subscription:<id>` ya da `payment:<sağlayıcı>:<olay>`; diğerlerinde null. */
  paymentRef: string | null;
}
type Rows<T> = { rows: T[] };
type AlertRow = typeof supervisorAlert.$inferSelect;

@Injectable()
export class AlertsService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('Alerts');
  private unsub?: () => void;
  private timer?: NodeJS.Timeout;

  private readonly rules: RulesProvider;

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(OutboxBus) private readonly outbox: OutboxBus,
    @Optional() @Inject(RULES) rules?: RulesProvider,
  ) {
    this.rules = rules ?? staticRules(loadRulePack());
  }

  onModuleInit() {
    this.subscribe();
    const every = Number(process.env.ALERT_SWEEP_MS ?? 5_000);
    if (every > 0) {
      const warn = (e: unknown) => this.log.warn(`Tarama: ${safeError(e)}`);
      this.timer = setInterval(() => {
        void this.sweep().catch(warn);
        void this.sweepOperators().catch(warn);
      }, every);
      this.timer.unref();
    }
  }
  onModuleDestroy() {
    this.unsub?.();
    if (this.timer) clearInterval(this.timer);
  }

  /** Çekirdek şerit: uyarı kaybolmasın (yazma hatasında outbox yeniden dener). Testler için ayrı bus. */
  subscribe(bus: LocalBus = globalBus) {
    this.unsub?.();
    this.unsub = bus.subscribe<SupervisorAlert & { dedupeKey?: string }>(TOPICS.supervisorAlert, (e) => this.record(e));
  }

  async record(e: KafkaEnvelope<SupervisorAlert & { dedupeKey?: string }>): Promise<void> {
    const a = e.payload;
    await this.db
      .insert(supervisorAlert)
      .values({
        id: uuidv7(),
        dedupeKey: a.dedupeKey ?? e.eventId,
        code: a.code,
        eventId: a.eventId,
        eventType: a.eventType,
        operatorId: a.operatorId ?? null,
        persistent: a.persistent ?? false,
        protectedPersonId: a.protectedPersonId ?? null,
        at: new Date(a.at),
      })
      .onConflictDoNothing();
  }

  /**
   * Önceliğinin üstlenme hedefini aşan üstlenilmemiş olay (kuyrukta ya da kabul edilmemiş teklifte) → kuyruğa her
   * girişte tek O-QUEUE-UNCLAIMED; cevapsız teklifle dönüş yeni giriş değildir (20 sn'de bir uyarı olmasın). Süre
   * max(kuyruğa İLK giriş, escalated_at)'ten sayılır (T-104 E1; M-20): kilit düşmesi ya da cevapsız teklifle dönen
   * olay hedefini zaten aşmıştır, uyarı beklemeden gelir. Tekilleştirme anahtarı son girişi taşır.
   */
  async sweep(now = new Date()): Promise<number> {
    const rows = (
      (await this.db.execute(sql`
        SELECT e.id::text AS id, e.type, e.priority, coalesce(e.escalated_at, e.created_at) AS since,
               greatest(min(t.at), e.escalated_at) AS queued, greatest(max(t.at) FILTER (WHERE t.note IS DISTINCT FROM ${OFFER_MISSED_NOTE}), e.escalated_at) AS entered
        FROM event.event e
        LEFT JOIN event.transition t ON t.event_id = e.id AND t.to_state = 'OPERATOR_QUEUE'
        WHERE ${unclaimedEvent(now)} AND NOT e.is_test
        GROUP BY e.id`)) as unknown as Rows<{
        id: string;
        type: string;
        priority: number;
        since: Date | string;
        queued: Date | string | null;
        entered: Date | string | null;
      }>
    ).rows;
    let n = 0;
    for (const r of rows) {
      const queued = new Date(r.queued ?? r.since);
      if (now.getTime() - queued.getTime() < claimSlaSec(r.priority) * 1000) continue;
      const alert = {
        dedupeKey: `unclaimed:${r.id}:${new Date(r.entered ?? r.since).toISOString()}`,
        code: 'O-QUEUE-UNCLAIMED',
        eventId: r.id,
        eventType: r.type as EventType,
      };
      if (await raiseAlert(this.db, this.outbox, alert, now)) n++;
    }
    n += await this.sweepOverload(now);
    if (n) this.outbox.notifyCommitted();
    return n;
  }

  /**
   * operasyon-10: operatör `ladder.maxOpenPerOperator` (2) üstünde açık P1/P2 taşıyor → O-OPERATOR-OVERLOAD, sınırı
   * aşan olay başına bir. Üstlenme reddedilmez: sahipsiz acil olay, yüklü operatörden kötüdür.
   */
  private async sweepOverload(now: Date): Promise<number> {
    // api-cihaz `LadderParams`'a alanı ekleyene kadar ham paketten okunur.
    const max = (this.rules.current().ladder as { maxOpenPerOperator?: number } | undefined)?.maxOpenPerOperator ?? 2;
    const rows = (
      (await this.db.execute(sql`
        SELECT operator_id, count(*)::int AS n,
               (array_agg(id::text ORDER BY claimed DESC NULLS LAST, id DESC))[1] AS id,
               (array_agg(type ORDER BY claimed DESC NULLS LAST, id DESC))[1] AS type
        FROM (SELECT e.id, e.type, e.operator_id,
                     (SELECT max(t.at) FROM event.transition t
                      WHERE t.event_id = e.id AND t.to_state = 'OPERATOR_ASSIGNED') AS claimed
              FROM event.event e
              WHERE e.operator_id IS NOT NULL AND NOT e.is_test AND e.priority <= 2
                AND e.state IN ('OPERATOR_ASSIGNED', 'CONTACT_CHAIN', 'CONFIRMED_OK', 'CONFIRMED_EMERGENCY', 'DISPATCH')) x
        GROUP BY operator_id HAVING count(*) > ${max}`)) as unknown as Rows<{
        operator_id: string;
        n: number;
        id: string;
        type: string;
      }>
    ).rows;
    let n = 0;
    for (const r of rows) {
      const alert = {
        dedupeKey: `O-OPERATOR-OVERLOAD:${r.operator_id}:${r.id}`,
        code: 'O-OPERATOR-OVERLOAD',
        eventId: r.id,
        eventType: r.type as EventType,
        operatorId: r.operator_id,
      };
      if (await raiseAlert(this.db, this.outbox, alert, now)) n++;
    }
    return n;
  }

  /**
   * sistem-8 / operasyon-8: müsait (AVAILABLE, bağlı, tekliflere yanıt veren) operatör `NO_OPERATOR_SEC` (30 sn) boyunca sıfırsa kalıcı
   * O-NO-OPERATOR; biri müsait olunca kapanır. "Ne zamandır" durum satırlarından hesaplanır (son müsait operatörün
   * molaya çıktığı, bağlantısının düştüğü ya da ikinci teklifi kaçırdığı an): birden çok API sunucusu ve yeniden başlatma aynı anı bulur.
   */
  async sweepOperators(now = new Date()): Promise<number> {
    const [r] = (
      (await this.db.execute(sql`
        SELECT count(*) FILTER (WHERE ${respondingOperator(now)})::int AS available,
               max(least(CASE WHEN o.status <> 'AVAILABLE' THEN o.status_at END,
                         o.last_seen_at + ${ONLINE_WINDOW_SEC} * interval '1 second', ${unresponsiveSince})) AS since,
               EXISTS (SELECT 1 FROM event.supervisor_alert a WHERE a.code = 'O-NO-OPERATOR' AND a.persistent
                       AND a.resolved_at IS NULL) AS open
        FROM identity.operator o WHERE o.kind = 'OPERATOR'`)) as unknown as Rows<{
        available: number;
        since: Date | string | null;
        open: boolean;
      }>
    ).rows;
    if (!r) return 0;
    if (r.available > 0) {
      if (r.open) await resolveAlerts(this.db, ['O-NO-OPERATOR'], [], now);
      return 0;
    }
    // Açık uyarı varken yenisi yok (son operatör moladan çevrim dışına geçse de kesinti aynı kesintidir).
    if (r.open) return 0;
    const since = r.since ? new Date(r.since) : null;
    if (since && now.getTime() - since.getTime() < NO_OPERATOR_SEC * 1000) return 0;
    const raised = await raiseAlert(
      this.db,
      this.outbox,
      {
        dedupeKey: `O-NO-OPERATOR:${since?.toISOString() ?? 'none'}`,
        code: 'O-NO-OPERATOR',
        eventId: null,
        eventType: 'SYSTEM',
        persistent: true,
      },
      now,
    );
    if (raised) this.outbox.notifyCommitted();
    return raised ? 1 : 0;
  }

  async list(opts: { open?: boolean; limit?: number } = {}): Promise<AlertView[]> {
    const rows = await this.db
      .select()
      .from(supervisorAlert)
      .where(
        opts.open
          ? sql`CASE WHEN ${supervisorAlert.persistent} THEN ${supervisorAlert.resolvedAt} IS NULL
                     ELSE ${supervisorAlert.ackedAt} IS NULL END`
          : undefined,
      )
      .orderBy(desc(supervisorAlert.at))
      .limit(Math.min(opts.limit ?? 200, 1000));
    const names = await this.names(rows);
    return rows.map((r) => toView(r, names));
  }

  /** "Gördüm" (amir/yönetici): kim, ne zaman; audit. Zaten görülmüşse 409. */
  async ack(id: string, by: string, now = new Date()): Promise<AlertView> {
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw fail(NotFoundException, 'O-ERR-ALERT-NOT-FOUND');
    const done = await this.db.transaction(async (tx) => {
      const [r] = await tx
        .update(supervisorAlert)
        .set({ ackedAt: now, ackedBy: by })
        .where(and(eq(supervisorAlert.id, id), isNull(supervisorAlert.ackedAt)))
        .returning();
      if (!r) return null;
      await tx.insert(auditLog).values({
        actorKind: 'OPERATOR',
        actorId: by,
        action: 'supervisor.alert_acked',
        entityType: 'alert',
        entityId: id,
        data: { code: r.code, eventId: r.eventId },
      });
      return r;
    });
    if (!done) {
      const [exists] = await this.db
        .select({ id: supervisorAlert.id })
        .from(supervisorAlert)
        .where(eq(supervisorAlert.id, id));
      throw exists ? fail(ConflictException, 'O-ERR-ALERT-ACKED') : fail(NotFoundException, 'O-ERR-ALERT-NOT-FOUND');
    }
    return toView(done, await this.names([done]));
  }

  private async names(rows: AlertRow[]): Promise<Map<string, string>> {
    const ids = [...new Set(rows.flatMap((r) => (r.protectedPersonId ? [r.protectedPersonId] : [])))].filter((x) =>
      isUuid(x),
    );
    if (!ids.length) return new Map();
    const found = await this.db
      .select({ id: protectedPerson.id, name: protectedPerson.displayName })
      .from(protectedPerson)
      .where(inArray(protectedPerson.id, ids));
    return new Map(found.map((p) => [p.id, p.name]));
  }
}

const toView = (r: AlertRow, names: Map<string, string>): AlertView => ({
  id: r.id,
  code: r.code,
  // Konsol bunu "Olayı aç" bağlantısında kullanır: olay olmayan kimlik (`partner:<kod>`) verilmez.
  eventId: r.eventId && isUuid(r.eventId) ? r.eventId : null,
  eventType: r.eventType,
  operatorId: r.operatorId,
  protectedPersonId: r.protectedPersonId,
  personName: names.get(r.protectedPersonId ?? '') ?? null,
  at: r.at.toISOString(),
  ackedAt: r.ackedAt?.toISOString() ?? null,
  ackedBy: r.ackedBy,
  persistent: r.persistent,
  resolvedAt: r.resolvedAt?.toISOString() ?? null,
  paymentRef: r.code === 'O-PAYMENT-REVIEW' ? r.eventId : null,
});
