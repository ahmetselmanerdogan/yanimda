-- 0046 · T-106 sahip kanalı ve "aileye ulaşılacak kanal yok" notu.
-- OWNER: hesap sahibinin doğrulanmış telefonu. recipient_id = Keycloak `sub`; numara satırda yok, gönderimde okunur.
ALTER TABLE notify.notification DROP CONSTRAINT notification_recipient_kind_check;
ALTER TABLE notify.notification ADD CONSTRAINT notification_recipient_kind_check
  CHECK (recipient_kind IN ('PUSH_TARGET', 'CONTACT', 'DEVICE', 'DEVICE_RELAY', 'OWNER'));
-- skipped: aynı numaraya bu bildirim zaten gidiyor (sahip rehberde de kayıtlı).
ALTER TABLE notify.notification DROP CONSTRAINT notification_status_check;
ALTER TABLE notify.notification ADD CONSTRAINT notification_status_check
  CHECK (status IN ('queued', 'sending', 'sent', 'delivered', 'failed', 'skipped'));
-- Acil bildirimin aileden kimseye ulaşmadığı an; sonradan ulaşırsa boşalır (O-NOTE-FAMILY-UNREACHABLE). Geçiş satırı yazılmaz: kuyruk
-- bekleme süreleri event.transition'dan hesaplanır, not satırı onları bozar.
ALTER TABLE event.event ADD COLUMN family_unreachable_at timestamptz;
-- Açık olayların teslim durumu 2 sn'de bir taranır.
CREATE INDEX notification_event_idx ON notify.notification (event_id) WHERE event_id IS NOT NULL;
