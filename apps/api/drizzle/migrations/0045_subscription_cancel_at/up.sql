-- 0045 · T-107 abonelik yaşam döngüsü: dönem sonunda iptal, hesap sahibi başına bir deneme, deneme ve yenileme ön
-- bildirimi, her ödeme sayfasının ayrı kaydı (iki sekme), çifte tahsilat işareti, hesap kapatma.
ALTER TABLE profile.subscription
  -- Koruma bu ana kadar sürer; gelince (ve süren olay yoksa) CANCELED.
  ADD COLUMN cancel_at timestamptz,
  ADD COLUMN trial_used boolean NOT NULL DEFAULT false,
  -- Deneme hakkını kullanan hesap (OIDC `sub`): sahiplik devri ya da hesap silme yeni deneme hakkı vermez.
  ADD COLUMN trial_subject text,
  -- Deneme sonu ön bildirimi bu ana kadar verildi (olayla biten denemede ileri tarih: ön bildirim gitmez).
  ADD COLUMN trial_end_notice_at timestamptz,
  ADD COLUMN renew_notice_at timestamptz,
  -- Yenileme tarihi geçmiş ama haber gelmemiş aboneliğin sağlayıcıya son soruluşu.
  ADD COLUMN reconciled_at timestamptz,
  -- İptal anında kalan sürenin tutarı (kuruş / sent). Yalnız yöneticiye gösterilir; iade yapmaz.
  ADD COLUMN refund_minor integer CHECK (refund_minor >= 0);

-- Bu migration'dan önceki her abonelik denemeyle açıldı.
UPDATE profile.subscription s SET trial_used = true,
  trial_subject = (SELECT m.subject FROM profile.family_member m
                   WHERE m.protected_person_id = s.protected_person_id AND m.role = 'OWNER'
                   ORDER BY m.created_at LIMIT 1);
-- Uygulamadan eklenen kişilerde deneme sonu boş kalıyordu: ön bildirim gitmiyordu.
UPDATE profile.subscription SET trial_ends_at = started_at + interval '30 days'
  WHERE status = 'TRIAL' AND trial_ends_at IS NULL;
CREATE INDEX subscription_trial_subject_idx ON profile.subscription (trial_subject);

CREATE INDEX subscription_cancel_at_idx ON profile.subscription (cancel_at)
  WHERE cancel_at IS NOT NULL AND status <> 'CANCELED';
CREATE INDEX subscription_renews_at_idx ON profile.subscription (renews_at) WHERE status = 'ACTIVE';

-- Açılan her ödeme sayfası. İki sekmede açılan sayfaların ikisi de ödenebilir; tek referans tutulunca eskisi
-- kayboluyor, para alınıyor ama abonelik oluşmuyordu.
CREATE TABLE profile.checkout_session (
  provider text NOT NULL CHECK (provider IN ('IYZICO', 'STRIPE', 'FAKE')),
  ref text NOT NULL,
  subscription_id uuid NOT NULL REFERENCES profile.subscription (id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  provider_subscription_ref text,
  -- Abonelik zaten ödenmişken ya da iptalken gelen ikinci tahsilat: iade için elle bakılır.
  double_charge boolean NOT NULL DEFAULT false,
  PRIMARY KEY (provider, ref)
);
CREATE INDEX checkout_session_subscription_idx ON profile.checkout_session (subscription_id);
INSERT INTO profile.checkout_session (provider, ref, subscription_id, created_at, completed_at, provider_subscription_ref)
  SELECT provider, checkout_ref, id, updated_at,
         CASE WHEN provider_subscription_ref IS NOT NULL THEN updated_at END, provider_subscription_ref
  FROM profile.subscription WHERE checkout_ref IS NOT NULL AND provider IS NOT NULL;

-- Sağlayıcıda sonlandırılacak abonelikler (çifte tahsilat, hesap kapatma, kart yenileme). Ulaşılamazsa yeniden denenir.
CREATE TABLE profile.provider_cancel (
  provider text NOT NULL CHECK (provider IN ('IYZICO', 'STRIPE', 'FAKE')),
  provider_subscription_ref text NOT NULL,
  subscription_id uuid,
  reason text NOT NULL CHECK (reason IN ('DOUBLE_CHARGE', 'TERMINATED', 'REPLACED')),
  requested_at timestamptz NOT NULL DEFAULT now(),
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  attempts integer NOT NULL DEFAULT 0,
  done_at timestamptz,
  PRIMARY KEY (provider, provider_subscription_ref)
);
CREATE INDEX provider_cancel_open_idx ON profile.provider_cancel (next_attempt_at) WHERE done_at IS NULL;

-- Hizmeti sonlandırma: completed_at süren olay kapanınca dolar; purge_at gelince kişi verisi silinir.
CREATE TABLE profile.account_termination (
  protected_person_id uuid PRIMARY KEY,
  reason text NOT NULL CHECK (reason IN ('DECEASED', 'CARE_HOME', 'OTHER')),
  requested_at timestamptz NOT NULL DEFAULT now(),
  requested_by text NOT NULL,
  completed_at timestamptz,
  purge_at timestamptz NOT NULL,
  purged_at timestamptz,
  -- Kapatmanın kapattığı ayarların önceki değerleri (düzenli arama, günlük özet, bekleme ve öğrenme modu); yeniden
  -- başlatınca geri yüklenir. Kişiyi tanıtan bilgi yok.
  restore jsonb
);
CREATE INDEX account_termination_open_idx ON profile.account_termination (purge_at) WHERE purged_at IS NULL;
