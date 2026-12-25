-- 0040 · T-104 operatör güvenlik ağı: kalıcı amir uyarıları, nöbetçi numarası, kimlik sunucusu kesintisi. PII yok
-- (nöbetçi numarası FieldCipher ile şifreli).

-- Kalıcı uyarı: "Gördüm" kapatmaz; koşul bitince sistem resolved_at yazar. Olayı olmayan uyarı (O-NO-OPERATOR):
-- event_id boş.
ALTER TABLE event.supervisor_alert
  ADD COLUMN persistent boolean NOT NULL DEFAULT false,
  ADD COLUMN resolved_at timestamptz,
  ALTER COLUMN event_id DROP NOT NULL;
CREATE INDEX supervisor_alert_persistent_open_idx ON event.supervisor_alert (code) WHERE persistent AND resolved_at IS NULL;

-- Nöbetçi numarası (amir kendi satırına yazar): v1:<kid>:<…>, AAD `oncall:<subject>`. status_reason: molanın nedeni.
ALTER TABLE identity.operator
  ADD COLUMN oncall_phone text,
  ADD COLUMN status_reason text;

-- Nöbetçi araması: olay + kod başına bir satır, uyarıyla aynı transaction'da yazılır; süpürücü arar. Push'a ve
-- outbox'a bağlı değildir. Numara burada tutulmaz.
CREATE TABLE event.oncall_call (
  dedupe_key text PRIMARY KEY,
  code text NOT NULL,
  event_id uuid,
  created_at timestamptz NOT NULL,
  next_at timestamptz NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'DONE', 'SKIPPED', 'FAILED')),
  decided_at timestamptz
);
CREATE INDEX oncall_call_pending_idx ON event.oncall_call (next_at) WHERE status = 'PENDING';

-- Teklife art arda yanıt vermeyen operatör müsait sayılmaz (metrics/operators.ts unresponsiveSince; 5 sn'de bir okunur).
CREATE INDEX assignment_operator_outcome_idx ON event.assignment (operator_id, outcome) WHERE outcome IS NOT NULL;
CREATE INDEX transition_actor_idx ON event.transition (actor_id, at) WHERE actor_id IS NOT NULL;

-- Kimlik sunucusu kapalıyken API yeniden başlarsa son başarılı JWKS (açık anahtarlar) buradan okunur; en çok 24 saat.
CREATE TABLE identity.jwks_cache (
  issuer text PRIMARY KEY,
  jwks jsonb NOT NULL,
  fetched_at timestamptz NOT NULL
);
