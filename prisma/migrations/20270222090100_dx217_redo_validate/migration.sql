-- DX-217: valida el CHECK y la FK que 20270222090000_dx217_warranty_redo añadió
-- NOT VALID. Las columnas son nuevas y sin relleno: todas las filas existentes
-- cumplen.
--
-- FK bajo FORCE (DX-134): se quita FORCE a la tabla en esta transacción y se
-- devuelve al final, como 20261201090100_dx513b_plan_item_reference_validate.
-- BLOQUEO: el ACCESS EXCLUSIVE de NO FORCE dura hasta el COMMIT, mientras los
-- VALIDATE leen la tabla; con una tabla grande, desplegar con poco tráfico.
--
-- lock_timeout 5 s; para reintentar, `npx prisma migrate resolve --rolled-back
-- 20270222090100_dx217_redo_validate` y `deploy`. Vuelta atrás: no hace falta.

SET LOCAL lock_timeout = '5s';

ALTER TABLE "treatment_plan_items" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "treatment_plan_items" VALIDATE CONSTRAINT "treatment_plan_items_redo_check";
ALTER TABLE "treatment_plan_items" VALIDATE CONSTRAINT "treatment_plan_items_redo_of_fkey";
ALTER TABLE "treatment_plan_items" FORCE ROW LEVEL SECURITY;
