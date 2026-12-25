import type {
  ChainStep,
  ChainView,
  DispatchReason,
  StepAssessment,
  StepResult,
  StepTarget,
  StepTriage,
} from '@yanimda/contracts';
import { and, asc, desc, eq, isNotNull, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';

import type { Db, Tx } from '../../db/client';
import { auditLog, chainRun, chainStep } from '../../db/schema';

type Q = Db | Tx;
type StepRow = typeof chainStep.$inferSelect;

const iso = (d: Date | null) => (d ? d.toISOString() : undefined);

function toStep(r: StepRow): ChainStep {
  return {
    n: r.n,
    kind: r.kind,
    target: r.target as StepTarget,
    ...(r.contactIndex !== null ? { contactIndex: r.contactIndex } : {}),
    label: r.labelCode,
    ...(r.scriptCode ? { script: r.scriptCode } : {}),
    timeoutSec: r.timeoutSec,
    required: r.required,
    ...(r.autoAnswerSec !== null ? { autoAnswerSec: r.autoAnswerSec } : {}),
    calledAt: iso(r.calledAt),
    result: (r.result as StepResult) ?? undefined,
    assessment: (r.assessment as StepAssessment) ?? undefined,
    note: r.note ?? undefined,
    reason: r.reason ?? undefined,
    operatorId: r.operatorId ?? undefined,
    completedAt: iso(r.completedAt),
    scriptReadAt: iso(r.scriptReadAt),
    ...(r.withPerson !== null ? { withPerson: r.withPerson } : {}),
    ...(r.reopenedAt ? { reopenedAt: r.reopenedAt.toISOString() } : {}),
    ...(r.triage ? { triage: r.triage as StepTriage } : {}),
  };
}

export interface Run {
  id: string;
  procedureVersion: number;
  steps: ChainStep[];
  /** Planlandığı olay türü / test bayrağı; null = 0019 öncesi satır. */
  eventType?: string | null;
  isTest?: boolean | null;
}

export const currentStep = (steps: ChainStep[]) => steps.find((s) => !s.result) ?? null;
export const view = (run: Run): ChainView => ({
  procedureVersion: run.procedureVersion,
  steps: run.steps,
  current: currentStep(run.steps)?.n ?? null,
});

/** chain.chain_run / chain.chain_step erişimi. Yazımlar çağıranın transaction'ında (olay kilidi altında). */
export class ChainRepository {
  constructor(private readonly db: Db) {}

  async run(eventId: string, q: Q = this.db): Promise<Run | null> {
    const [r] = await q.select().from(chainRun).where(eq(chainRun.eventId, eventId));
    if (!r) return null;
    const rows = await q.select().from(chainStep).where(eq(chainStep.runId, r.id)).orderBy(asc(chainStep.n));
    return {
      id: r.id,
      procedureVersion: r.procedureVersion,
      steps: rows.map(toStep),
      eventType: r.eventType,
      isTest: r.isTest,
    };
  }

  async createRun(
    tx: Tx,
    eventId: string,
    meta: { country: string; procedureVersion: number; rulesVersion: number; eventType: string; isTest: boolean },
    steps: ChainStep[],
  ): Promise<Run> {
    const id = uuidv7();
    await tx.insert(chainRun).values({
      id,
      eventId,
      procedureCountry: meta.country,
      procedureVersion: meta.procedureVersion,
      rulesVersion: meta.rulesVersion,
      eventType: meta.eventType,
      isTest: meta.isTest,
    });
    if (steps.length) await tx.insert(chainStep).values(steps.map((s) => this.row(id, s)));
    return { id, procedureVersion: meta.procedureVersion, steps, eventType: meta.eventType, isTest: meta.isTest };
  }

  /** Olay yükseltilince zincirin yeni planını işaretler. */
  async replanned(tx: Tx, runId: string, eventType: string, isTest: boolean): Promise<void> {
    await tx.update(chainRun).set({ eventType, isTest }).where(eq(chainRun.id, runId));
  }

  async appendStep(tx: Tx, runId: string, s: ChainStep): Promise<void> {
    await tx.insert(chainStep).values(this.row(runId, s));
  }

  async updateStep(tx: Tx, runId: string, s: ChainStep): Promise<void> {
    await tx
      .update(chainStep)
      .set({
        calledAt: s.calledAt ? new Date(s.calledAt) : null,
        result: s.result ?? null,
        assessment: s.assessment ?? null,
        note: s.note ?? null,
        reason: s.reason ?? null,
        operatorId: s.operatorId ?? null,
        completedAt: s.completedAt ? new Date(s.completedAt) : null,
        scriptReadAt: s.scriptReadAt ? new Date(s.scriptReadAt) : null,
        withPerson: s.withPerson ?? null,
        reopenedAt: s.reopenedAt ? new Date(s.reopenedAt) : null,
        triage: s.triage ?? null,
      })
      .where(and(eq(chainStep.runId, runId), eq(chainStep.n, s.n)));
  }

  /** Operatörün 112 kısayolunda seçtiği son gerekçe kodu; kısayol kullanılmadıysa ya da serbest metinse undefined. */
  async escalateReason(tx: Tx, eventId: string): Promise<DispatchReason | undefined> {
    const [a] = await tx
      .select({ data: auditLog.data })
      .from(auditLog)
      .where(
        and(
          eq(auditLog.entityType, 'event'),
          eq(auditLog.entityId, eventId),
          eq(auditLog.action, 'chain.escalate_112'),
        ),
      )
      .orderBy(desc(auditLog.id))
      .limit(1);
    return (a?.data as { reason?: DispatchReason } | undefined)?.reason;
  }

  /**
   * T-113: kişinin yanlış numara çıkmış, kapanmış gerçek olaylarından geri araması yapılmamış olanlar için açılacak
   * kaynak kimlikleri (eskisi önce). İş kaydı ayrıca tutulmaz, veritabanından türetilir: yeniden başlatmada kaybolmaz.
   * Geri arama kuyruktayken SOS'a / yerinde kontrole dönüştüyse o olay kapanınca yeni kaynakla yeniden istenir.
   */
  async pendingWrongNumbers(personId: string, days: number): Promise<string[]> {
    const r = (await this.db.execute(sql`
      SELECT 'wrong-number:' || a.id || CASE WHEN c.id IS NULL THEN '' ELSE ':' || c.id END AS source
      FROM event.event a
      LEFT JOIN LATERAL (
        SELECT u.id, u.type, u.state FROM event.event u
        WHERE u.protected_person_id = a.protected_person_id
          AND EXISTS (SELECT 1 FROM unnest(u.source_signal_ids) s WHERE starts_with(s, 'wrong-number:' || a.id))
        ORDER BY u.created_at DESC LIMIT 1) c ON true
      WHERE a.protected_person_id = ${personId} AND a.state = 'CLOSED' AND NOT a.is_test AND a.type <> 'CALLBACK'
        AND a.closed_at > now() - make_interval(days => ${days})
        AND EXISTS (SELECT 1 FROM chain.chain_step s JOIN chain.chain_run r ON r.id = s.run_id
                    WHERE r.event_id = a.id AND s.result = 'WRONG_NUMBER' AND s.kind <> 'CALL_112')
        AND (c.id IS NULL OR (c.state = 'CLOSED' AND c.type <> 'CALLBACK'))
      ORDER BY a.closed_at, a.id`)) as unknown as { rows: { source: string }[] };
    return r.rows.map((x) => x.source);
  }

  /** 112 betiğinin gösterdiği yer. Yer yoksa boş metin: "gösterildi ama yer yoktu", hiç gösterilmediyse NULL. */
  async saveSpokenPlace(tx: Tx, runId: string, n: number, place: string | null): Promise<void> {
    await tx
      .update(chainStep)
      .set({ spokenPlace: place ?? '' })
      .where(and(eq(chainStep.runId, runId), eq(chainStep.n, n)));
  }

  /** Betiğin en son gösterdiği yer (null: yer yoktu); betik hiç açılmadıysa undefined. Kişisel veri: log'a yazılmaz. */
  async shownPlace(tx: Tx, eventId: string): Promise<string | null | undefined> {
    const [r] = await tx
      .select({ place: chainStep.spokenPlace })
      .from(chainStep)
      .innerJoin(chainRun, eq(chainRun.id, chainStep.runId))
      .where(and(eq(chainRun.eventId, eventId), isNotNull(chainStep.spokenPlace)))
      .orderBy(desc(chainStep.n))
      .limit(1);
    return r && (r.place || null);
  }

  /** Adım sonucu denetim kaydı (append-only audit.log). Not metni yazılmaz (PII olabilir). operatorId yoksa SYSTEM. */
  async audit(tx: Tx, eventId: string, operatorId: string | null, action: string, data: Record<string, unknown>) {
    await tx.insert(auditLog).values({
      actorKind: operatorId ? 'OPERATOR' : 'SYSTEM',
      actorId: operatorId,
      action,
      entityType: 'event',
      entityId: eventId,
      data,
    });
  }

  private row(runId: string, s: ChainStep) {
    return {
      runId,
      n: s.n,
      kind: s.kind,
      target: s.target,
      contactIndex: s.contactIndex ?? null,
      labelCode: s.label,
      scriptCode: s.script ?? null,
      timeoutSec: s.timeoutSec,
      required: s.required,
      autoAnswerSec: s.autoAnswerSec ?? null,
    };
  }
}
