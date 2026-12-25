import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';

import { fail } from '../../common/catalog-error';
import type { Db, Tx } from '../../db/client';
import { auditLog, contact } from '../../db/schema';
import {
  type Actor,
  type ContactInput,
  type ContactRole,
  listContacts,
  MAX_CONTACTS,
  parseContacts,
  replaceContacts,
} from './contacts';

/**
 * T-107 aranacak kişileri tek tek yönetme (ekle, düzelt, sil, sırala) ve kişinin listeden kendisinin çıkması.
 * Doğrulama ve yazma `contacts.ts` `replaceContacts` üzerindendir; burada kayıtların kimliği, "çıktı" durumu ve SMS
 * bilgisi numaraya göre korunur (eski uygulamanın liste yazan PUT'u da bu yoldan geçer).
 *
 * Çıkan kişi (`active=false`) silinmez, önceliği 101'den başlar ve anahtar sahibi sayılmaz: zincir 1–5'i ve anahtar
 * sahibini arar, çıkan kişi aranmaz. Numara log'a ve denetim kaydına yazılmaz.
 */
const INACTIVE_BASE = 100;
const E164 = /^\+[1-9]\d{6,14}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** "Sizi ekledi" SMS'i yalnız yakın ve komşuya: ELDER / WATCH kişinin kendi numarasıdır. */
const NOTICE_ROLES: readonly string[] = ['CONTACT', 'NEIGHBOR'];

type Row = typeof contact.$inferSelect;

export interface ContactItem {
  id: string;
  name: string | null;
  relation: string | null;
  phoneMasked: string;
  role: ContactRole;
  hasKey: boolean;
  arrivalMin: number | null;
  reachableHours: string | null;
  /** false: kişi SMS'teki bağlantıyla listeden çıktı, aranmaz. */
  active: boolean;
  // Eski uygulama sürümlerinin okuduğu alanlar.
  priority: number;
  displayName: string | null;
  phoneLast2: string;
}

const inputOf = (r: Row): ContactInput & { relation: string | null } => ({
  role: r.role as ContactRole,
  priority: r.priority,
  ...(r.displayName ? { displayName: r.displayName } : {}),
  phone: r.phoneE164,
  hasKey: r.hasKey,
  arrivalMin: r.arrivalMin,
  reachableHours: r.reachableHours,
  relation: r.relation,
});

/**
 * Üretimde yalnız açıkça `CONTACT_NOTICE=on` ile: SMS "çıkarsanız sizi aramayız" sözünü taşır. Rehberi okuyan bütün
 * sorgular `active` süzer (test: contact-active.spec.ts). Üretim dışında varsayılan açık.
 */
export const contactNoticeEnabled = (env: NodeJS.ProcessEnv = process.env) =>
  env.CONTACT_NOTICE ? env.CONTACT_NOTICE === 'on' : (env.NODE_ENV ?? process.env.NODE_ENV) !== 'production';

const lock = (tx: Tx, personId: string) =>
  tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`contacts:${personId}`}))`);
const rowsOf = (tx: Pick<Db, 'select'>, personId: string) =>
  tx.select().from(contact).where(eq(contact.protectedPersonId, personId));

/** Yakınlar 1..n ardışık sırada, diğer roller 1; çıkmış kayıtlar listeye girmez. */
function ordered(rows: (ContactInput & { relation?: string | null })[]) {
  let n = 0;
  return rows
    .slice()
    .sort((a, b) => (a.priority ?? 99) - (b.priority ?? 99))
    .map((r) => ({ ...r, priority: r.role === 'CONTACT' ? ++n : 1 }));
}

/**
 * Listeyi yazar; kimlikler ve durumlar numaraya göre korunur. Yeni numara varsa kişiye bilgi SMS'i sıraya girer
 * (`notice_due`; gönderen contact-notice.service.ts).
 */
async function write(
  tx: Tx,
  personId: string,
  input: (ContactInput & { relation?: string | null })[],
  actor: Actor,
  before: Row[],
) {
  const inactive = before.filter((r) => !r.active);
  // Çıkmış kişi eski uygulamanın listesinde yeniden gelirse etkinleşmez. ELDER / WATCH kişinin kendi hattıdır: ortak ev
  // telefonunda yakın çıktı diye yaşlının numarası silinmez.
  const kept = input.filter((x) => !(NOTICE_ROLES.includes(x?.role) && inactive.some((r) => r.phoneE164 === x?.phone)));
  if (kept.length !== input.length) parseContacts(input); // sıra yeniden verilmeden önce biçim denetlensin
  const wanted = kept.length === input.length ? input : ordered(kept);
  const res = await replaceContacts(tx as unknown as Db, personId, wanted, actor);
  const after = await rowsOf(tx, personId);
  const free = before.filter((r) => r.active);
  for (const row of after) {
    const i = free.findIndex((r) => r.phoneE164 === row.phoneE164 && r.role === row.role);
    const k = i >= 0 ? i : free.findIndex((r) => r.phoneE164 === row.phoneE164);
    const old = k >= 0 ? free.splice(k, 1)[0] : undefined;
    const given = wanted.find((x) => x.role === row.role && x.phone === row.phoneE164);
    const relation = given && 'relation' in given ? (given.relation ?? null) : (old?.relation ?? null);
    await tx
      .update(contact)
      .set(
        old
          ? { id: old.id, createdAt: old.createdAt, noticeDue: old.noticeDue, noticeSentAt: old.noticeSentAt, relation }
          : { noticeDue: NOTICE_ROLES.includes(row.role) && contactNoticeEnabled(), relation },
      )
      .where(eq(contact.id, row.id));
  }
  if (inactive.length)
    await tx.insert(contact).values(inactive.map((r, i) => ({ ...r, priority: INACTIVE_BASE + 1 + i })));
  return { count: res.count };
}

/** PUT …/contacts (eski uygulama): liste bütün olarak değişir. Boş liste reddedilir: kimse aranmaz hâle gelmesin. */
export async function replaceAll(db: Db, personId: string, input: unknown, actor: Actor) {
  if (!Array.isArray(input)) throw fail(BadRequestException, 'A-ERR-LIST-EXPECTED');
  if (!input.length) throw fail(BadRequestException, 'F-ERR-CONTACTS-EMPTY');
  return db.transaction(async (tx) => {
    await lock(tx, personId);
    return write(tx, personId, input as ContactInput[], actor, await rowsOf(tx, personId));
  });
}

function fields(body: unknown): Record<string, unknown> {
  if (!body || typeof body !== 'object' || Array.isArray(body))
    throw fail(BadRequestException, 'A-ERR-OBJECT-EXPECTED');
  return body as Record<string, unknown>;
}
function text(v: unknown, field: string, max: number): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'string') throw fail(BadRequestException, 'A-ERR-FIELD-TEXT', { field });
  if (v.trim().length > max) throw fail(BadRequestException, 'A-ERR-FIELD-MAX', { field, max });
  return v.trim() || null;
}
function phoneOf(v: unknown): string {
  if (typeof v !== 'string' || !E164.test(v)) throw fail(BadRequestException, 'A-ERR-FIELD-E164', { field: 'phone' });
  return v;
}
const extras = (b: Record<string, unknown>) => ({
  ...('hasKey' in b ? { hasKey: b.hasKey as boolean } : {}),
  ...('arrivalMin' in b ? { arrivalMin: b.arrivalMin as number | null } : {}),
  ...('reachableHours' in b ? { reachableHours: b.reachableHours as string | null } : {}),
});

export async function addContact(db: Db, personId: string, body: unknown, actor: Actor): Promise<ContactItem> {
  const b = fields(body);
  const name = text(b.name, 'name', 100);
  if (!name) throw fail(BadRequestException, 'A-ERR-FIELD-REQUIRED', { field: 'name' });
  const phone = phoneOf(b.phone);
  const role = (b.role ?? 'CONTACT') as ContactRole;
  return db.transaction(async (tx) => {
    await lock(tx, personId);
    const before = await rowsOf(tx, personId);
    const same = before.find((r) => r.phoneE164 === phone && (!r.active || r.role === role));
    if (same) throw fail(ConflictException, same.active ? 'F-ERR-CONTACT-EXISTS' : 'F-ERR-CONTACT-OPTED-OUT');
    const list = ordered(before.filter((r) => r.active).map(inputOf));
    const priority = role === 'CONTACT' ? list.filter((r) => r.role === 'CONTACT').length + 1 : 1;
    if (priority > MAX_CONTACTS) throw fail(BadRequestException, 'F-ERR-CONTACT-MAX', { max: MAX_CONTACTS });
    const item = { role, priority, displayName: name, phone, relation: text(b.relation, 'relation', 50), ...extras(b) };
    await write(tx, personId, [...list, item], actor, before);
    return (await items(tx, personId)).find((c) => c.role === role && c.priority === priority)!;
  });
}

/** Verilen alanları değiştirir; numara verilmezse eskisi kalır. */
export async function patchContact(
  db: Db,
  personId: string,
  contactId: string,
  body: unknown,
  actor: Actor,
): Promise<ContactItem> {
  const b = fields(body);
  return db.transaction(async (tx) => {
    await lock(tx, personId);
    const before = await rowsOf(tx, personId);
    const row = find(before, contactId);
    if (!row.active) throw fail(ConflictException, 'F-ERR-CONTACT-OPTED-OUT');
    const phone = b.phone === undefined || b.phone === null || b.phone === '' ? row.phoneE164 : phoneOf(b.phone);
    const clash = before.find((r) => r.id !== row.id && r.phoneE164 === phone && (!r.active || r.role === row.role));
    if (clash) throw fail(ConflictException, clash.active ? 'F-ERR-CONTACT-EXISTS' : 'F-ERR-CONTACT-OPTED-OUT');
    const name = 'name' in b ? text(b.name, 'name', 100) : row.displayName;
    if (!name) throw fail(BadRequestException, 'A-ERR-FIELD-REQUIRED', { field: 'name' });
    const next = {
      ...inputOf(row),
      displayName: name,
      phone,
      ...('relation' in b ? { relation: text(b.relation, 'relation', 50) } : {}),
      ...extras(b),
    };
    // Numara değiştiyse yeni kişidir: kimliği ve SMS durumu eskisinden gelmez.
    const list = before.filter((r) => r.active).map((r) => (r.id === row.id ? next : inputOf(r)));
    await write(tx, personId, ordered(list), actor, before);
    const after = await items(tx, personId);
    return after.find((c) => c.role === row.role && (row.role !== 'CONTACT' || c.priority === rankOf(before, row)))!;
  });
}

const rankOf = (rows: Row[], row: Row) =>
  rows.filter((r) => r.active && r.role === 'CONTACT' && r.priority <= row.priority).length;

export async function deleteContact(db: Db, personId: string, contactId: string, actor: Actor): Promise<void> {
  await db.transaction(async (tx) => {
    await lock(tx, personId);
    const before = await rowsOf(tx, personId);
    const row = find(before, contactId);
    if (!row.active) {
      await tx.delete(contact).where(eq(contact.id, row.id));
      await auditSet(tx, actor, 'profile.contact_removed', personId, { contactId: row.id, optedOut: true });
      return;
    }
    // Son yakın silinemez: zincirin arayacağı kimse kalmaz.
    const left = before.filter((r) => r.active && r.id !== row.id);
    if (row.role === 'CONTACT' && !left.some((r) => r.role === 'CONTACT'))
      throw fail(BadRequestException, 'F-ERR-CONTACTS-EMPTY');
    await write(
      tx,
      personId,
      ordered(left.map(inputOf)),
      actor,
      before.filter((r) => r.id !== row.id),
    );
  });
}

/** Yakınların (CONTACT) arama sırası: etkin yakınların tamamı birer kez. */
export async function orderContacts(db: Db, personId: string, body: unknown, actor: Actor): Promise<ContactItem[]> {
  const ids = fields(body).ids;
  return db.transaction(async (tx) => {
    await lock(tx, personId);
    const before = await rowsOf(tx, personId);
    const mine = before.filter((r) => r.active && r.role === 'CONTACT');
    if (
      !Array.isArray(ids) ||
      ids.length !== mine.length ||
      new Set(ids).size !== ids.length ||
      !mine.every((r) => ids.includes(r.id))
    )
      throw fail(BadRequestException, 'F-ERR-CONTACT-ORDER');
    const list = before
      .filter((r) => r.active)
      .map((r) => ({ ...inputOf(r), priority: r.role === 'CONTACT' ? ids.indexOf(r.id) + 1 : 1 }));
    await write(tx, personId, list, actor, before);
    return items(tx, personId);
  });
}

function find(rows: Row[], id: string): Row {
  const row = rows.find((r) => r.id === id.toLowerCase());
  if (!row) throw fail(NotFoundException, 'F-ERR-CONTACT-NOT-FOUND');
  return row;
}

/** Numaranın yalnız ülke kodu ve son 2 hanesi görünür: +90 ••• ••• •• 12. */
export const maskPhone = (e164: string) =>
  `${e164.startsWith('+90') ? '+90' : e164.startsWith('+1') ? '+1' : '+'} ••• ••• •• ${e164.slice(-2)}`;

export async function items(db: Pick<Db, 'select'>, personId: string): Promise<ContactItem[]> {
  const views = await listContacts(db as Db, personId);
  const rows = new Map((await rowsOf(db, personId)).map((r) => [r.id, r]));
  return views
    .map((v) => {
      const r = rows.get(v.id)!;
      return {
        id: v.id,
        name: v.displayName,
        relation: r.relation,
        phoneMasked: maskPhone(r.phoneE164),
        role: v.role,
        hasKey: v.hasKey,
        arrivalMin: v.arrivalMin,
        reachableHours: v.reachableHours,
        active: r.active,
        priority: v.priority,
        displayName: v.displayName,
        phoneLast2: v.phoneLast2,
      };
    })
    .sort((a, b) => Number(b.active) - Number(a.active));
}

// ---- kişinin kendisi çıkar ----

export interface OptOut {
  personId: string;
  contactId: string;
  /** Aileye bildirimde gösterilecek ad (rehberdeki). */
  name: string | null;
  countLeft: number;
}

/** Satırı kapatır (silmez). Zaten çıkmış ya da silinmişse null: bağlantı bir kez çalışır. */
export async function optOut(tx: Tx, contactId: string): Promise<OptOut | null> {
  if (!UUID.test(contactId)) return null;
  const [peek] = await tx
    .select({ personId: contact.protectedPersonId })
    .from(contact)
    .where(eq(contact.id, contactId));
  if (!peek) return null;
  await lock(tx, peek.personId);
  const rows = await rowsOf(tx, peek.personId);
  const row = rows.find((r) => r.id === contactId);
  if (!row?.active) return null;
  const top = Math.max(INACTIVE_BASE, ...rows.filter((r) => !r.active).map((r) => r.priority));
  // Anahtar sahibi önceliğe bakılmadan aranır: çıkan kişi o listeden de düşer.
  const off = { active: false, noticeDue: false, hasKey: false, arrivalMin: null };
  await tx
    .update(contact)
    .set({ ...off, priority: top + 1 })
    .where(eq(contact.id, contactId));
  // Aynı numara başka rolde de kayıtlıysa (yakın + komşu) o da çıkar.
  const twins = rows.filter(
    (r) => r.active && r.id !== row.id && r.phoneE164 === row.phoneE164 && NOTICE_ROLES.includes(r.role),
  );
  for (const [i, tw] of twins.entries())
    await tx
      .update(contact)
      .set({ ...off, priority: top + 2 + i })
      .where(eq(contact.id, tw.id));
  // Kalan yakınlar 1'den sıralanır: zincir CALL_CONTACT:1'i boş bulmasın.
  const gone = new Set([row.id, ...twins.map((x) => x.id)]);
  const left = rows
    .filter((r) => r.active && r.role === 'CONTACT' && !gone.has(r.id))
    .sort((a, b) => a.priority - b.priority);
  for (const [i, r] of left.entries())
    if (r.priority !== i + 1)
      await tx
        .update(contact)
        .set({ priority: i + 1 })
        .where(eq(contact.id, r.id));
  return { personId: peek.personId, contactId: row.id, name: row.displayName, countLeft: left.length };
}

/** SMS gönderilecek yeni kayıtlar. */
export const dueNotices = (db: Pick<Db, 'select'>, limit = 50) =>
  db
    .select()
    .from(contact)
    .where(
      and(
        eq(contact.noticeDue, true),
        eq(contact.active, true),
        isNull(contact.noticeSentAt),
        inArray(contact.role, [...NOTICE_ROLES]),
      ),
    )
    .limit(limit);

function auditSet(tx: Tx, actor: Actor, action: string, personId: string, data: Record<string, unknown>) {
  return tx.insert(auditLog).values({
    actorKind: actor.kind,
    actorId: actor.id ?? null,
    action,
    entityType: 'protected_person',
    entityId: personId,
    data,
  });
}
