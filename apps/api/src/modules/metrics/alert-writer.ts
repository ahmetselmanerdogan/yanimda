import { type KafkaEnvelope, type SupervisorAlert, TOPICS } from '@yanimda/contracts';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';

import type { OutboxBus } from '../../common/outbox';
import type { Db, Tx } from '../../db/client';
import { supervisorAlert } from '../../db/schema';
import { enqueueOncall } from './oncall-queue';

/** T-104: operatör güvenlik ağının tarama uyarıları (LadderService, AlertsService). */
export interface AlertInput {
  dedupeKey: string;
  code: string;
  eventId: string | null;
  eventType: SupervisorAlert['eventType'];
  operatorId?: string | null;
  /** true: "Gördüm" kapatmaz; koşul bitince `resolveAlerts` kapatır. */
  persistent?: boolean;
}

/**
 * Uyarıyı yazar, yayınlar (outbox) ve gerekiyorsa nöbetçi aramasını sıraya koyar; hepsi tek transaction'da. Aynı
 * anahtar ikinci kez yazılmaz (false). Çözülmüş kalıcı uyarının koşulu geri geldiyse satır yeniden açılır.
 */
export async function raiseAlert(
  db: Db,
  outbox: OutboxBus,
  a: AlertInput,
  now: Date,
  countryCode = 'TR',
): Promise<boolean> {
  const payload: SupervisorAlert & { dedupeKey: string } = {
    code: a.code,
    eventId: a.eventId,
    eventType: a.eventType,
    ...(a.operatorId ? { operatorId: a.operatorId } : {}),
    at: now.toISOString(),
    ...(a.persistent ? { persistent: true } : {}),
    dedupeKey: a.dedupeKey,
  };
  return db.transaction(async (tx) => {
    // Önce kalıcı kayıt (tekilleştirme); yalnız yazılırsa yayınlanır.
    const ins = await tx
      .insert(supervisorAlert)
      .values({
        id: uuidv7(),
        dedupeKey: a.dedupeKey,
        code: a.code,
        eventId: a.eventId,
        eventType: a.eventType,
        operatorId: a.operatorId ?? null,
        persistent: a.persistent ?? false,
        at: now,
      })
      .onConflictDoUpdate({
        target: supervisorAlert.dedupeKey,
        set: { resolvedAt: null, ackedAt: null, ackedBy: null, at: now },
        setWhere: sql`${supervisorAlert.persistent} AND ${supervisorAlert.resolvedAt} IS NOT NULL`,
      })
      .returning({ id: supervisorAlert.id });
    if (!ins.length) return false;
    const envelope: KafkaEnvelope<SupervisorAlert> = {
      eventId: uuidv7(),
      type: TOPICS.supervisorAlert,
      version: 1,
      occurredAt: now.toISOString(),
      countryCode,
      subjectUserId: a.eventId ?? a.code,
      payload,
    };
    await outbox.publish(TOPICS.supervisorAlert, envelope, tx);
    await enqueueOncall(tx, a, now);
    return true;
  });
}

/**
 * Koşulu biten kalıcı uyarılar: `codes` içinde olup anahtarı `active`'de bulunmayan açık satırlara `resolved_at`.
 * Bu taramadan sonra (başka sunucuda) yazılmış uyarıya dokunulmaz: tarama onu henüz görmemiş olabilir.
 */
export async function resolveAlerts(
  db: Db | Tx,
  codes: readonly string[],
  active: readonly string[],
  now: Date,
): Promise<number> {
  const list = (xs: readonly string[]) =>
    sql.join(
      xs.map((x) => sql`${x}`),
      sql`, `,
    );
  const r = (await db.execute(sql`
    UPDATE event.supervisor_alert SET resolved_at = ${now.toISOString()}::timestamptz
    WHERE persistent AND resolved_at IS NULL AND at <= ${now.toISOString()}::timestamptz
      AND code IN (${list(codes)}) ${active.length ? sql`AND dedupe_key NOT IN (${list(active)})` : sql``}
    RETURNING id`)) as unknown as { rows: unknown[] };
  return r.rows.length;
}
