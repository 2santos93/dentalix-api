-- DX-296: valida los CHECK que 20270223090000_dx296_implant_milestones añadió
-- NOT VALID a patient_implants. Las columnas son nuevas y sin relleno: todas
-- las filas existentes cumplen. VALIDATE no bloquea lecturas ni escrituras.
--
-- lock_timeout 5 s; para reintentar, `npx prisma migrate resolve --rolled-back
-- 20270223090100_dx296_implant_checks_validate` y `deploy`.

SET LOCAL lock_timeout = '5s';

ALTER TABLE "patient_implants" VALIDATE CONSTRAINT "patient_implants_torque_range";
ALTER TABLE "patient_implants" VALIDATE CONSTRAINT "patient_implants_surgery_only_implant";
