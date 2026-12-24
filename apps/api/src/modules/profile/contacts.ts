import { BadRequestException } from '@nestjs/common';
import type { ChainStep, StepTarget } from '@yanimda/contracts';
import { and, eq, isNotNull, isNull, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';

import { fail } from '../../common/catalog-error';
import type { Db } from '../../db/client';
import { auditLog, contact, device } from '../../db/schema';

export type ContactRole = 'ELDER' | 'WATCH' | 'CONTACT' | 'NEIGHBOR';
export interface ContactInput {
  role: ContactRole;
  priority?: number;
  displayName?: string;
  phone: string;
  /** T-087 (docs/07 S5.6) anahtar sahibi: yakın (CONTACT) veya komşu kaydının özelliği. */
  hasKey?: boolean;
  /** Eve varma süresi (dk, 1–600). */
  arrivalMin?: number | null;
  /** Ulaşılabilir saatler "HH:MM-HH:MM" (kişinin saat diliminde; gece yarısını geçebilir). Yoksa her zaman. */
  reachableHours?: string | null;
}
export interface ContactView {
  id: string;
  role: ContactRole;
  priority: number;
  displayName: string | null;
  /** Son 2 hane: aile ekranında hangisi olduğunu tanımak için; tam numara geri verilmez. */
  phoneLast2: string;
  hasKey: boolean;
  arrivalMin: number | null;
  reachableHours: string | null;
}
export interface Actor {
  kind: 'ADMIN' | 'FAMILY';
  id?: string;
}

const ROLES: ContactRole[] = ['ELDER', 'WATCH', 'CONTACT', 'NEIGHBOR'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const E164 = /^\+[1-9]\d{6,14}$/;
const HOURS = /^([01]\d|2[0-3]):[0-5]\d-([01]\d|2[0-3]):[0-5]\d$/;
const KEY_ROLES: ContactRole[] = ['CONTACT', 'NEIGHBOR'];
export const MAX_CONTACTS = 5;

/**
 * T-040 (C-03) zincirin arayacağı numaralar. CONTACT sıralı 1–5 (öncelik verilmezse liste sırası); ELDER, WATCH,
 * NEIGHBOR en çok birer. Liste bütün olarak değişir. Numara log'a ve denetim kaydına yazılmaz (yalnız sayılar).
 */
export function parseContacts(input: unknown): Omit<typeof contact.$inferInsert, 'id' | 'protectedPersonId'>[] {
  if (!Array.isArray(input)) throw fail(BadRequestException, 'A-ERR-LIST-EXPECTED');
  let order = 0;
  const rows = input.map((x: Partial<ContactInput> | null, i) => {
    if (!x || !ROLES.includes(x.role as ContactRole)) throw fail(BadRequestException, 'F-ERR-CONTACT-ROLE', { i });
    if (typeof x.phone !== 'string' || !E164.test(x.phone))
      throw fail(BadRequestException, 'F-ERR-CONTACT-PHONE', { i });
    const priority = x.priority ?? (x.role === 'CONTACT' ? ++order : 1);
    if (!Number.isInteger(priority) || priority < 1 || priority > MAX_CONTACTS)
      throw fail(BadRequestException, 'F-ERR-CONTACT-PRIORITY', { i, max: MAX_CONTACTS });
    if (x.displayName !== undefined && typeof x.displayName !== 'string')
      throw fail(BadRequestException, 'F-ERR-CONTACT-NAME', { i });
    if (x.hasKey !== undefined && typeof x.hasKey !== 'boolean')
      throw fail(BadRequestException, 'F-ERR-CONTACT-HAS-KEY', { i });
    if (x.hasKey && !KEY_ROLES.includes(x.role as ContactRole))
      throw fail(BadRequestException, 'F-ERR-CONTACT-KEY-HOLDER', { i });
    const arrivalMin = x.arrivalMin ?? null;
    if (arrivalMin !== null && (!Number.isInteger(arrivalMin) || arrivalMin < 1 || arrivalMin > 600))
      throw fail(BadRequestException, 'F-ERR-CONTACT-ARRIVAL', { i });
    const reachableHours = x.reachableHours ?? null;
    if (reachableHours !== null && (typeof reachableHours !== 'string' || !HOURS.test(reachableHours)))
      throw fail(BadRequestException, 'F-ERR-CONTACT-HOURS', { i });
    return {
      role: x.role as ContactRole,
      priority,
      displayName: x.displayName?.trim().slice(0, 100) || null,
      phoneE164: x.phone,
      hasKey: x.hasKey ?? false,
      arrivalMin,
      reachableHours,
    };
  });
  const count = (r: ContactRole) => rows.filter((x) => x.role === r).length;
  if (count('CONTACT') > MAX_CONTACTS) throw fail(BadRequestException, 'F-ERR-CONTACT-MAX', { max: MAX_CONTACTS });
  for (const r of ['ELDER', 'WATCH', 'NEIGHBOR'] as const)
    if (count(r) > 1) throw fail(BadRequestException, 'F-ERR-CONTACT-ROLE-SINGLE', { role: r });
  const seen = new Set(rows.map((x) => `${x.role}:${x.priority}`));
  if (seen.size !== rows.length) throw fail(BadRequestException, 'F-ERR-CONTACT-PRIORITY-DUP');
  return rows;
}

export async function replaceContacts(db: Db, personId: string, input: unknown, actor: Actor) {
  const rows = parseContacts(input).map((r) => ({ ...r, id: uuidv7(), protectedPersonId: personId }));
  await db.transaction(async (tx) => {
    await tx.delete(contact).where(eq(contact.protectedPersonId, personId));
    if (rows.length) await tx.insert(contact).values(rows);
    await tx.insert(auditLog).values({
      actorKind: actor.kind,
      actorId: actor.id ?? null,
      action: 'profile.contacts_set',
      entityType: 'protected_person',
      entityId: personId,
      data: {
        count: rows.length,
        contacts: rows.filter((r) => r.role === 'CONTACT').length,
        keyHolders: rows.filter((r) => r.hasKey).length,
      },
    });
  });
  return { count: rows.length };
}

export async function listContacts(db: Db, personId: string): Promise<ContactView[]> {
  const rows = await db.select().from(contact).where(eq(contact.protectedPersonId, personId));
  return rows
    .sort(
      (a, b) => ROLES.indexOf(a.role as ContactRole) - ROLES.indexOf(b.role as ContactRole) || a.priority - b.priority,
    )
    .map((r) => ({
      id: r.id,
      role: r.role as ContactRole,
      priority: r.priority,
      displayName: r.displayName,
      phoneLast2: r.phoneE164.slice(-2),
      hasKey: r.hasKey,
      arrivalMin: r.arrivalMin,
      reachableHours: r.reachableHours,
    }));
}

/** "HH:MM-HH:MM" penceresi `now` anında (kişinin saat diliminde) açık mı; pencere yoksa her zaman. */
export function reachableAt(hours: string | null, now: Date, timeZone: string): boolean {
  if (!hours || !HOURS.test(hours)) return true;
  const [from, to] = hours.split('-').map((h) => {
    const [a, b] = h.split(':').map(Number);
    return a! * 60 + b!;
  }) as [number, number];
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(now)
    .reduce<Record<string, string>>((m, p) => ({ ...m, [p.type]: p.value }), {});
  const cur = Number(parts.hour) * 60 + Number(parts.minute);
  return from <= to ? cur >= from && cur < to : cur >= from || cur < to;
}

/**
 * T-087 (S5.2, S5.6): aranacak anahtar sahibi — anahtarı olan, şu an ulaşılabilir kayıtlar içinde eve varma süresi
 * en kısa olan (süre bilinmeyen sona); yoksa null. T-105: `ignoreHours` (P1 olay, 112 sonrası) saat süzgecini kaldırır.
 */
export function pickKeyHolder<T extends { hasKey: boolean; arrivalMin: number | null; reachableHours: string | null }>(
  rows: T[],
  now: Date,
  timeZone: string,
  opts: { ignoreHours?: boolean } = {},
): T | null {
  const ok = rows.filter((r) => r.hasKey && (opts.ignoreHours || reachableAt(r.reachableHours, now, timeZone)));
  ok.sort((a, b) => (a.arrivalMin ?? Infinity) - (b.arrivalMin ?? Infinity));
  return ok[0] ?? null;
}

/** T-105 zincirin aradığı kayıt: rehber satırı + (varsa) ilişki. Listeden çıkmış (active = false) kayıt gelmez. */
export type ChainContact = typeof contact.$inferSelect & { relation: string | null };

/**
 * Kişinin zincirde kullanılabilir rehberi. `active` ve `relation` sütunlarını profil modülü ekler; sütun henüz yoksa da
 * çalışsın diye satırın JSON karşılığından okunur (yok → etkin, ilişki bilinmiyor).
 */
export async function chainContacts(q: Pick<Db, 'select'>, personId: string): Promise<ChainContact[]> {
  const rows = await q
    .select({ row: contact, relation: sql<string | null>`to_jsonb(contact) ->> 'relation'` })
    .from(contact)
    .where(
      and(eq(contact.protectedPersonId, personId), sql`coalesce((to_jsonb(contact) ->> 'active')::boolean, true)`),
    );
  return rows.map((r) => ({ ...r.row, relation: r.relation }));
}

const ROLE_OF_TARGET: Partial<Record<StepTarget, ContactRole>> = {
  WATCH: 'WATCH',
  ELDER_PHONE: 'ELDER',
  CONTACT: 'CONTACT',
  NEIGHBOR: 'NEIGHBOR',
};

/** Adımın rehberdeki karşılığı (arama, numara gösterme ve "bu adımda kim var" aynı seçimi kullanır). */
export function contactForStep(
  rows: ChainContact[],
  step: Pick<ChainStep, 'target' | 'contactIndex'>,
  at: { now: Date; timeZone: string; ignoreHours?: boolean },
): ChainContact | null {
  if (step.target === 'KEY_HOLDER') return pickKeyHolder(rows, at.now, at.timeZone, at);
  const role = ROLE_OF_TARGET[step.target];
  return (role && rows.find((r) => r.role === role && r.priority === (step.contactIndex ?? 1))) || null;
}

/**
 * T-105 kişinin kendi numarası: rehberdeki telefonu, yoksa saatinin numarası, o da yoksa etkin telefonunun / saatinin
 * cihaz kaydındaki numarası. Çağıran her kullanımı denetler; log'a yazılmaz.
 */
export async function personNumber(q: Pick<Db, 'select'>, personId: string): Promise<string | null> {
  const rows = await chainContacts(q, personId);
  const own = rows.find((r) => r.role === 'ELDER') ?? rows.find((r) => r.role === 'WATCH');
  if (own) return own.phoneE164;
  if (!UUID.test(personId)) return null;
  const devices = await q
    .select({ kind: device.kind, number: device.voiceNumber })
    .from(device)
    .where(and(eq(device.protectedPersonId, personId), isNull(device.revokedAt), isNotNull(device.voiceNumber)));
  return (devices.find((d) => d.kind.endsWith('_PHONE')) ?? devices[0])?.number ?? null;
}
