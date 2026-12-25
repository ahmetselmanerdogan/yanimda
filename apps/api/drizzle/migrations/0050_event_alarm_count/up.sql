-- 0050 · Açık olaya gelen yeni alarm.
-- alarm_count: olaya düşen alarm sayısı; kuyruk satırı tekrarı gösterir (aynı alarmın devamı sayılmaz).
-- last_alarm_source: son alarm eklendiğinde source_signal_ids uzunluğu. Konsol kapatırken gördüğü kaynak sayısını yollar;
-- azsa görmediği bir alarm vardır ve kapanış reddedilir.
ALTER TABLE event.event ADD COLUMN alarm_count integer NOT NULL DEFAULT 0;
ALTER TABLE event.event ADD COLUMN last_alarm_source integer NOT NULL DEFAULT 0;
-- Açık alarm olayları: hangi kaynağın alarm olduğu bilinmez, hepsi görülmüş olmalı sayılır (en çok bir fazladan 409).
UPDATE event.event SET alarm_count = 1, last_alarm_source = cardinality(source_signal_ids)
  WHERE state <> 'CLOSED' AND type IN ('SOS', 'FALL', 'INACTIVITY');
