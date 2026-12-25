import { Inject, Injectable, Logger, type OnApplicationShutdown, type OnModuleInit, Optional } from '@nestjs/common';
import { sql } from 'drizzle-orm';

import { safeError } from '../../common/safe-error';
import { DB, type Db } from '../../db/client';
import { EventService } from '../event/event.service';

export const SYNTHETIC_ENV = Symbol('SYNTHETIC_ENV');
/** Sentetik testi üstlenip kapatan sistem kimliği (operatör değildir; metrik ve kartlara girmez). */
export const SYNTHETIC_ACTOR = 'system:synthetic';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface SyntheticStatus {
  eventId: string | null;
  queuedAt: string | null;
  closedAt: string | null;
}

/**
 * E5 (T-104) sentetik sonda. `SYNTHETIC_PERSON_IDS` kişilerinin TEST olayı gerçek cihaz yolundan geçer (sinyal →
 * outbox → motor → kuyruk) ama operatörün önüne çıkmaz: kuyruk görünümünden ve otomatik atamadan düşer, kuyruğa
 * girdiği an ölçülür ve bir saniye içinde kapatılır.
 *
 * Güvenlik: yalnız `is_test` olaylar. Listeye yanlışlıkla gerçek bir kişi yazılsa da SOS / düşme görünür kalır ve
 * kapatılmaz.
 */
@Injectable()
export class SyntheticService implements OnModuleInit, OnApplicationShutdown {
  private readonly log = new Logger('Synthetic');
  private readonly ids: string[];
  private timer?: NodeJS.Timeout;
  private busy = false;

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(EventService) private readonly events: EventService,
    @Optional() @Inject(SYNTHETIC_ENV) env: NodeJS.ProcessEnv = process.env,
  ) {
    this.ids = (env.SYNTHETIC_PERSON_IDS ?? '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter((s) => UUID.test(s));
  }

  onModuleInit() {
    if (!this.ids.length) return;
    this.timer = setInterval(() => {
      if (this.busy) return;
      this.busy = true;
      this.closeQueued()
        .catch((e) => this.log.error(`Sentetik test kapatılamadı: ${safeError(e)}`))
        .finally(() => (this.busy = false));
    }, 1000);
    this.timer.unref();
  }
  onApplicationShutdown() {
    clearInterval(this.timer);
  }

  owns(personId: string): boolean {
    return this.ids.includes(personId.toLowerCase());
  }

  /** SQL koşulu: `e` takma adlı olay sentetik bir test mi. */
  private get isSynthetic() {
    return sql`(e.is_test AND e.protected_person_id IN (${sql.join(
      this.ids.map((i) => sql`${i}`),
      sql`, `,
    )}))`;
  }

  /** Verilen olaylardan sentetik test olanlar (kuyruk görünümü bunları düşürür). Kişi yapılandırılmamışsa sorgu yok. */
  async among(rows: { eventId: string; isTest: boolean }[]): Promise<Set<string>> {
    const ids = rows.filter((r) => r.isTest).map((r) => r.eventId);
    if (!this.ids.length || !ids.length) return new Set();
    const r = (await this.db.execute(sql`
      SELECT e.id::text AS id FROM event.event e
      WHERE ${this.isSynthetic} AND e.id IN (${sql.join(
        ids.map((i) => sql`${i}::uuid`),
        sql`, `,
      )})`)) as unknown as { rows: { id: string }[] };
    return new Set(r.rows.map((x) => x.id));
  }

  /** Kuyruktaki sentetik testleri kapatır. Birden çok süreç aynı anda koşabilir (olay satırı kilitli). */
  async closeQueued(): Promise<number> {
    if (!this.ids.length) return 0;
    const r = (await this.db.execute(sql`
      SELECT e.id::text AS id FROM event.event e
      WHERE ${this.isSynthetic}
        AND (e.state = 'OPERATOR_QUEUE' OR (e.state = 'OPERATOR_ASSIGNED' AND e.operator_id = ${SYNTHETIC_ACTOR}))
      LIMIT 20`)) as unknown as { rows: { id: string }[] };
    let closed = 0;
    for (const { id } of r.rows) {
      try {
        await this.events.operate(id, SYNTHETIC_ACTOR, async (c) => c.finish('TEST'), { claim: true });
        closed++;
      } catch (e) {
        // Başka süreç kapattı (409) ya da geçici hata: sonraki turda yeniden bakılır.
        this.log.debug(`Sentetik test atlandı: ${safeError(e)}`);
      }
    }
    return closed;
  }

  /** Sondanın kendi TEST sinyalinden doğan olay: ne zaman kuyruğa girdi, ne zaman kapandı. */
  async status(deviceId: string, key: string): Promise<SyntheticStatus> {
    const r = (await this.db.execute(sql`
      SELECT e.id::text AS id, e.closed_at,
             (SELECT min(t.at) FROM event.transition t WHERE t.event_id = e.id AND t.to_state = 'OPERATOR_QUEUE') AS queued_at
      FROM event.event e
      WHERE e.is_test AND ${key} = ANY(e.source_signal_ids)
        AND EXISTS (SELECT 1 FROM signal.signal s WHERE s.idempotency_key = ${key} AND s.device_id = ${deviceId}
                      AND s.protected_person_id = e.protected_person_id)
      LIMIT 1`)) as unknown as {
      rows: { id: string; closed_at: Date | string | null; queued_at: Date | string | null }[];
    };
    const iso = (v: Date | string | null | undefined) => (v ? new Date(v).toISOString() : null);
    const e = r.rows[0];
    return { eventId: e?.id ?? null, queuedAt: iso(e?.queued_at), closedAt: iso(e?.closed_at) };
  }
}
