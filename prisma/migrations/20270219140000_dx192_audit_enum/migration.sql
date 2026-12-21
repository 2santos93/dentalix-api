-- DX-192: tipos de recurso de auditoría del libro de esterilización:
-- STERILIZER (alta y cambios de un autoclave) y STERILIZATION_LOAD (registro,
-- liberación, rechazo, indicador biológico, paquetes usados y la lista de
-- afectados por un biológico positivo).
--
-- ADD VALUE va en su propio fichero: un valor nuevo no se puede usar en la
-- misma transacción que lo crea.
--
-- Fecha: posterior a la última migración existente (20270218140000,
-- DX-283-bis); franja 14–17 (dev2).
--
-- Compatible hacia atrás: solo AÑADE valores que el código anterior no usa.

SET LOCAL lock_timeout = '5s';

ALTER TYPE "AuditResourceType" ADD VALUE IF NOT EXISTS 'STERILIZER';
ALTER TYPE "AuditResourceType" ADD VALUE IF NOT EXISTS 'STERILIZATION_LOAD';
