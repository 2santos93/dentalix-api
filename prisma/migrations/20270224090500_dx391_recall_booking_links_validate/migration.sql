-- DX-391: valida la FK creada NOT VALID en 20270224090400 (no bloquea las
-- escrituras; la columna acaba de nacer y está a NULL).
SET LOCAL lock_timeout = '5s';

ALTER TABLE "online_booking_verifications"
  VALIDATE CONSTRAINT "online_booking_verifications_recall_link_fkey";

ALTER TABLE "audit_events" VALIDATE CONSTRAINT "audit_events_actor_check";
