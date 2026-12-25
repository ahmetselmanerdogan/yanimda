import { and, desc, eq } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';

import type { Db } from '../../db/client';
import { consent } from '../../db/schema';
import type { LegalText } from '../billing/legal-texts';

export type ConsentPurpose =
  | 'KVKK_NOTICE'
  | 'EXPLICIT_CONSENT'
  | 'PRECONTRACT'
  | 'CONTRACT'
  | 'MEDICAL'
  | 'LOCATION'
  | 'HEALTH'
  | 'FAMILY_LOCATION';
export type ConsentChannel = 'WEB' | 'FAMILY_APP' | 'DEVICE' | 'ADMIN';

export interface ConsentEntry {
  personId: string | null;
  subjectKind: 'ELDER' | 'OWNER' | 'MEMBER';
  subjectId: string;
  purpose: ConsentPurpose;
  text: Pick<LegalText, 'version' | 'hash'>;
  channel: ConsentChannel;
  accepted?: boolean;
  appVersion?: string | null;
}

/**
 * T-107 rıza ve sözleşme kaydı (profile.consent): hangi metin (sürüm + sha256), kime, hangi kanaldan. Zaman sunucunun.
 * İşlemle aynı transaction'da yazılır; ad, telefon, e-posta yazılmaz (`subjectId` = OIDC `sub` ya da cihaz kimliği).
 */
export async function recordConsents(tx: Pick<Db, 'insert'>, entries: ConsentEntry[], at: Date): Promise<void> {
  if (!entries.length) return;
  await tx.insert(consent).values(
    entries.map((e) => ({
      id: uuidv7(),
      personId: e.personId,
      subjectKind: e.subjectKind,
      subjectId: e.subjectId,
      purpose: e.purpose,
      textVersion: e.text.version,
      textHash: e.text.hash,
      accepted: e.accepted ?? true,
      channel: e.channel,
      appVersion: e.appVersion ?? null,
      at,
    })),
  );
}

export async function latestConsent(
  db: Pick<Db, 'select'>,
  personId: string,
  purpose: ConsentPurpose,
  subject: { id?: string; kind?: ConsentEntry['subjectKind'] } = {},
) {
  const [r] = await db
    .select()
    .from(consent)
    .where(
      and(
        eq(consent.personId, personId),
        eq(consent.purpose, purpose),
        subject.id ? eq(consent.subjectId, subject.id) : undefined,
        subject.kind ? eq(consent.subjectKind, subject.kind) : undefined,
      ),
    )
    .orderBy(desc(consent.at), desc(consent.id))
    .limit(1);
  return r ?? null;
}
