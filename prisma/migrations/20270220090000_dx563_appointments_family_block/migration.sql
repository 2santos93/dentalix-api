-- DX-563: citas del grupo familiar en un paso. Las citas que se agendaron
-- juntas comparten "familyBlockId".
--
-- Cambio ADITIVO, compatible hacia atrás (el código anterior no lee ni escribe
-- la columna): una columna NULL sin DEFAULT, instantánea (no reescribe la
-- tabla). Es solo una marca: sin tabla de bloques ni FK. No apunta a patients,
-- así que no entra en dx_patient_merge_tables (al fusionar, la cita conserva
-- su bloque). El índice va CONCURRENTLY en 20270220090100.
--
-- Vuelta atrás: desplegar la API anterior y
--   ALTER TABLE public."appointments" DROP COLUMN "familyBlockId";
-- (el índice appointments_tenant_family_block_idx se va con la columna).

SET LOCAL lock_timeout = '5s';

ALTER TABLE "appointments" ADD COLUMN "familyBlockId" UUID;
