import { BadRequestException, ConflictException, Inject, Injectable, Optional } from '@nestjs/common';
import type { EventState } from '@yanimda/contracts';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';

import { fail } from '../../common/catalog-error';
import { DB, type Db, type Tx } from '../../db/client';
import { assignment, auditLog, transition } from '../../db/schema';
import { EventService, OPERATOR_STATES } from '../event/event.service';
import { availableOperator } from '../metrics/operators';
import { acceptSecOf, ASSIGNMENT_OPTIONS, type AssignmentOptions, HANDOVER_ACTION } from './assignment.options';

const NOTE_MAX = 500;
/** Üstlenilmiş, henüz teyit edilmemiş: geri alınınca kuyruğa döner. Teyitli olay sahipsiz kalır, durumu değişmez. */
const REQUEUES = new Set<EventState>(['OPERATOR_ASSIGNED', 'CONTACT_CHAIN']);

/**
 * T-104 (operasyon-9, operasyon-11) elle atama ve devir. İkisi de otomatik atamadaki teklifi kullanır: hedefin konsolu
 * sesli teklif alır, ASSIGN_ACCEPT_SEC içinde açmazsa olay kuyruğa döner (AssignmentService.expireOffers; otomatik atama
 * bayrağı kapalıyken de çalışır). Olay önce sahibinden alınır, sonra teklif edilir: arada bir hata olursa olay
 * kuyruktadır, kimsenin elinde asılı kalmaz.
 */
@Injectable()
export class HandoverService {
  private readonly acceptSec: number;

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(EventService) private readonly events: EventService,
    @Optional() @Inject(ASSIGNMENT_OPTIONS) opts: AssignmentOptions = {},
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
    const offered = await this.offer(id, operatorId, now);
    await this.audit(by, 'event.assigned', id, { from: ev.operatorId ?? null, to: operatorId, offered });
    // Hedef bu arada müsait değil ya da olayı başkası aldı: olay kuyrukta / yeni sahibinde, amir yeniden seçer.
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
    await this.events.unclaim(id, by, noteText);
    // Teyitli olayda geçiş olmadığı için unclaim notu yazmaz: aynı durumda not satırı eklenir.
    if (!REQUEUES.has(ev.state))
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
    if (to !== null) await this.offer(id, to, now);
  }

  /** Teklif satırı ve sahiplik tek transaction'da; hedef uygun değilse ya da olay başkasına geçtiyse false. */
  private async offer(id: string, operatorId: string, now: Date): Promise<boolean> {
    const { state } = await this.events.get(id);
    if (state === 'OPERATOR_QUEUE')
      return this.events.assignAuto(id, operatorId, (tx) => this.reserve(tx, id, operatorId, now), now);
    // Teyitli olay kuyruğa dönemez: sahipsiz bırakıldı, hedef devralır; teklifi kabul etmezse yine sahipsiz kalır.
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

  /** Elinde olay olması engel değildir (karar insanın); bekleyen başka teklifi olana ikinci teklif verilmez. */
  private async available(q: Db | Tx, op: string, now: Date): Promise<boolean> {
    const r = (await q.execute(sql`
      SELECT 1 FROM identity.operator o WHERE o.subject = ${op} AND ${availableOperator(now)}
        AND NOT EXISTS (SELECT 1 FROM event.assignment a WHERE a.operator_id = o.subject AND a.outcome IS NULL)`)) as unknown as {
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
