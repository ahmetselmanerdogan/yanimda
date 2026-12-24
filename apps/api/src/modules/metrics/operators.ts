import { sql } from 'drizzle-orm';

/** Bağlı sayılan: son görülme bu kadar saniye içinde (WS ping 30 sn + ağ payı). */
export const ONLINE_WINDOW_SEC = 90;

/**
 * Müsait operatör koşulu (`o` = identity.operator): AVAILABLE ve konsolu bağlı. Tek tanım: `GET /v1/ops/status`,
 * `yanimda_operators_available` göstergesi, O-NO-OPERATOR ve cevapsız teklifte mola kararı aynı kuralı kullanır.
 */
export const availableOperator = (now: Date) =>
  sql`o.kind = 'OPERATOR' AND o.status = 'AVAILABLE'
    AND o.last_seen_at > ${new Date(now.getTime() - ONLINE_WINDOW_SEC * 1000).toISOString()}::timestamptz`;

/** Operatörün elindeki gerçek (test olmayan) açık P1/P2 olay sayısı (`except` hariç). */
export const openUrgentCount = (subject: string, except?: string) =>
  sql`(SELECT count(*)::int FROM event.event e WHERE e.operator_id = ${subject} AND NOT e.is_test AND e.priority <= 2
       ${except ? sql`AND e.id <> ${except}::uuid` : sql``}
       AND e.state IN ('OPERATOR_ASSIGNED', 'CONTACT_CHAIN', 'CONFIRMED_OK', 'CONFIRMED_EMERGENCY', 'DISPATCH'))`;
