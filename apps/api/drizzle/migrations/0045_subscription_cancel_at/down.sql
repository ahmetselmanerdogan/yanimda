DROP TABLE IF EXISTS profile.account_termination;
DROP TABLE IF EXISTS profile.provider_cancel;
DROP TABLE IF EXISTS profile.checkout_session;
DROP INDEX IF EXISTS profile.subscription_renews_at_idx;
DROP INDEX IF EXISTS profile.subscription_cancel_at_idx;
ALTER TABLE profile.subscription
  DROP COLUMN IF EXISTS refund_minor,
  DROP COLUMN IF EXISTS reconciled_at,
  DROP COLUMN IF EXISTS renew_notice_at,
  DROP COLUMN IF EXISTS trial_end_notice_at,
  DROP COLUMN IF EXISTS trial_subject,
  DROP COLUMN IF EXISTS trial_used,
  DROP COLUMN IF EXISTS cancel_at;
