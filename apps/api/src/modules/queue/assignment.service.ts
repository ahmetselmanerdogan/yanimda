import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
  Optional,
} from '@nestjs/common';
import type { EventType } from '@yanimda/contracts';
import { and, eq, isNull, sql } from 'drizzle-orm';

import { OutboxBus } from '../../common/outbox';
import { safeError } from '../../common/safe-error';
import { DB, type Db, type Tx } from '../../db/client';
import { assignment, auditLog } from '../../db/schema';
import { EventService } from '../event/event.service';
import { alarmSince, personReachedSql } from '../event/reached.sql';
import { loadRulePack, RULES, type RulesProvider, staticRules } from '../event/rules.loader';
import { availableOperator, openUrgentCount, respondingOperator } from '../metrics/operators';
import { SyntheticService } from '../metrics/synthetic.service';
import { callStalenessFromEnv, liveCallSql } from '../telephony/telephony.service';
import { acceptSecOf, ASSIGNMENT_OPTIONS, type AssignmentOptions, HANDOVER_ACTION } from './assignment.options';
import { alertOrphan, isConfirmed } from './orphan-alert';
import { byDeadline, deadlineOf } from './queue-view';

export { ASSIGNMENT_OPTIONS, type AssignmentOptions } from './assignment.options';

/** Bir turda bakılan en çok kuyruk olayı (öncelik sırasıyla). */
const QUEUE_SCAN = 200;
/** Olayı bırakan operatör, bu süre içinde başka uygun operatör varken aynı olayı geri almaz (sn). */
const HANDOVER_COOLDOWN_SEC = 120;

/**
 * Otomatik atama (0039). Amir bayrağı `auto_assign` açıkken her turda:
 *  1. Süresi dolan teklifler: olay hâlâ o operatörde ve OPERATOR_ASSIGNED ise kuyruğa döner (O-ASSIGN-MISSED). Operatör
 *     yalnız başka müsait operatör varsa molaya alınır (BREAK, status_by 'system'); son operatör müsait kalır ve teklif
 *     yinelenir (sistem-8: hizmet kendini kapatmasın); ikinci kaçırmada müsait sayılmaz → O-NO-OPERATOR. Bayrak kapansa da bekleyen teklifler sonuçlanır.
 *  2. Kuyruk öncelik (P1 önce; P1'ler 112 sınırına kalan süreye göre), kuyruk başı bayrağı ve yaş sırasıyla; her olay
 *     uygun operatörlerin en uzun boşta kalanına. Uygun: OPERATOR, AVAILABLE, konsolu bağlı (son görülme < ONLINE_WINDOW_SEC), elinde yürüttüğü olay
 *     (OPERATOR_ASSIGNED / CONTACT_CHAIN) ve bekleyen teklif yok, aramada değil. Teyitli / 112'deki olayı izleyen
 *     operatör alabilir ama hiç açık olayı olmayan önce gelir.
 * Uygunluk olayın transaction'ında operatör satırı kilitlenerek yeniden doğrulanır: birden çok API sunucusu aynı anda
 * çalışabilir, aynı operatöre iki olay verilmez. Kabul = operatörün olay üzerindeki ilk eylemi (EventService.operate:
 * üstlen, arama, adım sonucu, kapatma). Okumalar ve sistem işlemleri (kişi kartı, 112 metni, kalp atışı, zincirin
 * yeniden planlanması) `accept: false` ile geçer, kabul sayılmaz.
 */
@Injectable()
export class AssignmentService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly log = new Logger('Assignment');
  private readonly rules: RulesProvider;
  private readonly acceptSec: number;
  private readonly everyMs: number;
  private timer?: NodeJS.Timeout;

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(EventService) private readonly events: EventService,
    @Optional() @Inject(ASSIGNMENT_OPTIONS) opts: AssignmentOptions = {},
    @Optional() @Inject(RULES) rules?: RulesProvider,
    @Optional() @Inject(OutboxBus) private readonly outbox?: OutboxBus,
    @Optional() @Inject(SyntheticService) private readonly synthetic?: SyntheticService,
  ) {
    this.rules = rules ?? staticRules(loadRulePack());
    this.acceptSec = acceptSecOf(opts);
    this.everyMs = opts.everyMs ?? Number(process.env.ASSIGN_EVERY_MS ?? 2000);
  }

  onApplicationBootstrap() {
    if (this.everyMs <= 0) return;
    const tick = () =>
      this.run()
        .catch((e) => this.log.error(`Atama turu başarısız: ${safeError(e)}`))
        .finally(() => (this.timer = setTimeout(tick, this.everyMs)));
    this.timer = setTimeout(tick, this.everyMs);
  }

  onModuleDestroy() {
    clearTimeout(this.timer);
  }

  async enabled(): Promise<boolean> {
    const r = await this.rows<{ enabled: boolean }>(
      sql`SELECT enabled FROM event.supervisor_flag WHERE key = 'auto_assign'`,
    );
    return r[0]?.enabled === true;
  }

  /**
   * Bir tur. `at` verilirse (testler) her zaman o an kullanılır; verilmezse her adım gerçek saati okur: yük altında
   * tur saniyeler sürebilir, teklif anı ve kabul son anı turun başlangıcından değil teklifin yazıldığı andan sayılır.
   */
  async run(at?: Date): Promise<{ assigned: number; missed: number }> {
    const clock = () => at ?? new Date();
    const now = clock();
    // Boşta tek küçük sorgu: bayrak kapalı ve süresi dolan teklif yoksa başka sorgu yok.
    const [st] = await this.rows<{ enabled: boolean; due: boolean }>(sql`
      SELECT coalesce((SELECT enabled FROM event.supervisor_flag WHERE key = 'auto_assign'), false) AS enabled,
             EXISTS (SELECT 1 FROM event.assignment
                     WHERE outcome IS NULL AND expires_at <= ${now.toISOString()}::timestamptz) AS due`);
    const missed = st?.due ? await this.expireOffers(now) : 0;
    if (!st?.enabled) return { assigned: 0, missed };

    const queue = await this.queue(now);
    if (!queue.length) return { assigned: 0, missed };
    const ops = await this.candidates(now);
    let assigned = 0;
    for (const ev of queue) {
      if (!ops.length) break;
      // Olayı az önce bırakan operatör en sona: başka uygun yoksa yine ona gider (sahipsiz kalmasın).
      const order = ev.left ? [...ops.filter((o) => o !== ev.left), ...ops.filter((o) => o === ev.left)] : [...ops];
      for (const op of order) {
        let checked = false;
        const ok = await this.events.assignAuto(
          ev.id,
          op,
          async (tx) => {
            checked = true;
            return this.reserve(tx, ev.id, op, clock());
          },
          clock(),
        );
        if (!ok && !checked) break; // olay artık kuyrukta değil: aynı operatörler sıradaki olaya
        // Atandı ya da operatör bu arada uygunluğunu yitirdi (başka sunucu atadı, mola, arama): listeden çıkar.
        ops.splice(ops.indexOf(op), 1);
        if (ok) {
          assigned++;
          break;
        }
      }
    }
    if (assigned) this.log.log(`${assigned} olay otomatik atandı`);
    return { assigned, missed };
  }

  /** Bekleyen olaylar atama sırasıyla; `left`: olayı son HANDOVER_COOLDOWN_SEC içinde kuyruğa bırakan operatör. */
  private async queue(now: Date): Promise<{ id: string; left: string | null }[]> {
    const rows = await this.rows<{
      id: string;
      type: EventType;
      priority: number;
      head_of_queue: boolean;
      is_test: boolean;
      escalated_at: Date | string | null;
      left_by: string | null;
      emergency: boolean;
      reached: boolean;
    }>(sql`
      SELECT e.id::text AS id, e.type, e.priority, e.head_of_queue, e.is_test, e.escalated_at,
             EXISTS (SELECT 1 FROM event.transition t WHERE t.event_id = e.id AND t.to_state = 'CONFIRMED_EMERGENCY')
               AS emergency,
             ${personReachedSql(sql`e.id`, sql`coalesce(${alarmSince}, e.created_at)`)} AS reached,
             (SELECT l.actor_id FROM audit.log l WHERE l.entity_id = e.id::text AND l.action = ${HANDOVER_ACTION}
                AND l.at > ${new Date(now.getTime() - HANDOVER_COOLDOWN_SEC * 1000).toISOString()}::timestamptz
              ORDER BY l.id DESC LIMIT 1) AS left_by
      FROM event.event e WHERE e.state = 'OPERATOR_QUEUE'
      ORDER BY e.priority, e.head_of_queue DESC, e.created_at LIMIT ${QUEUE_SCAN}`);
    const pack = this.rules.current();
    const hidden = await this.synthetic?.among(rows.map((r) => ({ eventId: r.id, isTest: r.is_test })));
    return byDeadline(
      (hidden?.size ? rows.filter((r) => !hidden.has(r.id)) : rows).map((r) => ({
        id: r.id,
        left: r.left_by,
        priority: r.priority,
        headOfQueue: r.head_of_queue,
        call112DeadlineAt: deadlineOf(
          {
            type: r.type,
            priority: r.priority,
            state: 'OPERATOR_QUEUE',
            isTest: r.is_test,
            escalatedAt: r.escalated_at ? new Date(r.escalated_at).toISOString() : null,
            emergencyConfirmed: r.emergency,
            personReached: r.reached,
          },
          pack,
        ),
      })),
    );
  }

  /** Uygun operatörler: hiç açık olayı olmayan önce, sonra en uzun boşta kalan. */
  private async candidates(now: Date): Promise<string[]> {
    const rows = await this.rows<{ subject: string }>(sql`
      SELECT o.subject FROM identity.operator o
      WHERE ${this.eligible(now)}
      ORDER BY
        EXISTS (SELECT 1 FROM event.event e WHERE e.operator_id = o.subject
                AND e.state IN ('CONFIRMED_OK', 'CONFIRMED_EMERGENCY', 'DISPATCH')),
        greatest(
          o.status_at,
          coalesce((SELECT max(e.closed_at) FROM event.event e WHERE e.operator_id = o.subject), 'epoch')
        ),
        o.subject`);
    return rows.map((r) => r.subject);
  }

  private eligible(now: Date) {
    return sql`${availableOperator(now)}
      AND NOT EXISTS (SELECT 1 FROM event.event e WHERE e.operator_id = o.subject
                      AND e.state IN ('OPERATOR_ASSIGNED', 'CONTACT_CHAIN'))
      AND NOT EXISTS (SELECT 1 FROM event.assignment a WHERE a.operator_id = o.subject AND a.outcome IS NULL)
      AND NOT EXISTS (SELECT 1 FROM telephony.inbound_call i
                      WHERE i.operator_id = o.subject AND i.status IN ('ringing', 'connected'))
      AND NOT EXISTS (SELECT 1 FROM telephony.call c
                      WHERE c.operator_id = o.subject AND ${liveCallSql(now, callStalenessFromEnv())})`;
  }

  /**
   * Olayın transaction'ında: önce operatör satırını kilitle, SONRA uygunluğu ayrı sorguyla denetle. Tek sorguda
   * (`... AND NOT EXISTS (...) FOR UPDATE`) Postgres kilidi bekledikten sonra yalnız satırın kendi sütunlarını yeniden
   * denetler; alt sorgular eski anlık görüntüyle kalır ve diğer sunucunun az önce yazdığı teklifi görmez (4 API
   * sunuculu ölçümde aynı operatöre üst üste teklif). READ COMMITTED'da ikinci sorgu kilitten sonraki taze görüntüdür.
   */
  private async reserve(tx: Tx, eventId: string, op: string, now: Date): Promise<boolean> {
    await tx.execute(sql`SELECT 1 FROM identity.operator WHERE subject = ${op} FOR UPDATE`);
    const r = (await tx.execute(sql`
      SELECT o.subject FROM identity.operator o WHERE o.subject = ${op} AND ${this.eligible(now)}`)) as unknown as {
      rows: unknown[];
    };
    if (r.rows.length !== 1) return false;
    await tx
      .insert(assignment)
      .values({ eventId, operatorId: op, offeredAt: now, expiresAt: new Date(now.getTime() + this.acceptSec * 1000) });
    return true;
  }

  /**
   * Süresi dolan teklifler; kuyruğa iade edilen sayı. Teklif satırı, olayın iadesi, mola ve denetim tek transaction'da
   * olay kilidi altında: satır gerçekten MISSED'e dönmediyse (operatör bu arada açtı → ACCEPTED, başka sunucu
   * sonuçlandırdı) iade, mola ve O-ASSIGN-MISSED yok.
   */
  private async expireOffers(now: Date): Promise<number> {
    const due = await this.rows<{ id: number; event_id: string; operator_id: string }>(sql`
      SELECT id, event_id::text AS event_id, operator_id FROM event.assignment
      WHERE outcome IS NULL AND expires_at <= ${now.toISOString()}::timestamptz ORDER BY id`);
    let missed = 0;
    for (const a of due) {
      let decided = false;
      const back = await this.events.revokeAssignment(a.event_id, a.operator_id, now, async (tx, mine) => {
        decided = true;
        const flipped = await tx
          .update(assignment)
          .set({ outcome: mine ? 'MISSED' : 'SUPERSEDED', decidedAt: now })
          .where(and(eq(assignment.id, a.id), isNull(assignment.outcome)))
          .returning({ id: assignment.id });
        if (!flipped.length || !mine) return false;
        if (await this.breakIfCovered(tx, a.operator_id, a.event_id, now))
          await tx.insert(auditLog).values({
            actorKind: 'SYSTEM',
            action: 'operator.status',
            entityType: 'operator',
            entityId: a.operator_id,
            data: { status: 'BREAK', reason: 'ASSIGN_MISSED', eventId: a.event_id },
          });
        return true;
      });
      // Olay yok (silinmiş): teklif yine sonuçlanır, her turda yeniden taranmasın.
      if (!decided)
        await this.db
          .update(assignment)
          .set({ outcome: 'SUPERSEDED', decidedAt: now })
          .where(and(eq(assignment.id, a.id), isNull(assignment.outcome)));
      if (back) missed++;
      else if (decided) await this.releaseConfirmed(a, now);
    }
    return missed;
  }

  /**
   * Teklifi kaçıran operatör molaya yalnız başka müsait ve yanıt veren operatör varsa alınır (E2, S-B-035); elinde açık P1/P2
   * daha varsa hiç alınmaz (E3). Operatörün kendisi ve yanıt verenler tek sorguda, sabit sırada kilitlenir
   * (InboundService.takeBreak ile aynı küme ve sıra: kilitlenme olmaz). Aynı anda kaçırılan iki teklifte ikinci işlem
   * birincinin sonucunu bekler ve kilitten sonraki satırı görür; ikisi birden molaya geçip hizmeti operatörsüz bırakamaz.
   */
  private async breakIfCovered(tx: Tx, op: string, missedEventId: string, now: Date): Promise<boolean> {
    const locked = (await tx.execute(sql`
      SELECT o.subject, coalesce(${respondingOperator(now)}, false) AS responding
      FROM identity.operator o WHERE o.subject = ${op} OR (${respondingOperator(now)})
      ORDER BY o.subject FOR UPDATE`)) as unknown as { rows: { subject: string; responding: boolean }[] };
    if (!locked.rows.some((o) => o.subject !== op && o.responding)) return false;
    const r = (await tx.execute(sql`
      UPDATE identity.operator x
      SET status = 'BREAK', status_at = ${now.toISOString()}::timestamptz, status_by = 'system',
          status_reason = 'ASSIGN_MISSED'
      WHERE x.subject = ${op} AND x.status = 'AVAILABLE' AND ${openUrgentCount(op, missedEventId)} = 0
      RETURNING x.subject`)) as unknown as { rows: unknown[] };
    return r.rows.length === 1;
  }

  /**
   * Teyitli olayın (CONFIRMED_*, DISPATCH) devir teklifi kabul edilmedi: olay kuyruğa dönemediği için hedefin üstünde
   * kilit süresi boyunca sessiz kalırdı. Sahipsiz bırakılır (ilk üstlenen devralır) ve herkes uyarılır.
   */
  private async releaseConfirmed(a: { event_id: string; operator_id: string }, now: Date) {
    const ev = await this.events.get(a.event_id).catch(() => null);
    if (!ev || ev.operatorId !== a.operator_id || !isConfirmed(ev.state)) return;
    const [last] = await this.rows<{ outcome: string }>(sql`
      SELECT outcome FROM event.assignment WHERE event_id = ${a.event_id}::uuid ORDER BY id DESC LIMIT 1`);
    if (last?.outcome !== 'SUPERSEDED') return; // bu arada kabul edildi
    await this.events.unclaim(a.event_id, 'system', 'devir kabul edilmedi');
    await alertOrphan(this.db, this.outbox, ev, a.operator_id, now);
  }

  private async rows<T>(q: ReturnType<typeof sql>): Promise<T[]> {
    return ((await this.db.execute(q)) as unknown as { rows: T[] }).rows;
  }
}
