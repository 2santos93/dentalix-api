-- DX-575: valida el CHECK que 20270224090900 añadió NOT VALID, en su propia
-- transacción (SHARE UPDATE EXCLUSIVE: no bloquea las escrituras). Las filas
-- anteriores cumplían el CHECK de antes, más estricto.
--
-- Vuelta atrás: no hace falta.

SET LOCAL lock_timeout = '5s';

ALTER TABLE "audit_events" VALIDATE CONSTRAINT "audit_events_actor_check";
