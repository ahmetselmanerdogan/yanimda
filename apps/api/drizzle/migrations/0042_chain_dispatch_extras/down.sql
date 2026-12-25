ALTER TABLE chain.chain_step DROP COLUMN IF EXISTS spoken_place;
ALTER TABLE chain.chain_step DROP COLUMN IF EXISTS reopened_at;
ALTER TABLE chain.chain_step DROP COLUMN IF EXISTS with_person;
ALTER TABLE chain.chain_step DROP COLUMN IF EXISTS triage;
ALTER TABLE event.event DROP COLUMN IF EXISTS family_summary;
ALTER TABLE event.dispatch DROP COLUMN IF EXISTS spoken_place;
ALTER TABLE event.dispatch DROP COLUMN IF EXISTS reason;
