-- 0041 · T-103 cihaz sağlığı, düşme algılama onayı, cihaz devralma, yaşlının konum kararı, kayıt anında kapsama satırı.

-- HEARTBEAT payload.health (düşme kaydı, eksik izinler, ekran kilidi, Türkçe ses, boş alan) ve sinyalin zamanı.
-- Hiç bildirmemiş (eski) cihazda null: davranış değişmez.
ALTER TABLE device.device ADD COLUMN health jsonb;
ALTER TABLE device.device ADD COLUMN health_at timestamptz;

-- docs/07 S2: Galaxy Watch'ta düşme algılama varsayılan kapalı ve Wear OS kaydı bu ayarı göstermez. Aile "saatte açtım"
-- diyene kadar düşme yeteneği doğrulanmamış sayılır. Yalnız zaman ve hesabın kimliği (ad yok).
ALTER TABLE device.device ADD COLUMN fall_confirmed_at timestamptz;
ALTER TABLE device.device ADD COLUMN fall_confirmed_by text;

-- Eşleştirme koduyla gelen yeni cihaz aynı kategorideki eskisini emekli ettiyse yenisinin kimliği. Dolu: 24 saat
-- içinde geri alınabilir (sahip). Boş ve revoked_at dolu: aile / operasyon kaldırdı.
ALTER TABLE device.device ADD COLUMN replaced_by uuid;
CREATE INDEX device_replaced_by_idx ON device.device (replaced_by) WHERE replaced_by IS NOT NULL;

-- Konum paylaşımı varsayılan kapalı (yalnız yeni kişiler; mevcut satırlar değişmez) ve yaşlının kendi kararı: aile
-- görünümü = location_sharing AND NOT elder_location_optout. Olay anındaki operatör konumu bundan bağımsızdır.
ALTER TABLE profile.protected_person ALTER COLUMN location_sharing SET DEFAULT false;
ALTER TABLE profile.protected_person ADD COLUMN elder_location_optout boolean NOT NULL DEFAULT false;

-- Kapsama satırı artık kayıt anında açılır. Daha önce kaydolmuş ama hiç sinyal göndermemiş cihazı olan kişilerin satırı
-- yoktu: "kapsama yok" hatırlatması, aile bildirimi ve operatör olayı onlar için hiç başlamıyordu. Zamanlayıcı ilk
-- taramada başlar (none_since boş bırakılır). Yalnız koruması etkin ve son 7 günde cihaz eşleştirmiş kişiler: aylar
-- önce eşleştirip bırakılmış ya da aboneliği bitmiş hesapların hepsi dağıtım günü aynı dakikada otomatik arama, aile
-- bildirimi ve operatör olayı üretmesin. Dışarıda kalanın satırı ilk sinyalde ya da yeni eşleştirmede açılır.
-- Dağıtımdan önceki sayım: infra/README.md "0041".
INSERT INTO event.coverage_state (protected_person_id, level, raw_level, since, reasons, capabilities, devices)
SELECT d.protected_person_id::text, 'NONE', 'NONE', now(), '{}',
       '{"sos": false, "fall": false, "voice": false, "location": false}'::jsonb,
       jsonb_object_agg(d.id::text, jsonb_build_object(
         'id', d.id::text,
         'kind', d.kind,
         'category', coalesce(d.category, m.category, CASE WHEN d.kind LIKE '%PHONE' THEN 'PHONE' ELSE 'WATCH' END),
         'tier', coalesce(d.tier, m.tier, 'A'),
         'caps', jsonb_build_object(
           'sos', coalesce((m.capabilities->'sos'->>'available')::boolean, m.id IS NULL),
           'fall', coalesce((m.capabilities->'fall'->>'available')::boolean, m.id IS NULL AND d.kind NOT LIKE '%PHONE'),
           'voice', coalesce((m.capabilities->'voice'->>'available')::boolean, m.id IS NULL),
           'location', coalesce((m.capabilities->'location'->>'available')::boolean, m.id IS NULL)),
         'batteryLifeH', m.battery_life_h,
         'seenAt', NULL, 'onBody', NULL, 'charging', false, 'chargingSince', NULL, 'chargeEndedAt', NULL,
         'batteryPct', NULL, 'bridged', false))
FROM device.device d
LEFT JOIN device.device_model m ON m.id = coalesce(d.model_id, d.kind)
WHERE d.enrolled_at IS NOT NULL AND d.revoked_at IS NULL AND d.retired_at IS NULL
  AND NOT EXISTS (SELECT 1 FROM event.coverage_state c WHERE c.protected_person_id = d.protected_person_id::text)
  -- subscriptionProtection ile aynı kural: aboneliği olmayan (kurumsal) kişi korumalı; deneme sonu ve gecikme + 7 gün.
  AND coalesce((
    SELECT CASE s.status
      WHEN 'ACTIVE' THEN true
      WHEN 'TRIAL' THEN now() < coalesce(s.trial_ends_at, s.started_at + interval '30 days') + interval '7 days'
      WHEN 'PAST_DUE' THEN now() < coalesce(s.grace_until, coalesce(s.past_due_since, now()) + interval '7 days')
      ELSE false END
    FROM profile.subscription s WHERE s.protected_person_id = d.protected_person_id
    ORDER BY s.status = 'CANCELED', s.started_at DESC LIMIT 1), true)
GROUP BY d.protected_person_id
HAVING max(d.enrolled_at) > now() - interval '7 days'
ON CONFLICT (protected_person_id) DO NOTHING;
