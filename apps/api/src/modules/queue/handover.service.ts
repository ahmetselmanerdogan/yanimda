import { BadRequestException, ConflictException, Inject, Injectable, Optional } from '@nestjs/common';
import type { AvailableOperator } from '@yanimda/contracts';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';

import { fail } from '../../common/catalog-error';
import { OutboxBus } from '../../common/outbox';
import { DB, type Db, type Tx } from '../../db/client';
import { assignment, auditLog, transition } from '../../db/schema';
import type { EventRecord } from '../event/event.repository';
import { EventService, OPERATOR_STATES } from '../event/event.service';
import { availableOperator } from '../metrics/operators';
import { acceptSecOf, ASSIGNMENT_OPTIONS, type AssignmentOptions, HANDOVER_ACTION } from './assignment.options';
import { alertOrphan, isConfirmed } from './orphan-alert';

const NOTE_MAX = 500;

/**
 * Teklif verilebilir operatör (`o`): müsait, konsolu bağlı, bekleyen teklifi yok. Elinde olay olması engel değildir
 * (karar insanın). Devir listesi ile teklifin kendisi aynı koşula bakar: listedeki hedef 409 dönmez.
 */
const offerable = (now: Date) => sql`${availableOperator(now)}
  AND NOT EXISTS (SELECT 1 FROM event.assignment a WHERE a.operator_id = o.subject AND a.outcome IS NULL)`;

/**
 * T-104 (operasyon-9, operasyon-11) elle atama ve devir. İkisi de otomatik atamadaki teklifi kullanır: hedefin konsolu
 * sesli teklif alır, ASSIGN_ACCEPT_SEC içinde açmazsa olay kuyruğa döner (AssignmentService.expireOffers; otomatik atama
 * bayrağı kapalıyken de çalışır). Olay önce sahibinden alınır, sonra teklif edilir: arada bir hata olursa olay
 * kuyruktadır, kimsenin elinde asılı kalmaz. 112 aranmamış acil teyitli olay kuyruğun başına P1 olarak düşer (T-102);
 * CONFIRMED_OK ve DISPATCH kuyruğa dönemez. Teyitli olayda teklif yazılamazsa olay önceki operatörüne geri verilir,
 * elden bırakılan her teyitli olayda herkes uyarılır (O-LOCK-LOST).
 */
@Injectable()
export class HandoverService {
  private readonly acceptSec: number;

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(EventService) private readonly events: EventService,
    @Optional() @Inject(ASSIGNMENT_OPTIONS) opts: AssignmentOptions = {},
    @Optional() @Inject(OutboxBus) private readonly outbox?: OutboxBus,
  ) {
    this.acceptSec = acceptSecOf(opts);
  }

  /** Amir: olayı `operatorId`'ye teklif eder; olay başkasındaysa ondan alınır. Hedef müsait değilse 409, olay yerinde. */
  async assign(id: string, operatorId: string, by: string, now = new Date()): Promise<void> {
    const ev = await this.events.get(id);
    if (ev.state !== 'OPERATOR_QUEUE' && !OPERATOR_STATES.has(ev.state))
      throw fail(ConflictException, 'O-ERR-NOT-QUEUED');
    if (ev.operatorId === operatorId) return;
    await this.requireAvailable(operatorId, now);
    if (ev.operatorId) await this.events.unclaim(id, by, 'amir başka operatöre verdi');
    const offered = await this.offerOrRestore(ev, operatorId, now);
    await this.audit(by, 'event.assigned', id, { from: ev.operatorId ?? null, to: operatorId, offered });
    // Hedef bu arada müsait değil ya da olayı başkası aldı: olay kuyrukta, önceki ya da yeni sahibinde; amir yeniden seçer.
    if (!offered) throw fail(ConflictException, 'O-ERR-OPERATOR-UNAVAILABLE');
  }

  /**
   * Olayın operatörü: `to` null → hemen kuyruğa; değilse hedefe teklif, kabul edilmezse kuyruğa. Not zorunludur ve olay
   * geçmişine yazılır (denetime yalnız varlığı).
   */
  async handover(id: string, by: string, to: string | null, note: unknown, now = new Date()): Promise<void> {
    const text = typeof note === 'string' ? note.trim() : '';
    if (!text) throw fail(BadRequestException, 'A-ERR-FIELD-REQUIRED', { field: 'note' });
    const ev = await this.events.get(id);
    if (ev.operatorId !== by || !OPERATOR_STATES.has(ev.state)) throw fail(ConflictException, 'O-ERR-NOT-YOURS');
    if (to !== null) {
      if (to === by) throw fail(ConflictException, 'O-ERR-OPERATOR-UNAVAILABLE');
      await this.requireAvailable(to, now);
    }
    const noteText = text.slice(0, NOTE_MAX);
    // Denetim önce: otomatik atama olayı aynı operatöre geri vermemek için buna bakar (AssignmentService.run).
    await this.audit(by, HANDOVER_ACTION, id, { to, state: ev.state });
    // CONFIRMED_OK ve DISPATCH'te geçiş olmadığı için unclaim notu yazmaz: aynı durumda not satırı eklenir.
    if (isConfirmed(ev.state) && ev.state !== 'CONFIRMED_EMERGENCY')
      await this.db.insert(transition).values({
        id: uuidv7(),
        eventId: id,
        fromState: ev.state,
        toState: ev.state,
        actorKind: 'OPERATOR',
        actorId: by,
        at: now,
        note: noteText,
      });
    await this.events.unclaim(id, by, noteText);
    if (to === null) {
      if (isConfirmed(ev.state)) await alertOrphan(this.db, this.outbox, ev, by, now);
      return;
    }
    if (await this.offerOrRestore(ev, to, now)) return;
    // Teyitsiz olay kuyrukta: devir isteği yerine geldi. Teyitli olay hâlâ devredendedir (ya da başkası üstlendi).
    if (isConfirmed(ev.state)) throw fail(ConflictException, 'O-ERR-OPERATOR-UNAVAILABLE');
  }

  /** Olayın devredilebileceği operatörler (`by` hariç); elinde en az olay olan önce. Test olayları sayılmaz. */
  async targets(by: string, now = new Date()): Promise<AvailableOperator[]> {
    const r = (await this.db.execute(sql`
      SELECT o.subject, o.display_name AS name,
             (SELECT count(*)::int FROM event.event e
              WHERE e.operator_id = o.subject AND NOT e.is_test AND e.state <> 'CLOSED') AS n
      FROM identity.operator o WHERE o.subject <> ${by} AND ${offerable(now)}
      ORDER BY n, o.display_name NULLS LAST, o.subject`)) as unknown as {
      rows: { subject: string; name: string | null; n: number }[];
    };
    return r.rows.map((x) => ({ subject: x.subject, name: x.name, openEvents: Number(x.n) }));
  }

  /** Hedefe teklif; yazılamazsa (hedef uygun değil ya da hata) teyitli olay sahipsiz kalmasın. */
  private async offerOrRestore(ev: EventRecord, to: string, now: Date): Promise<boolean> {
    let offered = false;
    try {
      offered = await this.offer(ev.id, to, now);
    } finally {
      if (!offered) await this.restore(ev, now);
    }
    return offered;
  }

  /**
   * Teklif yazılamadı (hedef bu arada uygunluğunu yitirdi): teyitli olay önceki operatörüne döner. O arada başkası
   * üstlendiyse onda kalır; kimse yoksa uyarı.
   */
  private async restore(before: EventRecord, now: Date): Promise<void> {
    if (!before.operatorId || !isConfirmed(before.state)) return;
    try {
      await this.events.operate(before.id, before.operatorId, async () => undefined, {
        claim: true,
        accept: false,
        resume: true,
        now,
      });
    } catch {
      const { operatorId, state } = await this.events.get(before.id);
      if (!operatorId && isConfirmed(state)) await alertOrphan(this.db, this.outbox, before, before.operatorId, now);
    }
  }

  /** Teklif satırı ve sahiplik tek transaction'da; hedef uygun değilse ya da olay başkasına geçtiyse false. */
  private async offer(id: string, operatorId: string, now: Date): Promise<boolean> {
    const { state } = await this.events.get(id);
    if (state === 'OPERATOR_QUEUE')
      return this.events.assignAuto(id, operatorId, (tx) => this.reserve(tx, id, operatorId, now), now);
    // CONFIRMED_OK / DISPATCH kuyruğa dönemez: sahipsiz bırakıldı, hedef devralır; kabul etmezse yine sahipsiz kalır.
    try {
      await this.events.operate(
        id,
        operatorId,
        async (c) => {
          if (!(await this.reserve(c.tx, id, operatorId, now)))
            throw fail(ConflictException, 'O-ERR-OPERATOR-UNAVAILABLE');
        },
        { claim: true, accept: false, now },
      );
      return true;
    } catch (e) {
      if (e instanceof ConflictException) return false;
      throw e;
    }
  }

  /** Operatör satırı kilitlenir, sonra denetlenir (AssignmentService.reserve ile aynı sıra). */
  private async reserve(tx: Tx, eventId: string, op: string, now: Date): Promise<boolean> {
    await tx.execute(sql`SELECT 1 FROM identity.operator WHERE subject = ${op} FOR UPDATE`);
    if (!(await this.available(tx, op, now))) return false;
    // Devreden operatörün bu olay için bekleyen teklifi varsa artık geçersiz.
    await tx
      .update(assignment)
      .set({ outcome: 'SUPERSEDED', decidedAt: now })
      .where(and(eq(assignment.eventId, eventId), isNull(assignment.outcome)));
    await tx
      .insert(assignment)
      .values({ eventId, operatorId: op, offeredAt: now, expiresAt: new Date(now.getTime() + this.acceptSec * 1000) });
    return true;
  }

  private async requireAvailable(op: string, now: Date) {
    if (!(await this.available(this.db, op, now))) throw fail(ConflictException, 'O-ERR-OPERATOR-UNAVAILABLE');
  }

  private async available(q: Db | Tx, op: string, now: Date): Promise<boolean> {
    const r = (await q.execute(sql`
      SELECT 1 FROM identity.operator o WHERE o.subject = ${op} AND ${offerable(now)}`)) as unknown as {
      rows: unknown[];
    };
    return r.rows.length === 1;
  }

  private async audit(by: string, action: string, id: string, data: Record<string, unknown>) {
    await this.db
      .insert(auditLog)
      .values({ actorKind: 'OPERATOR', actorId: by, action, entityType: 'event', entityId: id, data });
  }
}
