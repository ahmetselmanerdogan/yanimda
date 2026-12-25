import { sql } from 'drizzle-orm';

/** Bağlı sayılan: son görülme bu kadar saniye içinde (WS ping 30 sn + ağ payı). */
export const ONLINE_WINDOW_SEC = 90;

/** Müsait operatör koşulu (`o` = identity.operator): AVAILABLE ve konsolu bağlı. Teklif ve devir hedefi buna bakar. */
export const availableOperator = (now: Date) =>
  sql`o.kind = 'OPERATOR' AND o.status = 'AVAILABLE'
    AND o.last_seen_at > ${new Date(now.getTime() - ONLINE_WINDOW_SEC * 1000).toISOString()}::timestamptz`;

/**
 * Operatörün son eyleminden (durum seçimi, teklif kabulü, olay geçişi) bu yana kaçırdığı İKİNCİ teklifin anı; ikiden az
 * kaçırdıysa null. Son operatör cevapsız teklifte AVAILABLE kalır ve teklif yinelenir; konsolu açık ama masası boşsa
 * merkez bu ana kadar "müsait" görünürdü.
 */
export const unresponsiveSince = sql`(
    SELECT m.decided_at FROM event.assignment m
    WHERE m.operator_id = o.subject AND m.outcome = 'MISSED' AND m.decided_at > o.status_at
      AND m.decided_at > coalesce((SELECT max(a.decided_at) FROM event.assignment a
                                   WHERE a.operator_id = o.subject AND a.outcome = 'ACCEPTED'), '-infinity')
      AND m.decided_at > coalesce((SELECT max(t.at) FROM event.transition t WHERE t.actor_id = o.subject), '-infinity')
    ORDER BY m.id OFFSET 1 LIMIT 1)`;

/**
 * Müsait ve yanıt veren operatör. Tek tanım: `GET /v1/ops/status`, `yanimda_operators_available` göstergesi,
 * O-NO-OPERATOR ve cevapsız teklifte mola kararı aynı kuralı kullanır. Teklif vermeyi durdurmaz (yalnız o varsa
 * olay yine ona teklif edilir).
 */
export const respondingOperator = (now: Date) => sql`${availableOperator(now)} AND ${unresponsiveSince} IS NULL`;

/**
 * Müsait ve bağlı ama iki teklifi kaçırdığı için müsait sayılmayan operatör (`notResponding`: operatörün kendi ekranı ve
 * amir panosu). Mola, çevrim dışı ve kopmuş bağlantı bu nedenle değildir (false).
 */
export const notRespondingOperator = (now: Date) =>
  sql`coalesce(${availableOperator(now)} AND ${unresponsiveSince} IS NOT NULL, false)`;

/**
 * Üstlenilmemiş olay (`e` = event.event): kuyrukta ya da kabul edilmemiş teklifte (OPERATOR_ASSIGNED). Teklif yinelenen
 * olay kuyrukta yalnız milisaniye kalır; duruma bakan tarama onu hiç görmezdi. Bir insanın elinden yeni çıkan olayın
 * (devir, amirin geri alması) ilk teklifi kabul süresi boyunca sayılmaz: olay sahipsiz değil, el değiştiriyor.
 */
export const unclaimedEvent = (
  now: Date,
) => sql`(e.state = 'OPERATOR_QUEUE' OR (e.state = 'OPERATOR_ASSIGNED' AND EXISTS (
    SELECT 1 FROM event.assignment a WHERE a.event_id = e.id AND a.outcome IS NULL
      AND (a.expires_at <= ${now.toISOString()}::timestamptz
           OR (SELECT t.actor_kind FROM event.transition t WHERE t.event_id = e.id AND t.to_state = 'OPERATOR_QUEUE'
               ORDER BY t.seq DESC LIMIT 1) IS DISTINCT FROM 'OPERATOR'))))`;

/** Operatörün elindeki gerçek (test olmayan) açık P1/P2 olay sayısı (`except` hariç). */
export const openUrgentCount = (subject: string, except?: string) =>
  sql`(SELECT count(*)::int FROM event.event e WHERE e.operator_id = ${subject} AND NOT e.is_test AND e.priority <= 2
       ${except ? sql`AND e.id <> ${except}::uuid` : sql``}
       AND e.state IN ('OPERATOR_ASSIGNED', 'CONTACT_CHAIN', 'CONFIRMED_OK', 'CONFIRMED_EMERGENCY', 'DISPATCH'))`;
