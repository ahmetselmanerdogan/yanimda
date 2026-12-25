import { type SQL, sql } from 'drizzle-orm';

import { unclaimedEvent } from '../metrics/operators';

/** Taranan olayların bir satırı (LadderService.sweep). Zamanlar sürücüye göre Date ya da metin. */
export interface SweepRow {
  id: string;
  type: string;
  priority: number;
  state: string;
  person: string;
  operator_id: string | null;
  /** SLA saatlerinin başlangıcı: max(kuyruğa İLK giriş, yükseltme anı). Kuyruğa geri dönüş saati sıfırlamaz. */
  since: Date | string | null;
  /** Kuyrukta ya da kabul edilmemiş teklifte (metrics/operators.ts `unclaimedEvent`). */
  unclaimed: boolean;
  /** Son üstlenme (teklifse kabul) anı; bekleyen teklifte null. */
  claimed_at: Date | string | null;
  /**
   * Kişinin kendisine (saat, telefon, sesli cihaz) `since`'ten sonra ulaşıldı VE durumu değerlendirildi (iyi / acil).
   * Değerlendirmesiz "ulaşıldı" (konuşamıyor, hat kesildi) 112 süresini durdurmaz.
   */
  reached: boolean;
  /** Bir adım arandı ya da operatör bu olayın gelen aramasını açtı. */
  called: boolean;
  /** Acil teyidinin anı (adım sonucu EMERGENCY ya da CONFIRMED_EMERGENCY geçişi). */
  emergency_at: Date | string | null;
  /** 112 adımı `ringing112Since`'ten sonra başlatıldı, sonucu bekleniyor. */
  calling_112: boolean;
}

/** Gerçek, henüz 112 bildirimi yapılmamış olaylar ve gecikme ölçümleri. */
export const sweepRows = (now: Date, calling112Since: Date): SQL => sql`
  WITH ev AS (
    SELECT e.id, e.type, e.priority, e.state, e.protected_person_id, e.operator_id,
           ${unclaimedEvent(now)} AS unclaimed,
           greatest((SELECT min(t.at) FROM event.transition t
                     WHERE t.event_id = e.id AND t.to_state = 'OPERATOR_QUEUE'), e.escalated_at) AS since
    FROM event.event e
    WHERE e.state IN ('OPERATOR_QUEUE', 'OPERATOR_ASSIGNED', 'CONTACT_CHAIN', 'CONFIRMED_EMERGENCY') AND NOT e.is_test
      AND NOT EXISTS (SELECT 1 FROM event.dispatch d WHERE d.event_id = e.id)
  ), step AS (
    SELECT r.event_id, s.* FROM chain.chain_run r JOIN chain.chain_step s ON s.run_id = r.id
    WHERE r.event_id IN (SELECT id FROM ev)
  )
  SELECT ev.id::text AS id, ev.type, ev.priority, ev.state, ev.protected_person_id AS person, ev.operator_id, ev.since,
    ev.unclaimed,
    CASE WHEN EXISTS (SELECT 1 FROM event.assignment a WHERE a.event_id = ev.id AND a.outcome IS NULL) THEN NULL
         ELSE greatest(
           (SELECT max(t.at) FROM event.transition t WHERE t.event_id = ev.id AND t.to_state = 'OPERATOR_ASSIGNED'),
           (SELECT max(a.decided_at) FROM event.assignment a
            WHERE a.event_id = ev.id AND a.operator_id = ev.operator_id AND a.outcome = 'ACCEPTED'),
           ev.since)
    END AS claimed_at,
    EXISTS (SELECT 1 FROM step s WHERE s.event_id = ev.id AND s.target IN ('WATCH', 'ELDER_PHONE', 'VOICE_DEVICE')
            AND s.result = 'REACHED' AND s.assessment IS NOT NULL AND s.completed_at >= ev.since) AS reached,
    (EXISTS (SELECT 1 FROM step s WHERE s.event_id = ev.id AND s.called_at >= ev.since)
     OR EXISTS (SELECT 1 FROM telephony.inbound_call i
                WHERE i.event_id = ev.id AND i.answered_at IS NOT NULL)) AS called,
    coalesce((SELECT min(s.completed_at) FROM step s WHERE s.event_id = ev.id AND s.assessment = 'EMERGENCY'
              AND s.completed_at >= ev.since),
             (SELECT min(t.at) FROM event.transition t WHERE t.event_id = ev.id AND t.to_state = 'CONFIRMED_EMERGENCY'
              AND t.at >= ev.since)) AS emergency_at,
    EXISTS (SELECT 1 FROM step s WHERE s.event_id = ev.id AND s.kind = 'CALL_112' AND s.result IS NULL
            AND s.called_at > ${calling112Since.toISOString()}::timestamptz) AS calling_112
  FROM ev ORDER BY ev.priority, ev.since`;

/** Konumu tazelenecek olay adayı (LadderService.locate). */
export interface LocateRow {
  id: string;
  person: string;
  location: unknown;
  created_at: Date | string;
  source_signal_ids: string[];
  source_device_ids: string[];
}

/**
 * Operatörün önündeki gerçek P1/P2 olaylar (112 süreci sürenler dahil: ekip kişiyi arıyor olabilir), kuyruğa girişten
 * (yükseltmede yükseltme anından) sonra en çok `maxMin` dk. "İyi" teyidi verilen olayda konum istenmez.
 */
export const locateRows = (now: Date, maxMin: number): SQL => sql`
  SELECT e.id::text AS id, e.protected_person_id AS person, e.location, e.created_at, e.source_signal_ids,
         e.source_device_ids
  FROM event.event e
  WHERE e.state IN ('OPERATOR_QUEUE', 'OPERATOR_ASSIGNED', 'CONTACT_CHAIN', 'CONFIRMED_EMERGENCY', 'DISPATCH')
    AND NOT e.is_test AND e.priority <= 2
    AND coalesce(greatest((SELECT min(t.at) FROM event.transition t
                           WHERE t.event_id = e.id AND t.to_state = 'OPERATOR_QUEUE'), e.escalated_at), e.created_at)
        > ${new Date(now.getTime() - maxMin * 60_000).toISOString()}::timestamptz
  ORDER BY e.priority, e.created_at`;
