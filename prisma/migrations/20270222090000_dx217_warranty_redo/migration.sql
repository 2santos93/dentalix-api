-- DX-217: garantía por procedimiento y retratamientos.
--
-- Cambios (ADITIVOS, compatibles hacia atrás: el código anterior no lee ni
-- escribe nada de esto):
--   dental_catalog_items."warrantyMonths"      integer NULL, 0..120 (NULL o 0 =
--                        sin garantía) y "warrantyConditions" text NULL, hasta
--                        600 caracteres. Tabla pequeña: el CHECK se valida en
--                        la misma sentencia, sobre filas todas NULL.
--   treatment_plan_items."redoOfItemId"        el ítem que se repite, del MISMO
--                        paciente (FK compuesta con "patientId", ON DELETE NO
--                        ACTION: se comprueba al final de la sentencia, así la
--                        fusión de pacientes mueve los dos a la vez).
--                        "redoReason" + "redoReasonNote" (obligatoria con
--                        OTHER), "redoWaivedAmount" (lo no cobrado, en la
--                        moneda del plan; con él, precio y descuento son 0) y
--                        "redoCourtesy" (a 0 sin garantía, por un ADMIN).
--                        "warrantyFrom": primera realización de un ítem que se
--                        desmarcó y se volvió a marcar; NULL = "completedAt".
--   CHECK treatment_plan_items_redo_check y FK treatment_plan_items_redo_of_fkey
--                        NOT VALID: los valida 20270222090100 (DX-148).
--   trigger treatment_plan_items_redo_frozen   lo de un retratamiento se escribe
--                        en el alta y no cambia, tampoco en un plan firmado o
--                        cerrado (sus triggers enumeran columnas).
--
-- ADD COLUMN sin DEFAULT o con uno constante no reescribe la tabla (PG 11+).
-- lock_timeout 5 s: si falla, `npx prisma migrate resolve --rolled-back
-- 20270222090000_dx217_warranty_redo` y de nuevo el deploy.
--
-- Vuelta atrás: desplegar la API anterior; DROP TRIGGER y DROP FUNCTION
-- "treatment_plan_items_redo_frozen"; DROP COLUMN de las seis columnas del ítem
-- y las dos del catálogo (con sus CHECK y la FK); DROP TYPE "RedoReason". Se
-- pierde el vínculo de los retratamientos, no sus ítems.

SET LOCAL lock_timeout = '5s';

CREATE TYPE "RedoReason" AS ENUM ('FAILURE', 'FRACTURE', 'DEBONDING', 'PATIENT_DISSATISFIED', 'OTHER');

ALTER TABLE "dental_catalog_items"
  ADD COLUMN "warrantyMonths" INTEGER,
  ADD COLUMN "warrantyConditions" TEXT,
  ADD CONSTRAINT "dental_catalog_items_warranty_check" CHECK (
    ("warrantyMonths" IS NULL OR "warrantyMonths" BETWEEN 0 AND 120)
    AND ("warrantyConditions" IS NULL OR char_length("warrantyConditions") BETWEEN 1 AND 600)
  );

ALTER TABLE "treatment_plan_items"
  ADD COLUMN "redoOfItemId" UUID,
  ADD COLUMN "redoReason" "RedoReason",
  ADD COLUMN "redoReasonNote" TEXT,
  ADD COLUMN "redoWaivedAmount" DECIMAL(12,2),
  ADD COLUMN "redoCourtesy" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "warrantyFrom" TIMESTAMP(3);

ALTER TABLE "treatment_plan_items"
  ADD CONSTRAINT "treatment_plan_items_redo_check" CHECK (
    (
      "redoOfItemId" IS NULL AND "redoReason" IS NULL AND "redoReasonNote" IS NULL
      AND "redoWaivedAmount" IS NULL AND NOT "redoCourtesy"
    )
    OR (
      "redoOfItemId" IS NOT NULL AND "redoOfItemId" <> "id"
      AND "redoReason" IS NOT NULL
      AND ("redoReasonNote" IS NULL OR char_length("redoReasonNote") BETWEEN 1 AND 300)
      AND ("redoReasonNote" IS NOT NULL OR ("redoReason" <> 'OTHER' AND NOT "redoCourtesy"))
      AND ("redoWaivedAmount" IS NULL OR ("redoWaivedAmount" >= 0 AND "price" = 0 AND "discount" = 0))
      AND ("redoWaivedAmount" IS NOT NULL OR NOT "redoCourtesy")
    )
  ) NOT VALID;

ALTER TABLE "treatment_plan_items" ADD CONSTRAINT "treatment_plan_items_redo_of_fkey"
  FOREIGN KEY ("tenantId", "patientId", "redoOfItemId")
  REFERENCES "treatment_plan_items"("tenantId", "patientId", "id")
  ON DELETE NO ACTION ON UPDATE NO ACTION NOT VALID;

CREATE FUNCTION public."treatment_plan_items_redo_frozen"() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  -- DX-266: la fusión de pacientes solo reasigna el paciente (el resto de la
  -- fila no cambia): ver public.dx_patient_merge_gate.
  IF public.dx_patient_merge_active() THEN
    IF public.dx_patient_merge_gate(TG_TABLE_NAME, pg_catalog.to_jsonb(OLD), pg_catalog.to_jsonb(NEW)) THEN
      RETURN NEW;
    END IF;
  END IF;
  IF (NEW."redoOfItemId", NEW."redoReason", NEW."redoReasonNote",
      NEW."redoWaivedAmount", NEW."redoCourtesy")
     IS DISTINCT FROM
     (OLD."redoOfItemId", OLD."redoReason", OLD."redoReasonNote",
      OLD."redoWaivedAmount", OLD."redoCourtesy") THEN
    RAISE EXCEPTION 'los datos del retratamiento quedan fijados al registrarlo: no cambian'
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "treatment_plan_items_redo_frozen"
  BEFORE UPDATE OF "redoOfItemId", "redoReason", "redoReasonNote",
                   "redoWaivedAmount", "redoCourtesy"
  ON "treatment_plan_items"
  FOR EACH ROW EXECUTE FUNCTION public."treatment_plan_items_redo_frozen"();
