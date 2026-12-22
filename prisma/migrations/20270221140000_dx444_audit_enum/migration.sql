-- DX-444: tipo de recurso de auditoría de las series fotográficas del paciente
-- (alta, foto enlazada o reemplazada en una toma, anulación y lectura).
--
-- ADD VALUE va en su propio fichero: un valor nuevo no se puede usar en la
-- misma transacción que lo crea.
--
-- Compatible hacia atrás: solo AÑADE un valor que el código anterior no usa.

SET LOCAL lock_timeout = '5s';

ALTER TYPE "AuditResourceType" ADD VALUE IF NOT EXISTS 'PATIENT_PHOTO_SERIES';
