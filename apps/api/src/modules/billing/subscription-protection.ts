import { eq, sql } from 'drizzle-orm';

import type { Db } from '../../db/client';
import { subscription } from '../../db/schema';
import {
  type Effective,
  effective,
  type EffectiveStatus,
  type SubscriptionFacts,
  type SubscriptionStatus,
} from './lifecycle';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
type Row = typeof subscription.$inferSelect;
type Reader = Pick<Db, 'select' | 'execute'>;

export const iso = (d: Date | null | undefined) => d?.toISOString() ?? null;
export const factsOf = (r: Row): SubscriptionFacts => ({
  status: r.status as SubscriptionStatus,
  startedAt: r.startedAt,
  trialEndsAt: r.trialEndsAt,
  pastDueSince: r.pastDueSince,
  graceUntil: r.graceUntil,
  suspendedAt: r.suspendedAt,
  renewsAt: r.renewsAt,
  lastProviderEventAt: r.lastProviderEventAt,
  cancelAt: r.cancelAt,
  trialEndNoticeAt: r.trialEndNoticeAt,
  renewNoticeAt: r.renewNoticeAt,
  providerSubscriptionRef: r.providerSubscriptionRef,
  plan: r.plan,
});

/** Kişinin süren (kapanmamış, test olmayan) olayı var mı; `maxPriority` verilirse yalnız o öncelik ve üstü (P1–P2). */
export async function hasOpenEvent(db: Pick<Db, 'execute'>, personId: string, maxPriority = 4): Promise<boolean> {
  const r = (await db.execute(sql`
    SELECT 1 FROM event.event
    WHERE protected_person_id = ${personId} AND state <> 'CLOSED' AND NOT is_test AND priority <= ${maxPriority}
    LIMIT 1`)) as unknown as { rows: unknown[] };
  return r.rows.length > 0;
}

/** Kişinin geçerli aboneliği (açık olan, yoksa en yenisi); yoksa null. */
export async function currentSubscription(db: Pick<Db, 'select'>, personId: string): Promise<Row | null> {
  if (!UUID.test(personId)) return null;
  const [r] = await db
    .select()
    .from(subscription)
    .where(eq(subscription.protectedPersonId, personId))
    .orderBy(sql`${subscription.status} = 'CANCELED', ${subscription.startedAt} DESC`)
    .limit(1);
  return r ?? null;
}

/**
 * `effective` + süren olay: yalnız saat korumayı kapatacaksa olay sorgulanır (cihaz config her senkronda okunur).
 * Acil durum sürerken koruma sessizce kapanmaz (S-C-042).
 */
export async function effectiveNow(db: Pick<Db, 'execute'>, r: Row | null, now: Date): Promise<Effective> {
  const e = effective(r ? factsOf(r) : null, now);
  if (e.protectionActive || !r || r.status === 'CANCELED' || r.suspendedAt) return e;
  return (await hasOpenEvent(db, r.protectedPersonId)) ? effective(factsOf(r), now, true) : e;
}

/**
 * Kişinin açık aboneliği ve koruma etkisi (cihaz config, T-041). Abonelik yoksa koruma açık (kurumsal kişi).
 * CANCELING cihaza ACTIVE gider: saat ve telefon bu durumu tanımaz, koruma da zaten açıktır.
 */
export async function subscriptionProtection(db: Reader, protectedPersonId: string, now = new Date()) {
  const e = await effectiveNow(db, await currentSubscription(db, protectedPersonId), now);
  const status: Exclude<EffectiveStatus, 'CANCELING'> | null = e.status === 'CANCELING' ? 'ACTIVE' : e.status;
  return { status, protectionActive: e.protectionActive, until: iso(e.until) };
}
