import type { StepTriage, TriageAnswer } from '@yanimda/contracts';
import { sql } from 'drizzle-orm';

import type { Db, Tx } from '../../db/client';
import type { RawLocation } from './location';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** T-105 zincir ve 112 betiği için kişi bilgisi (sağlık verisi, kapı notu ve numara yok). */
export interface PersonFacts {
  displayName: string;
  /** Resmi ad (profil modülünün `full_name` sütunu); yoksa görünen ad okunur. */
  fullName: string | null;
  birthYear: number | null;
  address: string | null;
  city: string | null;
  home: { lat: number; lng: number } | null;
  timezone: string;
  /** S5.9 işitme / konuşma güçlüğü. */
  impaired: boolean;
  /** S4.10 "hastanede / seyahatte" (süresi geçmemişse). */
  hold: { reason: 'TRAVEL' | 'HOSPITAL'; until: string } | null;
}

export const DEFAULT_TZ = 'Europe/Istanbul';

/** Profil yoksa (simülatör kimliği) null. `full_name` sütunu henüz yoksa da çalışsın diye satır JSON'undan okunur. */
export async function personFacts(q: Db | Tx, personId: string, now: Date): Promise<PersonFacts | null> {
  if (!UUID.test(personId)) return null;
  const r = (await q.execute(sql`
    SELECT p.display_name, to_jsonb(p) ->> 'full_name' AS full_name, p.birth_year, p.address_line, p.district, p.city,
           p.lat, p.lng, p.timezone, p.hearing_speech_impaired AS impaired, p.hold_mode, p.hold_until
    FROM profile.protected_person p WHERE p.id = ${personId}::uuid`)) as unknown as {
    rows: {
      display_name: string;
      full_name: string | null;
      birth_year: number | null;
      address_line: string | null;
      district: string | null;
      city: string | null;
      lat: number | null;
      lng: number | null;
      timezone: string | null;
      impaired: boolean;
      hold_mode: 'TRAVEL' | 'HOSPITAL' | null;
      hold_until: Date | string | null;
    }[];
  };
  const p = r.rows[0];
  if (!p) return null;
  const until = p.hold_until ? new Date(p.hold_until) : null;
  return {
    displayName: p.display_name,
    fullName: p.full_name?.trim() || null,
    birthYear: p.birth_year,
    address: p.address_line ? [p.address_line, p.district, p.city].filter(Boolean).join(', ') : null,
    city: p.city?.trim() || null,
    home: p.lat !== null && p.lng !== null ? { lat: p.lat, lng: p.lng } : null,
    timezone: p.timezone ?? DEFAULT_TZ,
    impaired: !!p.impaired,
    hold: p.hold_mode && until && until > now ? { reason: p.hold_mode, until: until.toISOString() } : null,
  };
}

/**
 * Olay konumunun ölçüm anı. Birleştirme (T-088) `at` yazar; olayı açan sinyalin konumunda `at` yoktur: sinyalin kendi
 * zamanı alınır (saat çevrimdışıyken biriken SOS dakikalar sonra gelebilir; konum o kadar eskidir). Sinyal anahtarı
 * cihaza göre tekildir (H13): başka kişinin ya da cihazın aynı anahtarlı sinyali okunmaz.
 */
export async function measuredAt(
  q: Db | Tx,
  ev: {
    protectedPersonId: string;
    location?: unknown;
    createdAt: string;
    sourceSignalIds: string[];
    sourceDeviceIds: string[];
  },
): Promise<Date> {
  const at = (ev.location as (RawLocation & { at?: string }) | undefined)?.at;
  if (at) return new Date(at);
  const created = new Date(ev.createdAt);
  const first = ev.sourceSignalIds[0];
  if (!first) return created;
  const r = (await q.execute(sql`
    SELECT time FROM signal.signal
    WHERE idempotency_key = ${first} AND protected_person_id = ${ev.protectedPersonId}
    ORDER BY device_id = ${ev.sourceDeviceIds[0] ?? ''} DESC, time LIMIT 1`)) as unknown as {
    rows: { time: Date | string }[];
  };
  const sent = r.rows[0] ? new Date(r.rows[0].time) : created;
  return sent < created ? sent : created;
}

export const TRIAGE_KEYS = ['conscious', 'breathing', 'bleedingOrPain', 'fell'] as const;
const ANSWERS: TriageAnswer[] = ['YES', 'NO', 'UNKNOWN'];

export function isTriage(v: unknown): v is StepTriage {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  return (
    Object.keys(o).every((k) => (TRIAGE_KEYS as readonly string[]).includes(k)) &&
    TRIAGE_KEYS.every((k) => ANSWERS.includes(o[k] as TriageAnswer))
  );
}

/** Adımlardaki son bilinen cevaplar (sonraki adım öncekini düzeltir; "bilinmiyor" bilineni silmez). */
export function latestTriage(steps: { triage?: StepTriage }[]): StepTriage {
  const out: StepTriage = { conscious: 'UNKNOWN', breathing: 'UNKNOWN', bleedingOrPain: 'UNKNOWN', fell: 'UNKNOWN' };
  for (const s of steps) for (const k of TRIAGE_KEYS) if (s.triage && s.triage[k] !== 'UNKNOWN') out[k] = s.triage[k];
  return out;
}
