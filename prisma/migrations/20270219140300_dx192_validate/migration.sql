-- DX-192: VALIDATE del CHECK añadido NOT VALID en
-- 20270219140200_dx192_sterilization (tenants."sterilizationBiMaxDays":
-- todas las filas tienen el DEFAULT 7). Va en su propia transacción: SHARE
-- UPDATE EXCLUSIVE lee la tabla sin bloquear las escrituras (molde de DX-556).

SET LOCAL lock_timeout = '5s';

ALTER TABLE "tenants" VALIDATE CONSTRAINT "tenants_sterilization_bi_max_days_check";
