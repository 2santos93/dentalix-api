-- DX-575: valida los CHECK que 20270224091100 añadió NOT VALID, en su propia
-- transacción (SHARE UPDATE EXCLUSIVE: no bloquea las escrituras). Las filas
-- anteriores los cumplen: todos los prospectos tienen autor.
--
-- Vuelta atrás: no hace falta.

SET LOCAL lock_timeout = '5s';

ALTER TABLE "whatsapp_assistant_sessions" VALIDATE CONSTRAINT "whatsapp_assistant_sessions_awaiting_check";
ALTER TABLE "leads" VALIDATE CONSTRAINT "leads_author_check";
ALTER TABLE "audit_events" VALIDATE CONSTRAINT "audit_events_actor_check";
