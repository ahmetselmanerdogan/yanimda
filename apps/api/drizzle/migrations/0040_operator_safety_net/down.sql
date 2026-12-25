DROP TABLE IF EXISTS identity.jwks_cache;
DROP INDEX IF EXISTS event.transition_actor_idx;
DROP INDEX IF EXISTS event.assignment_operator_outcome_idx;
DROP TABLE IF EXISTS event.oncall_call;
ALTER TABLE identity.operator
  DROP COLUMN IF EXISTS status_reason,
  DROP COLUMN IF EXISTS oncall_phone;
DROP INDEX IF EXISTS event.supervisor_alert_persistent_open_idx;
DELETE FROM event.supervisor_alert WHERE event_id IS NULL;
ALTER TABLE event.supervisor_alert
  ALTER COLUMN event_id SET NOT NULL,
  DROP COLUMN IF EXISTS resolved_at,
  DROP COLUMN IF EXISTS persistent;
