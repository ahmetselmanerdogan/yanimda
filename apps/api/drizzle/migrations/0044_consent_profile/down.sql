DROP INDEX IF EXISTS profile.contact_notice_due_idx;
ALTER TABLE profile.contact
  DROP COLUMN IF EXISTS notice_sent_at,
  DROP COLUMN IF EXISTS notice_due,
  DROP COLUMN IF EXISTS relation,
  DROP COLUMN IF EXISTS active;
ALTER TABLE profile.family_member DROP COLUMN IF EXISTS display_name;
ALTER TABLE profile.protected_person
  DROP COLUMN IF EXISTS setup_notice_slot,
  DROP COLUMN IF EXISTS full_name;
DROP TABLE IF EXISTS profile.consent;
