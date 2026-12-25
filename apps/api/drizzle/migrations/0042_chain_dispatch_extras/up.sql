-- 0042 · Zincir ve 112 süreci ek alanları (T-105).
-- event.dispatch.reason: 112'nin neden arandığı (UNREACHABLE | EMERGENCY_CONFIRMED | CONTACT_REQUESTED).
-- event.dispatch.spoken_place: 112'ye söylenen yer (kişi evden uzaktaysa konumu, değilse ev adresi). Kişisel veri:
-- log'a ve denetime yazılmaz.
ALTER TABLE event.dispatch ADD COLUMN reason text;
ALTER TABLE event.dispatch ADD COLUMN spoken_place text;
-- Kapanışta operatörün aileye bıraktığı özet: { code, note } (metin katalogdan, not en çok 200 karakter).
ALTER TABLE event.event ADD COLUMN family_summary jsonb;
-- Adım sonucunda operatörün sorduğu dört soru: { conscious, breathing, bleedingOrPain, fell } = YES | NO | UNKNOWN.
ALTER TABLE chain.chain_step ADD COLUMN triage jsonb;
-- Yakın / komşu / anahtar sahibi "iyi" derken kişinin yanında mıydı. Yanında değilse "iyi" teyit sayılmaz.
ALTER TABLE chain.chain_step ADD COLUMN with_person boolean;
-- Atlanmış adımı operatör geri açtı: sistem o adımı bir daha kendiliğinden atlamaz.
ALTER TABLE chain.chain_step ADD COLUMN reopened_at timestamptz;
-- 112 betiğinin operatöre gösterdiği yer (dispatch.spoken_place bundan yazılır). Kişisel veri: log'a, denetime yazılmaz.
ALTER TABLE chain.chain_step ADD COLUMN spoken_place text;
