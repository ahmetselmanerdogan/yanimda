import type { Tx } from '../../db/client';
import { oncallCall } from '../../db/schema';

/** Bu uyarılar üretilince nöbetçi amir telefonla aranır (T-104, operasyon-1): konsol ve push kapalı olsa da. */
export const ONCALL_CODES: ReadonlySet<string> = new Set(['O-P1-UNCLAIMED', 'O-112-DEADLINE', 'O-NO-OPERATOR']);

/** Uyarının transaction'ında: olay + kod başına bir arama (olaysız uyarıda uyarı başına bir). */
export async function enqueueOncall(
  tx: Tx,
  a: { code: string; eventId: string | null; dedupeKey: string },
  now: Date,
): Promise<void> {
  if (!ONCALL_CODES.has(a.code)) return;
  await tx
    .insert(oncallCall)
    .values({
      dedupeKey: `${a.code}:${a.eventId ?? a.dedupeKey}`,
      code: a.code,
      eventId: a.eventId,
      createdAt: now,
      nextAt: now,
    })
    .onConflictDoNothing();
}
