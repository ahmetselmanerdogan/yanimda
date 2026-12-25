-- 0048 · T-107 ödeme toparlama: yarım kalan ödeme sayfası yeniden sorulur, iade / ters ibraz aboneliğine bağlanır,
-- eşleşmeyen ödeme amir uyarısına düşer.
ALTER TABLE profile.checkout_session
  -- Bu sayfayla ödeyen sağlayıcı müşterisi. Çift tahsilatın iadesi, aboneliğin kendi müşterisinden başkasıyla gelir.
  ADD COLUMN provider_customer_ref text,
  -- Sonucu bilinmeyen sayfanın yeniden sorulması (artan aralık; boşsa açılıştan 2 dakika sonra).
  ADD COLUMN check_attempts integer NOT NULL DEFAULT 0,
  ADD COLUMN next_check_at timestamptz;
CREATE INDEX checkout_session_open_idx ON profile.checkout_session (created_at) WHERE completed_at IS NULL;
CREATE INDEX checkout_session_customer_idx ON profile.checkout_session (provider, provider_customer_ref)
  WHERE provider_customer_ref IS NOT NULL;

ALTER TABLE profile.payment_webhook
  ADD COLUMN provider_subscription_ref text,
  -- Para alındı ama abonelik bulunamadı: kısa süre sonra yeniden eşlenir, olmazsa amire O-PAYMENT-REVIEW.
  ADD COLUMN needs_review boolean NOT NULL DEFAULT false;
CREATE INDEX payment_webhook_review_idx ON profile.payment_webhook (received_at) WHERE needs_review;
CREATE INDEX subscription_provider_customer_idx ON profile.subscription (provider, provider_customer_ref)
  WHERE provider_customer_ref IS NOT NULL;
