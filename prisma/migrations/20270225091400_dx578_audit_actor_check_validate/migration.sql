-- DX-578: valida audit_events_actor_check (20270225091300). La regla nueva solo
-- AMPLÍA la anterior, así que todas las filas la cumplen.
SET LOCAL lock_timeout = '5s';

ALTER TABLE "audit_events" VALIDATE CONSTRAINT "audit_events_actor_check";
