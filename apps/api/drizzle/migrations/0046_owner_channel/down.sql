DROP INDEX IF EXISTS notify.notification_event_idx;
ALTER TABLE event.event DROP COLUMN IF EXISTS family_unreachable_at;
UPDATE notify.notification SET status = 'failed' WHERE status = 'skipped';
ALTER TABLE notify.notification DROP CONSTRAINT notification_status_check;
ALTER TABLE notify.notification ADD CONSTRAINT notification_status_check
  CHECK (status IN ('queued', 'sending', 'sent', 'delivered', 'failed'));
-- Bir satır başka satırın yedeği olabilir (fallback_of): önce bağ koparılır.
UPDATE notify.notification SET fallback_of = NULL
  WHERE fallback_of IN (SELECT id FROM notify.notification WHERE recipient_kind = 'OWNER');
DELETE FROM notify.notification WHERE recipient_kind = 'OWNER';
ALTER TABLE notify.notification DROP CONSTRAINT notification_recipient_kind_check;
ALTER TABLE notify.notification ADD CONSTRAINT notification_recipient_kind_check
  CHECK (recipient_kind IN ('PUSH_TARGET', 'CONTACT', 'DEVICE', 'DEVICE_RELAY'));
