-- DX-206: orígenes de precio de un socio y tipos de recurso de auditoría.
-- ADD VALUE va en su propio fichero: un valor nuevo no se puede usar en la
-- transacción que lo crea. Aditiva: el código anterior no los usa.
--   MEMBERSHIP_BENEFIT        prestación incluida, con cupo por año (precio 0).
--   MEMBERSHIP_PERCENT        % del plan sobre el precio de catálogo.
--   MEMBERSHIP_LIST_PERCENT   % del plan sobre la lista de la sede (en la
--                             moneda del plan de tratamiento).
SET LOCAL lock_timeout = '5s';

ALTER TYPE "PriceSource" ADD VALUE IF NOT EXISTS 'MEMBERSHIP_BENEFIT';
ALTER TYPE "PriceSource" ADD VALUE IF NOT EXISTS 'MEMBERSHIP_PERCENT';
ALTER TYPE "PriceSource" ADD VALUE IF NOT EXISTS 'MEMBERSHIP_LIST_PERCENT';
ALTER TYPE "AuditResourceType" ADD VALUE IF NOT EXISTS 'MEMBERSHIP_PLAN';
ALTER TYPE "AuditResourceType" ADD VALUE IF NOT EXISTS 'PATIENT_MEMBERSHIP';
