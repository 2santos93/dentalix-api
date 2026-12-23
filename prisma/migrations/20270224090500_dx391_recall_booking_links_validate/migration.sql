-- DX-391: valida la FK creada NOT VALID en 20270224090400 (la columna acaba de
-- nacer y está a NULL) y el CHECK de actor de la auditoría.
--
-- DX-134: con FORCE y un owner sin BYPASSRLS, VALIDATE de una FK recorre las
-- dos tablas bajo la RLS y no ve ninguna fila; se quita FORCE a la hija y a la
-- referenciada y se repone abajo, en esta misma transacción.
SET LOCAL lock_timeout = '5s';

ALTER TABLE "online_booking_verifications" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "recall_booking_links" NO FORCE ROW LEVEL SECURITY;

ALTER TABLE "online_booking_verifications"
  VALIDATE CONSTRAINT "online_booking_verifications_recall_link_fkey";

ALTER TABLE "recall_booking_links" FORCE ROW LEVEL SECURITY;
ALTER TABLE "online_booking_verifications" FORCE ROW LEVEL SECURITY;

ALTER TABLE "audit_events" VALIDATE CONSTRAINT "audit_events_actor_check";
