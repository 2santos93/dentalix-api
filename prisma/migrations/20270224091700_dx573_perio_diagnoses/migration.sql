-- DX-573: diagnóstico periodontal (clasificación de 2018) de un examen FINAL.
--
--   perio_diagnoses   lo que confirmó el profesional, lo que se le sugirió y
--                     los datos de entrada. Append-only: la versión 1 es la
--                     confirmación; cambiarla es una adenda (otra versión, con
--                     motivo). Sin paciente propio: la fusión no la toca.
--
-- Aditiva. Vuelta atrás: desplegar la API anterior y
--   DROP TABLE public."perio_diagnoses";
--   DROP FUNCTION public.dx_perio_diagnoses_before_insert();
--   DROP FUNCTION public.dx_perio_diagnoses_immutable();
--   DROP TYPE "PerioCondition"; DROP TYPE "PerioStage";
--   DROP TYPE "PerioGrade"; DROP TYPE "PerioExtent";
SET LOCAL lock_timeout = '5s';

CREATE TYPE "PerioCondition" AS ENUM ('PERIODONTITIS', 'NO_PERIODONTITIS');
CREATE TYPE "PerioStage" AS ENUM ('I', 'II', 'III', 'IV');
CREATE TYPE "PerioGrade" AS ENUM ('A', 'B', 'C');
CREATE TYPE "PerioExtent" AS ENUM ('LOCALIZED', 'GENERALIZED', 'MOLAR_INCISOR');

CREATE TABLE "perio_diagnoses" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "examId" UUID NOT NULL,
    "version" INTEGER NOT NULL,
    "condition" "PerioCondition" NOT NULL,
    "stage" "PerioStage",
    "extent" "PerioExtent",
    "grade" "PerioGrade",
    "inputs" JSONB NOT NULL,
    "suggestion" JSONB NOT NULL,
    "reason" TEXT,
    "authorId" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "perio_diagnoses_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "perio_diagnoses_tenantId_fkey"
      FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "perio_diagnoses_exam_fkey"
      FOREIGN KEY ("tenantId", "examId") REFERENCES "perio_exams"("tenantId", "id")
      ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "perio_diagnoses_authorId_fkey"
      FOREIGN KEY ("authorId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "perio_diagnoses_version_check" CHECK ("version" >= 1),
    -- Con periodontitis, los tres datos; sin ella, ninguno.
    CONSTRAINT "perio_diagnoses_condition_check" CHECK (
      num_nonnulls("stage", "extent", "grade")
        = CASE WHEN "condition" = 'PERIODONTITIS' THEN 3 ELSE 0 END
    ),
    -- Los mismos topes que la API (400 en español antes).
    CONSTRAINT "perio_diagnoses_reason_check" CHECK (
      ("version" = 1 AND "reason" IS NULL)
      OR ("version" > 1 AND "reason" IS NOT NULL
          AND char_length(btrim("reason")) BETWEEN 10 AND 500)
    )
);

-- Una versión por número (dos cambios a la vez: gana uno). También es el
-- índice del lado hijo de la FK al examen.
CREATE UNIQUE INDEX "perio_diagnoses_exam_version_key"
  ON "perio_diagnoses"("tenantId", "examId", "version");
CREATE INDEX "perio_diagnoses_author_idx" ON "perio_diagnoses"("authorId");

-- Al insertar: solo sobre un examen FINAL; la hora la pone el servidor.
CREATE FUNCTION public.dx_perio_diagnoses_before_insert() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public."perio_exams" e
     WHERE e."tenantId" = NEW."tenantId" AND e."id" = NEW."examId"
       AND e."status" = 'FINAL'
  ) THEN
    RAISE EXCEPTION 'perio_diagnoses: solo se diagnostica un examen finalizado (DX-573)'
      USING ERRCODE = 'check_violation';
  END IF;
  NEW."createdAt" := pg_catalog.timezone('UTC', pg_catalog.now());
  RETURN NEW;
END;
$$;

CREATE TRIGGER "perio_diagnoses_before_insert"
  BEFORE INSERT ON "perio_diagnoses"
  FOR EACH ROW EXECUTE FUNCTION public.dx_perio_diagnoses_before_insert();

-- Append-only: ni UPDATE ni DELETE (salvo un superusuario: purga y limpieza
-- de test).
CREATE FUNCTION public.dx_perio_diagnoses_immutable() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF TG_OP IN ('DELETE', 'TRUNCATE') AND EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = current_user AND rolsuper
  ) THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'perio_diagnoses: un diagnóstico confirmado no se modifica ni se borra; se corrige con una adenda (DX-573)'
    USING ERRCODE = 'insufficient_privilege';
END;
$$;

CREATE TRIGGER "perio_diagnoses_immutable"
  BEFORE UPDATE OR DELETE ON "perio_diagnoses"
  FOR EACH ROW EXECUTE FUNCTION public.dx_perio_diagnoses_immutable();
CREATE TRIGGER "perio_diagnoses_no_truncate"
  BEFORE TRUNCATE ON "perio_diagnoses"
  FOR EACH STATEMENT EXECUTE FUNCTION public.dx_perio_diagnoses_immutable();

ALTER TABLE "perio_diagnoses" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "perio_diagnoses"
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
ALTER TABLE "perio_diagnoses" FORCE ROW LEVEL SECURITY;

-- La app solo inserta y lee.
REVOKE UPDATE, DELETE, TRUNCATE ON "perio_diagnoses" FROM dentalix_app;
