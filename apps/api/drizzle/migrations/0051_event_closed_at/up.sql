-- 0051 (T-113): zamanlayıcı işi kaybolan takip aramaları son kapanan olaylardan bulunur (30 sn'lik tarama).
CREATE INDEX event_closed_at_idx ON event.event (closed_at) WHERE state = 'CLOSED';
