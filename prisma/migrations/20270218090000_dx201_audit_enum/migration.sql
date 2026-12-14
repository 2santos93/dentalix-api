-- DX-201: tipo de recurso de auditoría de las tareas internas (alta, edición,
-- notas, cierre, reapertura y lecturas de la bandeja).
--
-- ADD VALUE va en su propio fichero: un valor nuevo no se puede usar en la
-- misma transacción que lo crea.
--
-- Fecha: posterior a la última migración existente (20270217090000,
-- DX-565-ter) y al umbral del lint (DX-148).
--
-- Compatible hacia atrás: solo AÑADE un valor que el código anterior no usa.

SET LOCAL lock_timeout = '5s';

ALTER TYPE "AuditResourceType" ADD VALUE IF NOT EXISTS 'STAFF_TASK';
