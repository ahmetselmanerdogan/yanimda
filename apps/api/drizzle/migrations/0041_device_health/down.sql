-- Kayıt anında açılan kapsama satırları kalır (0030'dan beri geçerli tablo; satır zararsız).
ALTER TABLE profile.protected_person DROP COLUMN IF EXISTS elder_location_optout;
ALTER TABLE profile.protected_person ALTER COLUMN location_sharing SET DEFAULT true;
DROP INDEX IF EXISTS device.device_replaced_by_idx;
ALTER TABLE device.device DROP COLUMN IF EXISTS replaced_by;
ALTER TABLE device.device DROP COLUMN IF EXISTS fall_confirmed_by;
ALTER TABLE device.device DROP COLUMN IF EXISTS fall_confirmed_at;
ALTER TABLE device.device DROP COLUMN IF EXISTS health_at;
ALTER TABLE device.device DROP COLUMN IF EXISTS health;
