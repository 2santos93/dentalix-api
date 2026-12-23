-- DX-296: seguimiento del implante.
--
-- Cambios (todos ADITIVOS):
--   patient_implants    "insertionTorqueNcm" (0–100) y "loadingProtocol",
--                       opcionales y solo en un IMPLANT. Se guardan con el alta
--                       y son inalterables: dx_patient_implants_immutable
--                       compara la fila entera salvo su lista de columnas, así
--                       que ya las cubre.
--   implant_milestones  hitos de un implante: segunda fase, carga (con el tipo
--                       de prótesis), control, y su final (retirado o
--                       fracasado, con motivo en "note"). Solo se añaden; un
--                       error se ANULA con motivo, una vez. El estado del
--                       implante se deriva de los hitos vivos y no se guarda.
--                       No lleva paciente: sigue a su implante, también en la
--                       fusión de pacientes (DX-266).
--   Retención (DX-039)  un hito es una atención: adelanta
--                       patients.last_attention_at, como la colocación.
--
-- Los CHECK de patient_implants van NOT VALID; los valida 20270223090100.
-- RLS ENABLE + FORCE con la política NULLIF (DX-251); FK compuestas (SEC-004)
-- y directa a tenants con RESTRICT, dentro del CREATE TABLE.
--
-- Compatible hacia atrás: columnas NULL sin relleno y una tabla nueva; los
-- implantes ya registrados salen «colocados». Vuelta atrás: desplegar la API
-- anterior y borrar la tabla, las columnas y los tipos.

SET LOCAL lock_timeout = '5s';

CREATE TYPE "ImplantLoadingProtocol" AS ENUM ('IMMEDIATE', 'EARLY', 'DELAYED');
CREATE TYPE "ImplantMilestoneKind" AS ENUM ('SECOND_STAGE', 'LOADING', 'CONTROL', 'REMOVED', 'FAILED');
CREATE TYPE "ImplantProsthesisType" AS ENUM ('SCREW_RETAINED', 'CEMENT_RETAINED', 'OVERDENTURE');

ALTER TABLE "patient_implants"
  ADD COLUMN "insertionTorqueNcm" DECIMAL(4,1),
  ADD COLUMN "loadingProtocol" "ImplantLoadingProtocol";
ALTER TABLE "patient_implants"
  ADD CONSTRAINT "patient_implants_torque_range"
    CHECK ("insertionTorqueNcm" IS NULL OR "insertionTorqueNcm" BETWEEN 0 AND 100) NOT VALID,
  ADD CONSTRAINT "patient_implants_surgery_only_implant"
    CHECK ("kind" = 'IMPLANT' OR ("insertionTorqueNcm" IS NULL AND "loadingProtocol" IS NULL)) NOT VALID;

CREATE TABLE "implant_milestones" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "implantId" UUID NOT NULL,
    "locationId" UUID NOT NULL,
    "professionalId" UUID NOT NULL,
    "kind" "ImplantMilestoneKind" NOT NULL,
    "occurredOn" DATE NOT NULL,
    "prosthesisType" "ImplantProsthesisType",
    "note" VARCHAR(500),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "voidedAt" TIMESTAMP(3),
    "voidedById" UUID,
    "voidReason" VARCHAR(500),

    CONSTRAINT "implant_milestones_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "implant_milestones_tenantId_fkey"
      FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "implant_milestones_implant_fkey"
      FOREIGN KEY ("tenantId", "implantId") REFERENCES "patient_implants"("tenantId", "id")
      ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "implant_milestones_location_fkey"
      FOREIGN KEY ("tenantId", "locationId") REFERENCES "locations"("tenantId", "id")
      ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "implant_milestones_professional_fkey"
      FOREIGN KEY ("professionalId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "implant_milestones_voided_by_fkey"
      FOREIGN KEY ("voidedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    -- El tipo de prótesis, en la carga y solo en ella.
    CONSTRAINT "implant_milestones_prosthesis_check"
      CHECK (("kind" = 'LOADING') = ("prosthesisType" IS NOT NULL)),
    CONSTRAINT "implant_milestones_note_check"
      CHECK ("note" IS NULL OR char_length(btrim("note")) BETWEEN 1 AND 500),
    -- Retirado o fracasado: el motivo es obligatorio.
    CONSTRAINT "implant_milestones_end_reason_check"
      CHECK ("kind" NOT IN ('REMOVED', 'FAILED')
             OR ("note" IS NOT NULL AND char_length(btrim("note")) >= 3)),
    CONSTRAINT "implant_milestones_void_check" CHECK (
      (("voidedAt" IS NULL) = ("voidedById" IS NULL))
      AND (("voidedAt" IS NULL) = ("voidReason" IS NULL))
      AND ("voidReason" IS NULL OR char_length(btrim("voidReason")) BETWEEN 3 AND 500)
    )
);

-- La línea de tiempo de cada implante (y lado hijo de la FK).
CREATE INDEX "implant_milestones_implant_idx"
  ON "implant_milestones"("tenantId", "implantId", "occurredOn");
CREATE INDEX "implant_milestones_location_idx"
  ON "implant_milestones"("tenantId", "locationId");
CREATE INDEX "implant_milestones_professional_idx" ON "implant_milestones"("professionalId");
CREATE INDEX "implant_milestones_voided_by_idx" ON "implant_milestones"("voidedById");
-- Un implante termina una sola vez.
CREATE UNIQUE INDEX "implant_milestones_live_end_key"
  ON "implant_milestones"("tenantId", "implantId")
  WHERE "voidedAt" IS NULL AND "kind" IN ('REMOVED', 'FAILED');

-- Nace sin anular, sobre un implante vivo, sin preceder a su colocación y con
-- la hora del servidor. Segunda fase, carga y control son de un IMPLANT.
CREATE FUNCTION public.dx_implant_milestones_before_insert() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW."voidedAt" IS NOT NULL OR NOT EXISTS (
    SELECT 1 FROM public."patient_implants" i
     WHERE i."tenantId" = NEW."tenantId" AND i."id" = NEW."implantId"
       AND i."voidedAt" IS NULL
       AND i."placedOn" <= NEW."occurredOn"
       AND (i."kind" = 'IMPLANT' OR NEW."kind" IN ('REMOVED', 'FAILED'))
  ) THEN
    RAISE EXCEPTION 'implant_milestones: un hito es de un implante vigente y no precede a su colocación (DX-296)'
      USING ERRCODE = 'check_violation';
  END IF;
  NEW."createdAt" := pg_catalog.timezone('UTC', pg_catalog.now());
  RETURN NEW;
END;
$$;

CREATE TRIGGER "implant_milestones_before_insert"
  BEFORE INSERT ON "implant_milestones"
  FOR EACH ROW EXECUTE FUNCTION public.dx_implant_milestones_before_insert();

-- Guarda: el único cambio es anular, una vez. DELETE/TRUNCATE solo un
-- superusuario (limpieza de test).
CREATE FUNCTION public.dx_implant_milestones_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  mutable text[] := ARRAY['voidedAt', 'voidedById', 'voidReason'];
BEGIN
  IF TG_OP IN ('DELETE', 'TRUNCATE') THEN
    IF EXISTS (
      SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = current_user AND rolsuper
    ) THEN
      RETURN OLD;
    END IF;
    RAISE EXCEPTION 'implant_milestones: un hito no se borra; se anula (DX-296)'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF OLD."voidedAt" IS NOT NULL OR NEW."voidedAt" IS NULL
     OR (pg_catalog.to_jsonb(NEW) - mutable) IS DISTINCT FROM (pg_catalog.to_jsonb(OLD) - mutable) THEN
    RAISE EXCEPTION 'implant_milestones: un hito solo se anula, una vez (DX-296)'
      USING ERRCODE = 'restrict_violation';
  END IF;
  NEW."voidedAt" := pg_catalog.timezone('UTC', pg_catalog.now());
  RETURN NEW;
END;
$$;

CREATE TRIGGER "implant_milestones_guard"
  BEFORE UPDATE OR DELETE ON "implant_milestones"
  FOR EACH ROW EXECUTE FUNCTION public.dx_implant_milestones_guard();
CREATE TRIGGER "implant_milestones_no_truncate"
  BEFORE TRUNCATE ON "implant_milestones"
  FOR EACH STATEMENT EXECUTE FUNCTION public.dx_implant_milestones_guard();

-- Retención (DX-039): mismo criterio que dx_bump_patient_last_attention_implant.
CREATE FUNCTION public.dx_bump_patient_last_attention_milestone() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  attended_at timestamp(3);
BEGIN
  attended_at := LEAST(
    NEW."occurredOn"::timestamp + interval '12 hours',
    pg_catalog.timezone('UTC', pg_catalog.now())
  );
  UPDATE public."patients" p
  SET "last_attention_at" = attended_at
  FROM public."patient_implants" i
  WHERE i."tenantId" = NEW."tenantId"
    AND i."id" = NEW."implantId"
    AND p."tenantId" = i."tenantId"
    AND p."id" = i."patientId"
    AND (p."last_attention_at" IS NULL OR p."last_attention_at" < attended_at);
  RETURN NULL;
END;
$$;

CREATE TRIGGER "implant_milestones_bump_last_attention"
  AFTER INSERT ON "implant_milestones"
  FOR EACH ROW EXECUTE FUNCTION public.dx_bump_patient_last_attention_milestone();

ALTER TABLE "implant_milestones" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "implant_milestones"
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
ALTER TABLE "implant_milestones" FORCE ROW LEVEL SECURITY;

REVOKE DELETE, TRUNCATE ON "implant_milestones" FROM dentalix_app;
