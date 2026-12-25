-- 0044 · T-107 (hesap ve hukuk): rıza kaydı, 112'ye okunacak tam ad, kişi listesinden çıkma, üye adı, kurulum
-- hatırlatması.
-- Rıza kaydı kanıttır: hangi metnin (sürüm + sha256) kime, hangi kanaldan, ne zaman gösterildiği. Zaman sunucunundur
-- (istemcinin gönderdiği an saklanmaz). Kişi silinince satır kalır (ispat yükü bizde; süre docs/security/
-- veri-envanteri.md), bu yüzden person_id'de yabancı anahtar yok. subject_id kimlik belirtecidir (aile hesabının OIDC
-- `sub` değeri ya da cihaz kimliği); ad, telefon, e-posta yazılmaz.
CREATE TABLE profile.consent (
  id uuid PRIMARY KEY,
  person_id uuid,
  subject_kind text NOT NULL CHECK (subject_kind IN ('ELDER', 'OWNER', 'MEMBER')),
  subject_id text NOT NULL,
  purpose text NOT NULL CHECK (purpose IN ('KVKK_NOTICE', 'EXPLICIT_CONSENT', 'PRECONTRACT', 'CONTRACT', 'MEDICAL',
    'LOCATION', 'HEALTH', 'FAMILY_LOCATION')),
  text_version text NOT NULL CHECK (char_length(text_version) BETWEEN 1 AND 100),
  text_hash text NOT NULL CHECK (text_hash ~ '^[0-9a-f]{64}$'),
  -- Ret de kayıttır (cihazda "izin vermiyorum").
  accepted boolean NOT NULL DEFAULT true,
  channel text NOT NULL CHECK (channel IN ('WEB', 'FAMILY_APP', 'DEVICE', 'ADMIN')),
  app_version text CHECK (char_length(app_version) <= 50),
  at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX consent_person_idx ON profile.consent (person_id, purpose, at DESC);
CREATE INDEX consent_subject_idx ON profile.consent (subject_id, at DESC);

-- 112'ye okunacak ad soyad. display_name ekranda görünen addır ("Ayşe Teyze").
ALTER TABLE profile.protected_person
  ADD COLUMN full_name text CHECK (char_length(full_name) BETWEEN 1 AND 100),
  -- Kurulum hatırlatmasının son gönderilen sırası (1. gün = 1, 3. gün = 2, 7. gün = 3, sonra haftada bir).
  ADD COLUMN setup_notice_slot integer NOT NULL DEFAULT 0;

-- Aile üyesinin daveti kabul ederken yazdığı görünen ad (üye listesi).
ALTER TABLE profile.family_member ADD COLUMN display_name text CHECK (char_length(display_name) BETWEEN 1 AND 100);

-- Aranacak kişi listeden kendisi çıkabilir: satır silinmez, active=false olur ve önceliği 101'den başlar (zincir
-- 1–5 arar). notice_due: "sizi ekledi" SMS'i bu satır için gönderilecek; bu migration'dan önceki kişilere gitmez.
ALTER TABLE profile.contact
  ADD COLUMN active boolean NOT NULL DEFAULT true,
  ADD COLUMN relation text CHECK (char_length(relation) <= 50),
  ADD COLUMN notice_due boolean NOT NULL DEFAULT false,
  ADD COLUMN notice_sent_at timestamptz;
CREATE INDEX contact_notice_due_idx ON profile.contact (created_at) WHERE notice_due AND notice_sent_at IS NULL;
