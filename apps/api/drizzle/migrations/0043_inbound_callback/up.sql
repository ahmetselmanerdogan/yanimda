-- 0043 · Alarm giriş yolları (T-102): cihazdaki basış anı, olay notları, gelen aramada arayanın rolü ve geri arama.
-- signal_at: alarmın cihazda verildiği an (alım anından ileri değilse). created_at sunucunun açtığı andır; tamponda
-- 40 dk bekleyen SOS'ta ikisi ayrılır, operatör gecikmeyi görür.
ALTER TABLE event.event ADD COLUMN signal_at timestamptz;
-- notes: operatöre gösterilecek sistem notları [{ code, at }]. Metin katalogdadır (O-NOTE-*); serbest metin ve kişisel
-- veri yazılmaz.
ALTER TABLE event.event ADD COLUMN notes jsonb NOT NULL DEFAULT '[]'::jsonb;

-- caller_role: arayan rehberde kim (ELDER kişinin kendisi / saati; anahtarı olan yakın KEY_HOLDER).
ALTER TABLE telephony.inbound_call ADD COLUMN caller_role text
  CHECK (caller_role IN ('ELDER', 'CONTACT', 'NEIGHBOR', 'KEY_HOLDER'));
-- caller_enc: arayan numara, yalnız şifreli (FieldCipher, AAD inbound-caller:<id>) ve yalnız bağlanamayan aramayı geri
-- aramak için, en çok 24 saat (caller_expires_at). Görüşme bağlanınca ya da süre dolunca silinir.
ALTER TABLE telephony.inbound_call ADD COLUMN caller_enc text;
ALTER TABLE telephony.inbound_call ADD COLUMN caller_expires_at timestamptz;
ALTER TABLE telephony.inbound_call ADD CONSTRAINT inbound_call_caller_ttl
  CHECK (caller_enc IS NULL OR caller_expires_at IS NOT NULL);
-- callback: geri aramanın durumu { by, at, sid?, answeredAt?, endedAt? } (numara yok).
ALTER TABLE telephony.inbound_call ADD COLUMN callback jsonb;
CREATE INDEX inbound_call_caller_expires_idx ON telephony.inbound_call (caller_expires_at)
  WHERE caller_enc IS NOT NULL;
