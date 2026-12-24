import { and, eq, isNull, lte, sql } from 'drizzle-orm';

import { safeError } from '../../common/safe-error';
import type { Db } from '../../db/client';
import { providerCancel } from '../../db/schema';
import type { PaymentProvider, ProviderName } from './providers/provider';

export type ProviderCancelReason = 'DOUBLE_CHARGE' | 'TERMINATED' | 'REPLACED';

/**
 * T-107 sağlayıcıda sonlandırılacak abonelikler. Aynı transaction'da sıraya girer; sağlayıcıya ulaşılamazsa artan
 * aralıkla (en çok 6 saat) sürekli yeniden denenir: kapatılmış hesaptan ya da ikinci abonelikten ücret alınmaz.
 */
export async function queueProviderCancel(
  tx: Pick<Db, 'insert'>,
  p: { provider: ProviderName; ref: string; subscriptionId: string; reason: ProviderCancelReason },
  now: Date,
): Promise<void> {
  await tx
    .insert(providerCancel)
    .values({
      provider: p.provider,
      providerSubscriptionRef: p.ref,
      subscriptionId: p.subscriptionId,
      reason: p.reason,
      requestedAt: now,
      nextAttemptAt: now,
    })
    .onConflictDoNothing();
}

export async function drainProviderCancels(
  db: Db,
  byName: (n: ProviderName) => PaymentProvider | null,
  now: Date,
  onError: (msg: string) => void,
): Promise<number> {
  const due = await db
    .select()
    .from(providerCancel)
    .where(and(isNull(providerCancel.doneAt), lte(providerCancel.nextAttemptAt, now)))
    .limit(50);
  let n = 0;
  for (const row of due) {
    const key = and(
      eq(providerCancel.provider, row.provider),
      eq(providerCancel.providerSubscriptionRef, row.providerSubscriptionRef),
    );
    try {
      const provider = byName(row.provider as ProviderName);
      if (!provider) throw new Error('sağlayıcı kapalı');
      await provider.cancel(row.providerSubscriptionRef);
      await db.update(providerCancel).set({ doneAt: now }).where(key);
      n++;
    } catch (e) {
      const waitMs = Math.min(6 * 3_600_000, 60_000 * 2 ** Math.min(row.attempts, 9));
      await db
        .update(providerCancel)
        .set({ attempts: sql`${providerCancel.attempts} + 1`, nextAttemptAt: new Date(now.getTime() + waitMs) })
        .where(key);
      onError(`Sağlayıcıda sonlandırma (abonelik=${row.subscriptionId ?? '-'}, ${row.provider}): ${safeError(e)}`);
    }
  }
  return n;
}
