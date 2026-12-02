-- DX-126: VALIDATE de lo que 20270214100100 añadió NOT VALID. Su propia
-- transacción: SHARE UPDATE EXCLUSIVE lee cada tabla sin bloquear las
-- escrituras. Las columnas nuevas nacen NULL (o con su DEFAULT), así que
-- todas las filas existentes cumplen.

SET LOCAL lock_timeout = '5s';

ALTER TABLE "audit_events" VALIDATE CONSTRAINT "audit_events_actor_check";
ALTER TABLE "appointments" VALIDATE CONSTRAINT "appointments_whatsapp_reply_check";
ALTER TABLE "tenants" VALIDATE CONSTRAINT "tenants_whatsapp_route_check";
ALTER TABLE "location_reminder_settings" VALIDATE CONSTRAINT "location_reminder_settings_whatsapp_check";
ALTER TABLE "outbound_messages" VALIDATE CONSTRAINT "outbound_messages_sent_at_check";
ALTER TABLE "outbound_messages" VALIDATE CONSTRAINT "outbound_messages_whatsapp_check";
ALTER TABLE "outbound_messages" VALIDATE CONSTRAINT "outbound_messages_payload_check";
ALTER TABLE "outbound_messages" VALIDATE CONSTRAINT "outbound_messages_provider_message_id_check";
ALTER TABLE "outbound_messages" VALIDATE CONSTRAINT "outbound_messages_tenantId_locationId_fkey";
