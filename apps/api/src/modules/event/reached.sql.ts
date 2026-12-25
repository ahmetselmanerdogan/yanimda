import { type SQL, sql } from 'drizzle-orm';

/**
 * Alarm saatinin başlangıcı (`e`: event.event): max(kuyruğa İLK giriş, yükseltme anı). Kuyruğa geri dönüş saati
 * sıfırlamaz; olay yeni bir alarma yükselirse saat baştan başlar.
 */
export const alarmSince = sql`greatest((SELECT min(t.at) FROM event.transition t
  WHERE t.event_id = e.id AND t.to_state = 'OPERATOR_QUEUE'), e.escalated_at)`;

/**
 * "Kişiye ulaşıldı"nın tek tanımı (T-113). 112 süresi taraması, kapanış denetimi, olay görünümündeki `personReached`,
 * kuyruk satırı ve geri sayım bunu kullanır. `since`'ten (yeni alarm) sonraki şunlardan biri:
 *  - kişinin saatine / telefonuna / sesli cihazına adım ulaşıldı VE durumu değerlendirildi (iyi ya da acil).
 *    Değerlendirmesiz "ulaşıldı" (konuşamıyor, hat kesildi) sayılmaz;
 *  - kişinin yanında olduğu söylenen yakını "iyi" dedi;
 *  - kişi cihaz sorusuna "İyiyim" dedi;
 *  - kişinin kendi gelen araması cevaplandı (görüşme `since`'te sürüyorsa bitince sayılır). Eşleşmemiş arayan
 *    (rolü boş) sayılmaz: komşusu da olabilir.
 * Ondan sonra cihaz sorusuna yardım cevabı geldiyse hiçbiri sayılmaz. Şüphede ulaşılmadı: alarm susmaz.
 */
export const personReachedSql = (eventId: SQL, since: SQL) => sql`EXISTS (
  SELECT 1 FROM (
    SELECT s.completed_at AS at FROM chain.chain_run r JOIN chain.chain_step s ON s.run_id = r.id
    WHERE r.event_id = ${eventId} AND s.result = 'REACHED'
      AND ((s.target IN ('WATCH', 'ELDER_PHONE', 'VOICE_DEVICE') AND s.assessment IS NOT NULL)
           OR (s.with_person IS TRUE AND s.assessment = 'OK'))
    UNION ALL
    SELECT d.answered_at FROM event.device_prompt d WHERE d.event_id = ${eventId} AND d.answer = 'OK'
    UNION ALL
    SELECT coalesce(i.ended_at, i.answered_at) FROM telephony.inbound_call i
    WHERE i.event_id = ${eventId} AND i.answered_at IS NOT NULL AND i.caller_role = 'ELDER') x
  WHERE x.at >= ${since} AND NOT EXISTS (
    SELECT 1 FROM event.device_prompt h WHERE h.event_id = ${eventId} AND h.answer = 'HELP' AND h.answered_at > x.at))`;
