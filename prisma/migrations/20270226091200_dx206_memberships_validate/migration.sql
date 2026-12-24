-- DX-206: valida las restricciones NOT VALID de 20270226091100. Las columnas
-- nuevas llegan en NULL y todas las filas cumplen.
--
-- FK bajo FORCE (DX-134): se quita FORCE a la hija y a la referenciada y se
-- devuelve al final. BLOQUEO: el ACCESS EXCLUSIVE de NO FORCE dura hasta el
-- COMMIT, mientras los VALIDATE leen la tabla; con tablas grandes, desplegar
-- con poco tráfico.
--
-- lock_timeout 5 s; para reintentar, `npx prisma migrate resolve --rolled-back
-- 20270226091200_dx206_memberships_validate` y `deploy`.
SET LOCAL lock_timeout = '5s';

ALTER TABLE "treatment_plan_items" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "patient_memberships" NO FORCE ROW LEVEL SECURITY;

ALTER TABLE "treatment_plan_items" VALIDATE CONSTRAINT "treatment_plan_items_membership_fkey";
ALTER TABLE "treatment_plan_items" VALIDATE CONSTRAINT "treatment_plan_items_membership_check";

ALTER TABLE "treatment_plan_items" FORCE ROW LEVEL SECURITY;
ALTER TABLE "patient_memberships" FORCE ROW LEVEL SECURITY;
