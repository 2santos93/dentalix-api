-- DX-126: VALIDATE de lo que 20270214100100 añadió NOT VALID. Su propia
-- transacción: SHARE UPDATE EXCLUSIVE lee cada tabla sin bloquear las
-- escrituras. Las columnas nuevas nacen NULL (o con su DEFAULT), así que
-- todas las filas existentes cumplen.

SET LOCAL lock_timeout = '5s';

ALTER TABLE "audit_events" VALIDATE CONSTRAINT "audit_events_actor_check";
ALTER TABLE "appointments" VALIDATE CONSTRAINT "appointments_whatsapp_reply_check";
ALTER TABLE "tenants" VALIDATE CONSTRAINT "tenants_whatsapp_route_check";
ALTER TABLE "outbound_messages" VALIDATE CONSTRAINT "outbound_messages_sent_at_check";
ALTER TABLE "outbound_messages" VALIDATE CONSTRAINT "outbound_messages_whatsapp_check";
ALTER TABLE "outbound_messages" VALIDATE CONSTRAINT "outbound_messages_payload_check";
ALTER TABLE "outbound_messages" VALIDATE CONSTRAINT "outbound_messages_provider_message_id_check";
-- DX-134: la FK compuesta a locations se valida leyendo las dos tablas con la
-- RLS del owner; sin NO FORCE no vería las filas de ninguna clínica (molde de
-- DX-132). FORCE de vuelta enseguida, en esta misma transacción.
ALTER TABLE "outbound_messages" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "locations" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "outbound_messages" VALIDATE CONSTRAINT "outbound_messages_tenantId_locationId_fkey";
ALTER TABLE "locations" FORCE ROW LEVEL SECURITY;
ALTER TABLE "outbound_messages" FORCE ROW LEVEL SECURITY;
