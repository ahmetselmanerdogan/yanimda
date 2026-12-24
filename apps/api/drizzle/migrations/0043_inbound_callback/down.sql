DROP INDEX IF EXISTS telephony.inbound_call_caller_expires_idx;
ALTER TABLE telephony.inbound_call DROP COLUMN callback;
ALTER TABLE telephony.inbound_call DROP CONSTRAINT inbound_call_caller_ttl;
ALTER TABLE telephony.inbound_call DROP COLUMN caller_expires_at;
ALTER TABLE telephony.inbound_call DROP COLUMN caller_enc;
ALTER TABLE telephony.inbound_call DROP COLUMN caller_role;
ALTER TABLE event.event DROP COLUMN notes;
ALTER TABLE event.event DROP COLUMN signal_at;
