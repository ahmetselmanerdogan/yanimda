import { BadRequestException, Inject, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { eq, type SQL, sql } from 'drizzle-orm';
import { v7 as uuidv7, validate as isUuid } from 'uuid';

import { fail } from '../../common/catalog-error';
import { redactPii } from '../../common/pii';
import { DB, type Db } from '../../db/client';
import { auditLog, inboundCall, protectedPerson } from '../../db/schema';
import { EventService } from '../event/event.service';
import { InboundService, liveCallbackSql } from './inbound.service';
import { normalizePhone } from './numbers';
import { callStalenessFromEnv, TELEPHONY_ENV } from './telephony.service';

export interface PersonHit {
  personId: string;
  name: string;
  district: string | null;
  phoneMasked: string | null;
}

export const SEARCH_LIMIT = 5;
const MIN_REASON = 5;
const FROM = 'İIıĞğÜüŞşÖöÇçÂâÎîÛû';
const TO = 'iiigguussooccaaiiuu';
/** Türkçe harf ve büyük/küçük farkı gözetmeyen karşılaştırma biçimi (SQL'deki `translate` ile aynı). */
export const foldName = (s: string) =>
  [...s]
    .map((c) => {
      const i = FROM.indexOf(c);
      return i < 0 ? c : TO[i]!;
    })
    .join('')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
const likeEscape = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

/**
 * T-102 (operasyon-3) operatörün elle açtığı yol: arayan rehberde yoksa ("annem düştü" diyen komşu) kişiyi bulur ve
 * olayını açar. Arama gövdede gelir (URL erişim günlüğüne ad ve numara düşmesin); aranan metin denetime de yazılmaz.
 */
@Injectable()
export class OpsService {
  private readonly log = new Logger('Ops');

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(EventService) private readonly events: EventService,
    @Inject(InboundService) private readonly inbound: InboundService,
    @Optional() @Inject(TELEPHONY_ENV) private readonly env: NodeJS.ProcessEnv = process.env,
  ) {}

  /** Operatörün şu an süren gelen araması ya da geri araması (kimliği verilirse yalnız o). */
  private async liveCall(operatorId: string, id: string | undefined, now: Date): Promise<string | null> {
    if (id !== undefined && !isUuid(id)) return null;
    const r = (await this.db.execute(sql`
      SELECT b.id::text AS id FROM telephony.inbound_call b
      WHERE ${id === undefined ? sql`true` : sql`b.id = ${id}`}
        AND ((b.operator_id = ${operatorId} AND b.status IN ('ringing', 'connected'))
             OR (b.callback->>'by' = ${operatorId} AND ${liveCallbackSql(now, callStalenessFromEnv(this.env))}))
      ORDER BY b.created_at DESC LIMIT 1`)) as unknown as { rows: { id: string }[] };
    return r.rows[0]?.id ?? null;
  }

  /** Arayan numaranın kayıtlı olduğu kişiler (aynı numara birden çok kişide; inbound.service match). */
  private async candidatesOf(inboundId: string): Promise<string[]> {
    const [r] = await this.db
      .select({ ids: inboundCall.candidateIds })
      .from(inboundCall)
      .where(eq(inboundCall.id, inboundId));
    return r?.ids ?? [];
  }

  /**
   * Kişi arama: telefonun son 4 hanesi (ya da tam numara) veya adın herhangi bir kelimesinin ilk 3+ harfi. En çok 5
   * sonuç; numara maskeli. Süren araması olmayan operatör gerekçe yazar. `q` boşsa süren aramanın adayları döner.
   */
  async search(
    operatorId: string,
    b: { q?: string; inboundId?: string; reason?: string },
    now = new Date(),
  ): Promise<{ items: PersonHit[] }> {
    const inboundId = b.inboundId ? await this.liveCall(operatorId, b.inboundId, now) : null;
    const reason = (b.reason ?? '').trim();
    if (!inboundId && reason.length < MIN_REASON) throw fail(BadRequestException, 'O-ERR-SEARCH-REASON');

    const q = b.q ?? '';
    const digits = q.replace(/[\s\-().]/g, '');
    const phone = /^\+?\d+$/.test(digits);
    const e164 = phone ? normalizePhone(digits) : null;
    const name = foldName(q);
    const candidates = !q && inboundId ? await this.candidatesOf(inboundId) : [];
    let where: SQL;
    if (candidates.length)
      where = sql`p.id::text IN (${sql.join(
        candidates.map((c) => sql`${c}`),
        sql`, `,
      )})`;
    else if (e164) where = sql`n.phone = ${e164}`;
    else if (/^\d{4}$/.test(digits)) where = sql`right(n.phone, 4) = ${digits}`;
    else if (!phone && name.replace(/[^\p{L}]/gu, '').length >= 3)
      where = sql`(' ' || lower(translate(p.display_name, ${FROM}, ${TO}))) LIKE ${`% ${likeEscape(name)}%`}`;
    else throw fail(BadRequestException, 'O-ERR-SEARCH-QUERY');

    const r = (await this.db.execute(sql`
      WITH numbers AS (
        SELECT protected_person_id AS person, phone_e164 AS phone, (role <> 'ELDER')::int AS ord
        FROM profile.contact WHERE role IN ('ELDER', 'WATCH') AND active
        UNION ALL
        SELECT protected_person_id::text, voice_number, 2 FROM device.device
        WHERE voice_number IS NOT NULL AND revoked_at IS NULL AND protected_person_id IS NOT NULL
      )
      SELECT p.id::text AS id, p.display_name AS name, p.district,
             (SELECT m.phone FROM numbers m WHERE m.person = p.id::text ORDER BY m.ord LIMIT 1) AS phone
      FROM profile.protected_person p
      WHERE EXISTS (SELECT 1 FROM (SELECT 1) one LEFT JOIN numbers n ON n.person = p.id::text WHERE ${where})
      ORDER BY p.display_name, p.id LIMIT ${SEARCH_LIMIT}`)) as unknown as {
      rows: { id: string; name: string; district: string | null; phone: string | null }[];
    };
    await this.db.insert(auditLog).values({
      actorKind: 'OPERATOR',
      actorId: operatorId,
      action: 'profile.search',
      entityType: inboundId ? 'inbound_call' : 'operator',
      entityId: inboundId ?? operatorId,
      data: {
        by: candidates.length ? 'candidates' : phone ? 'phone' : 'name',
        results: r.rows.length,
        ...(reason ? { reason: redactPii(reason).slice(0, 200) } : {}),
      },
    });
    return {
      items: r.rows.map((x) => ({
        personId: x.id,
        name: x.name,
        district: x.district,
        phoneMasked: x.phone ? `*** *** ** ${x.phone.slice(-2)}` : null,
      })),
    };
  }

  /**
   * Elle olay: P1, çağıran operatörde. Kişinin açık olayı varsa yenisi açılmaz, alarm ona eklenir; onu başka operatör
   * yürütüyorsa elinden alınmaz (konsolu yeni alarmla uyarılır). Operatörün süren, olaysız araması olaya bağlanır;
   * arayanın rolü yalnız aynı kişinin rehberindense kalır. Eşleşmemiş arayan "kişinin kendisiyle konuşuldu" sayılmaz.
   */
  async manual(
    operatorId: string,
    b: { personId: string; type: 'SOS' | 'FALL'; reason: string },
    now = new Date(),
  ): Promise<{ eventId: string }> {
    const reason = (b.reason ?? '').trim();
    if (reason.length < MIN_REASON) throw fail(BadRequestException, 'O-ERR-MANUAL-REASON');
    const [p] = isUuid(b.personId)
      ? await this.db.select({ id: protectedPerson.id }).from(protectedPerson).where(eq(protectedPerson.id, b.personId))
      : [];
    if (!p) throw fail(NotFoundException, 'O-ERR-PERSON-NOT-FOUND');
    const { eventId, created } = await this.events.raiseManual(p.id, b.type, `manual:${uuidv7()}`, reason);
    const mine = await this.inbound.takeEvent(eventId, operatorId, now);
    await this.db.insert(auditLog).values({
      actorKind: 'OPERATOR',
      actorId: operatorId,
      action: 'event.manual_created',
      entityType: 'event',
      entityId: eventId,
      data: { type: b.type, created, assigned: mine },
    });
    const call = await this.liveCall(operatorId, undefined, now);
    if (call)
      await this.db
        .update(inboundCall)
        .set({
          eventId,
          protectedPersonId: p.id,
          callerRole: sql`CASE WHEN ${inboundCall.protectedPersonId} = ${p.id} THEN ${inboundCall.callerRole} END`,
          callerEnc: null,
          callerExpiresAt: null,
          candidateIds: null,
          updatedAt: now,
        })
        .where(sql`${inboundCall.id} = ${call} AND ${inboundCall.eventId} IS NULL`);
    this.log.log(`Olay elle açıldı (olay=${eventId}, yeni=${created})`);
    return { eventId };
  }
}
