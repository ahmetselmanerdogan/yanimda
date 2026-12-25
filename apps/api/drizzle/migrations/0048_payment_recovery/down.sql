DROP INDEX IF EXISTS profile.subscription_provider_customer_idx;
DROP INDEX IF EXISTS profile.payment_webhook_review_idx;
ALTER TABLE profile.payment_webhook
  DROP COLUMN IF EXISTS needs_review,
  DROP COLUMN IF EXISTS provider_subscription_ref;
DROP INDEX IF EXISTS profile.checkout_session_customer_idx;
DROP INDEX IF EXISTS profile.checkout_session_open_idx;
ALTER TABLE profile.checkout_session
  DROP COLUMN IF EXISTS next_check_at,
  DROP COLUMN IF EXISTS check_attempts,
  DROP COLUMN IF EXISTS provider_customer_ref;
