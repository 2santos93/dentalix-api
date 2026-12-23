-- DX-575: valida los CHECK que 20270224090700 añadió NOT VALID, en su propia
-- transacción (SHARE UPDATE EXCLUSIVE: no bloquea las escrituras). Las filas
-- anteriores cumplían los CHECK de antes, más estrictos.
--
-- Vuelta atrás: no hace falta.

SET LOCAL lock_timeout = '5s';

ALTER TABLE "staff_tasks" VALIDATE CONSTRAINT "staff_tasks_origin_check";
ALTER TABLE "staff_tasks" VALIDATE CONSTRAINT "staff_tasks_contact_check";
ALTER TABLE "outbound_messages" VALIDATE CONSTRAINT "outbound_messages_whatsapp_check";
ALTER TABLE "whatsapp_inbound_messages" VALIDATE CONSTRAINT "whatsapp_inbound_messages_kind_check";
ALTER TABLE "audit_events" VALIDATE CONSTRAINT "audit_events_actor_check";
