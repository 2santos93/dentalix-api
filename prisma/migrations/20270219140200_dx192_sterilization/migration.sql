-- DX-192: libro de esterilización por autoclave. Cada carga (ciclo) de un
-- autoclave de la sede se registra con sus controles (parámetros físicos,
-- indicador químico, indicador biológico), nace en cuarentena y se libera o
-- se rechaza; el paquete de una carga liberada se anota en la cita en la que
-- se usó (historia clínica de la visita). Un biológico positivo da la lista
-- de citas y pacientes afectados.
--
-- Cambios (todos ADITIVOS, compatibles hacia atrás: el código anterior no lee
-- ni escribe nada de esto):
--   tenants."sterilizationBiMaxDays"  SMALLINT NOT NULL DEFAULT 7: días como
--                        máximo sin un biológico NEGATIVO en la sede antes
--                        del aviso del libro (1–30; CHECK NOT VALID, su
--                        VALIDATE va en 20270219140300). Lo cambia el ADMIN.
--   sterilizers          autoclave de una sede: número por sede (A<n> en la
--                        etiqueta, fijo), nombre, marca, modelo, serie,
--                        activo y el contador de cargas (solo sube). Sede y
--                        número no cambian. Sin DELETE para la app.
--   sterilization_loads  la carga: nº correlativo por equipo (UNIQUE), hora,
--                        programa, tiempo/temperatura/presión, resultados,
--                        implantables, paquetes, vencimiento y estado. FK
--                        COMPUESTA al equipo de la MISMA sede. Guarda: nace en
--                        cuarentena sin biológico leído; liberada o rechazada
--                        solo cambia el biológico (y pasa a rechazada si sale
--                        positivo); las horas las pone el servidor. CHECK del
--                        estado: liberar exige físico y químico OK y, con
--                        implantables, biológico NEGATIVE. Sin DELETE.
--   sterilization_package_uses  el paquete usado en una cita: carga de la
--                        MISMA sede (FK compuesta), cita del MISMO paciente
--                        (FK compuesta), solo de cargas liberadas y de la
--                        sede de la cita (trigger). Solo de añadir (la fusión
--                        de pacientes reasigna el paciente por su puerta).
--   dx_patient_merge_tables()  la de DX-201 (20270218090200) +
--                        sterilization_package_uses.patientId.
--
-- FK sobre tablas con RLS FORCE (DX-134): van DENTRO de los CREATE TABLE
-- (nacen vacías: la validación no lee filas). FK directa a tenants con
-- RESTRICT. RLS ENABLE + FORCE con la política NULLIF (DX-251). Funciones con
-- search_path fijo y pg_temp al final (SEC-032). Grants: ALTER DEFAULT
-- PRIVILEGES ya cubre a dentalix_app; aquí se le quita lo que no usa.
--
-- Vuelta atrás: desplegar la API anterior, recrear dx_patient_merge_tables con
-- la definición de 20270218090200 y
--   DROP TABLE public."sterilization_package_uses";
--   DROP TABLE public."sterilization_loads"; DROP TABLE public."sterilizers";
--   DROP FUNCTION public.dx_sterilizers_guard();
--   DROP FUNCTION public.dx_sterilization_loads_before_insert();
--   DROP FUNCTION public.dx_sterilization_loads_guard();
--   DROP FUNCTION public.dx_sterilization_package_uses_before_insert();
--   DROP FUNCTION public.dx_sterilization_package_uses_guard();
--   DROP TYPE "SterilizationLoadStatus"; DROP TYPE "SterilizationBiResult";
--   DROP TYPE "SterilizationCheckResult";
--   ALTER TABLE public."tenants"
--     DROP CONSTRAINT "tenants_sterilization_bi_max_days_check",
--     DROP COLUMN "sterilizationBiMaxDays";

SET LOCAL lock_timeout = '5s';

-- ---------------------------------------------------------------------------
-- Ajuste de la clínica: frecuencia mínima del indicador biológico
-- ---------------------------------------------------------------------------

ALTER TABLE "tenants"
  ADD COLUMN "sterilizationBiMaxDays" SMALLINT NOT NULL DEFAULT 7;
ALTER TABLE "tenants" ADD CONSTRAINT "tenants_sterilization_bi_max_days_check"
  CHECK ("sterilizationBiMaxDays" BETWEEN 1 AND 30) NOT VALID;

-- ---------------------------------------------------------------------------
-- Tipos
-- ---------------------------------------------------------------------------

CREATE TYPE "SterilizationCheckResult" AS ENUM ('OK', 'FAIL');
CREATE TYPE "SterilizationBiResult" AS ENUM ('NOT_RUN', 'PENDING', 'NEGATIVE', 'POSITIVE');
CREATE TYPE "SterilizationLoadStatus" AS ENUM ('QUARANTINE', 'RELEASED', 'REJECTED');

-- ---------------------------------------------------------------------------
-- sterilizers
-- ---------------------------------------------------------------------------

CREATE TABLE "sterilizers" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "locationId" UUID NOT NULL,
    "number" SMALLINT NOT NULL,
    "name" VARCHAR(120) NOT NULL,
    "brand" VARCHAR(80),
    "model" VARCHAR(80),
    "serialNumber" VARCHAR(80),
    "active" BOOLEAN NOT NULL DEFAULT true,
    "lastLoadNumber" INTEGER NOT NULL DEFAULT 0,
    "createdById" UUID,
    "updatedById" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "sterilizers_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "sterilizers_tenantId_fkey"
      FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "sterilizers_location_fkey"
      FOREIGN KEY ("tenantId", "locationId") REFERENCES "locations"("tenantId", "id")
      ON DELETE RESTRICT ON UPDATE CASCADE,
    -- Los mismos topes que la API (400 en español antes).
    CONSTRAINT "sterilizers_name_check" CHECK (char_length(btrim("name")) BETWEEN 1 AND 120),
    CONSTRAINT "sterilizers_number_check" CHECK ("number" BETWEEN 1 AND 999),
    CONSTRAINT "sterilizers_last_load_number_check" CHECK ("lastLoadNumber" BETWEEN 0 AND 9999999)
);

-- Destino de las FK compuestas (SEC-004): la carga es de la sede del equipo.
CREATE UNIQUE INDEX "sterilizers_tenant_id_key" ON "sterilizers"("tenantId", "id");
CREATE UNIQUE INDEX "sterilizers_tenant_location_id_key" ON "sterilizers"("tenantId", "locationId", "id");
-- A<n>: único por sede (y lado hijo de la FK a la sede).
CREATE UNIQUE INDEX "sterilizers_tenant_location_number_key" ON "sterilizers"("tenantId", "locationId", "number");

-- Guarda:
--   · DELETE/TRUNCATE solo un superusuario (limpieza de test): se desactiva;
--   · la identidad, la sede y el número no cambian (las etiquetas impresas
--     los llevan);
--   · el contador de cargas solo sube.
CREATE FUNCTION public.dx_sterilizers_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF TG_OP IN ('DELETE', 'TRUNCATE') THEN
    IF EXISTS (
      SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = current_user AND rolsuper
    ) THEN
      RETURN OLD;
    END IF;
    RAISE EXCEPTION 'sterilizers: un autoclave no se borra; se desactiva (DX-192)'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW."id" IS DISTINCT FROM OLD."id"
     OR NEW."tenantId" IS DISTINCT FROM OLD."tenantId"
     OR NEW."locationId" IS DISTINCT FROM OLD."locationId"
     OR NEW."number" IS DISTINCT FROM OLD."number"
     OR NEW."createdAt" IS DISTINCT FROM OLD."createdAt"
     OR NEW."createdById" IS DISTINCT FROM OLD."createdById" THEN
    RAISE EXCEPTION 'sterilizers: la sede y el número del autoclave no cambian (DX-192)'
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW."lastLoadNumber" < OLD."lastLoadNumber" THEN
    RAISE EXCEPTION 'sterilizers: el contador de cargas solo sube (DX-192)'
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "sterilizers_guard"
  BEFORE UPDATE OR DELETE ON "sterilizers"
  FOR EACH ROW EXECUTE FUNCTION public.dx_sterilizers_guard();
CREATE TRIGGER "sterilizers_no_truncate"
  BEFORE TRUNCATE ON "sterilizers"
  FOR EACH STATEMENT EXECUTE FUNCTION public.dx_sterilizers_guard();

ALTER TABLE "sterilizers" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "sterilizers"
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
ALTER TABLE "sterilizers" FORCE ROW LEVEL SECURITY;

-- La app lee, crea, edita, desactiva y numera (UPDATE del contador, que
-- bloquea la fila); nunca borra.
REVOKE DELETE, TRUNCATE ON "sterilizers" FROM dentalix_app;

-- ---------------------------------------------------------------------------
-- sterilization_loads
-- ---------------------------------------------------------------------------

CREATE TABLE "sterilization_loads" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "locationId" UUID NOT NULL,
    "sterilizerId" UUID NOT NULL,
    "loadNumber" INTEGER NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL,
    "program" VARCHAR(80) NOT NULL,
    "durationMinutes" DECIMAL(5,1) NOT NULL,
    "temperatureC" DECIMAL(4,1) NOT NULL,
    "pressureBar" DECIMAL(4,2),
    "physicalResult" "SterilizationCheckResult" NOT NULL,
    "chemicalResult" "SterilizationCheckResult" NOT NULL,
    "biologicalResult" "SterilizationBiResult" NOT NULL DEFAULT 'NOT_RUN',
    "biologicalResultAt" TIMESTAMP(3),
    "biologicalResultById" UUID,
    "containsImplants" BOOLEAN NOT NULL DEFAULT false,
    "packageCount" SMALLINT NOT NULL,
    "contents" TEXT NOT NULL,
    "expiresOn" DATE NOT NULL,
    "status" "SterilizationLoadStatus" NOT NULL DEFAULT 'QUARANTINE',
    "decidedAt" TIMESTAMP(3),
    "decidedById" UUID,
    "rejectionReason" TEXT,
    "createdById" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "sterilization_loads_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "sterilization_loads_tenantId_fkey"
      FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    -- El equipo, de la MISMA clínica Y de la MISMA sede que la carga.
    CONSTRAINT "sterilization_loads_sterilizer_fkey"
      FOREIGN KEY ("tenantId", "locationId", "sterilizerId")
      REFERENCES "sterilizers"("tenantId", "locationId", "id")
      ON DELETE RESTRICT ON UPDATE CASCADE,
    -- Los mismos topes que la API.
    CONSTRAINT "sterilization_loads_number_check" CHECK ("loadNumber" BETWEEN 1 AND 9999999),
    CONSTRAINT "sterilization_loads_program_check" CHECK (char_length(btrim("program")) BETWEEN 1 AND 80),
    CONSTRAINT "sterilization_loads_duration_check" CHECK ("durationMinutes" > 0 AND "durationMinutes" <= 600),
    CONSTRAINT "sterilization_loads_temperature_check" CHECK ("temperatureC" BETWEEN 20 AND 250),
    CONSTRAINT "sterilization_loads_pressure_check" CHECK ("pressureBar" IS NULL OR "pressureBar" BETWEEN 0 AND 10),
    CONSTRAINT "sterilization_loads_packages_check" CHECK ("packageCount" BETWEEN 1 AND 999),
    CONSTRAINT "sterilization_loads_contents_check" CHECK (char_length(btrim("contents")) BETWEEN 1 AND 1000),
    CONSTRAINT "sterilization_loads_rejection_reason_check" CHECK (
      "rejectionReason" IS NULL OR char_length(btrim("rejectionReason")) BETWEEN 1 AND 500
    ),
    -- Biológico leído (NEGATIVE/POSITIVE) ⇔ quién y cuándo.
    CONSTRAINT "sterilization_loads_bi_check" CHECK (
      CASE WHEN "biologicalResult" IN ('NEGATIVE', 'POSITIVE')
        THEN "biologicalResultAt" IS NOT NULL AND "biologicalResultById" IS NOT NULL
        ELSE "biologicalResultAt" IS NULL AND "biologicalResultById" IS NULL
      END
    ),
    -- Cuarentena sin decisión; liberada con físico y químico OK (y, con
    -- implantables, biológico NEGATIVE); rechazada con motivo.
    CONSTRAINT "sterilization_loads_state_check" CHECK (
      CASE "status"
        WHEN 'QUARANTINE' THEN "decidedAt" IS NULL AND "decidedById" IS NULL
          AND "rejectionReason" IS NULL
        WHEN 'RELEASED' THEN "decidedAt" IS NOT NULL AND "decidedById" IS NOT NULL
          AND "rejectionReason" IS NULL
          AND "physicalResult" = 'OK' AND "chemicalResult" = 'OK'
          AND (NOT "containsImplants" OR "biologicalResult" = 'NEGATIVE')
        ELSE "decidedAt" IS NOT NULL AND "decidedById" IS NOT NULL
          AND "rejectionReason" IS NOT NULL
      END
    )
);

-- Destino de las FK compuestas de los usos (SEC-004).
CREATE UNIQUE INDEX "sterilization_loads_tenant_id_key" ON "sterilization_loads"("tenantId", "id");
CREATE UNIQUE INDEX "sterilization_loads_tenant_location_id_key" ON "sterilization_loads"("tenantId", "locationId", "id");
-- Correlativo por equipo (y lado hijo de la FK al equipo).
CREATE UNIQUE INDEX "sterilization_loads_sterilizer_number_key"
  ON "sterilization_loads"("tenantId", "sterilizerId", "loadNumber");
-- El libro por sede y fecha.
CREATE INDEX "sterilization_loads_location_started_idx"
  ON "sterilization_loads"("tenantId", "locationId", "startedAt");

-- Al insertar: nace en cuarentena, sin decisión ni biológico leído; la hora
-- del alta la pone el servidor.
CREATE FUNCTION public.dx_sterilization_loads_before_insert() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW."status" IS DISTINCT FROM 'QUARANTINE'
     OR NEW."decidedAt" IS NOT NULL
     OR NEW."decidedById" IS NOT NULL
     OR NEW."rejectionReason" IS NOT NULL
     OR NEW."biologicalResult" NOT IN ('NOT_RUN', 'PENDING') THEN
    RAISE EXCEPTION 'sterilization_loads: una carga nace en cuarentena y sin biológico leído (DX-192)'
      USING ERRCODE = 'check_violation';
  END IF;
  NEW."createdAt" := pg_catalog.timezone('UTC', pg_catalog.now());
  RETURN NEW;
END;
$$;

CREATE TRIGGER "sterilization_loads_before_insert"
  BEFORE INSERT ON "sterilization_loads"
  FOR EACH ROW EXECUTE FUNCTION public.dx_sterilization_loads_before_insert();

-- Guarda:
--   · DELETE/TRUNCATE solo un superusuario (limpieza de test);
--   · lo registrado (equipo, número, hora, parámetros, controles, paquetes,
--     autor) no cambia: solo el estado, la decisión y el biológico;
--   · estados: QUARANTINE → RELEASED | REJECTED; RELEASED → REJECTED solo con
--     el biológico POSITIVE; REJECTED es final; la decisión no se reescribe;
--   · el biológico no vuelve a NOT_RUN/PENDING una vez leído;
--   · las horas de la decisión y del biológico las pone el servidor.
CREATE FUNCTION public.dx_sterilization_loads_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  mutable text[] := ARRAY['status', 'decidedAt', 'decidedById', 'rejectionReason',
    'biologicalResult', 'biologicalResultAt', 'biologicalResultById', 'updatedAt'];
BEGIN
  IF TG_OP IN ('DELETE', 'TRUNCATE') THEN
    IF EXISTS (
      SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = current_user AND rolsuper
    ) THEN
      RETURN OLD;
    END IF;
    RAISE EXCEPTION 'sterilization_loads: una carga no se borra (DX-192)'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF (pg_catalog.to_jsonb(NEW) - mutable) IS DISTINCT FROM (pg_catalog.to_jsonb(OLD) - mutable) THEN
    RAISE EXCEPTION 'sterilization_loads: lo registrado de una carga no se edita (DX-192)'
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW."status" IS DISTINCT FROM OLD."status" THEN
    IF NOT (
      (OLD."status" = 'QUARANTINE' AND NEW."status" IN ('RELEASED', 'REJECTED'))
      OR (OLD."status" = 'RELEASED' AND NEW."status" = 'REJECTED'
          AND NEW."biologicalResult" = 'POSITIVE')
    ) THEN
      RAISE EXCEPTION 'sterilization_loads: cambio de estado no permitido (DX-192)'
        USING ERRCODE = 'restrict_violation';
    END IF;
    NEW."decidedAt" := pg_catalog.timezone('UTC', pg_catalog.now());
  ELSIF NEW."decidedAt" IS DISTINCT FROM OLD."decidedAt"
     OR NEW."decidedById" IS DISTINCT FROM OLD."decidedById"
     OR NEW."rejectionReason" IS DISTINCT FROM OLD."rejectionReason" THEN
    RAISE EXCEPTION 'sterilization_loads: la decisión de una carga no se reescribe (DX-192)'
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW."biologicalResult" IS DISTINCT FROM OLD."biologicalResult" THEN
    IF NEW."biologicalResult" NOT IN ('NEGATIVE', 'POSITIVE')
       OR (OLD."biologicalResult" IN ('NEGATIVE', 'POSITIVE') AND NEW."biologicalResult" NOT IN ('NEGATIVE', 'POSITIVE')) THEN
      RAISE EXCEPTION 'sterilization_loads: el biológico leído no vuelve atrás (DX-192)'
        USING ERRCODE = 'restrict_violation';
    END IF;
    NEW."biologicalResultAt" := pg_catalog.timezone('UTC', pg_catalog.now());
  ELSIF NEW."biologicalResultAt" IS DISTINCT FROM OLD."biologicalResultAt"
     OR NEW."biologicalResultById" IS DISTINCT FROM OLD."biologicalResultById" THEN
    RAISE EXCEPTION 'sterilization_loads: el autor del biológico no se reescribe (DX-192)'
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "sterilization_loads_guard"
  BEFORE UPDATE OR DELETE ON "sterilization_loads"
  FOR EACH ROW EXECUTE FUNCTION public.dx_sterilization_loads_guard();
CREATE TRIGGER "sterilization_loads_no_truncate"
  BEFORE TRUNCATE ON "sterilization_loads"
  FOR EACH STATEMENT EXECUTE FUNCTION public.dx_sterilization_loads_guard();

ALTER TABLE "sterilization_loads" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "sterilization_loads"
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
ALTER TABLE "sterilization_loads" FORCE ROW LEVEL SECURITY;

-- La app lee, registra, decide y anota el biológico (también bloquea con FOR
-- UPDATE); nunca borra.
REVOKE DELETE, TRUNCATE ON "sterilization_loads" FROM dentalix_app;

-- ---------------------------------------------------------------------------
-- sterilization_package_uses
-- ---------------------------------------------------------------------------

CREATE TABLE "sterilization_package_uses" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "locationId" UUID NOT NULL,
    "loadId" UUID NOT NULL,
    "appointmentId" UUID NOT NULL,
    "patientId" UUID NOT NULL,
    "packageDescription" VARCHAR(200),
    "createdById" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "sterilization_package_uses_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "sterilization_package_uses_tenantId_fkey"
      FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    -- La carga, de la MISMA clínica y sede que el uso.
    CONSTRAINT "sterilization_package_uses_load_fkey"
      FOREIGN KEY ("tenantId", "locationId", "loadId")
      REFERENCES "sterilization_loads"("tenantId", "locationId", "id")
      ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "sterilization_package_uses_patient_fkey"
      FOREIGN KEY ("tenantId", "patientId") REFERENCES "patients"("tenantId", "id")
      ON DELETE RESTRICT ON UPDATE CASCADE,
    -- La cita, de la MISMA clínica Y del MISMO paciente.
    CONSTRAINT "sterilization_package_uses_appointment_fkey"
      FOREIGN KEY ("tenantId", "patientId", "appointmentId")
      REFERENCES "appointments"("tenantId", "patientId", "id")
      ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "sterilization_package_uses_description_check" CHECK (
      "packageDescription" IS NULL OR char_length(btrim("packageDescription")) BETWEEN 1 AND 200
    )
);

-- Afectados de una carga (y lado hijo de la FK a la carga).
CREATE INDEX "sterilization_package_uses_load_idx"
  ON "sterilization_package_uses"("tenantId", "loadId");
-- Paquetes del paciente (y lado hijo de la FK al paciente).
CREATE INDEX "sterilization_package_uses_patient_idx"
  ON "sterilization_package_uses"("tenantId", "patientId", "createdAt" DESC);
-- Paquetes de la cita (y lado hijo de la FK a la cita).
CREATE INDEX "sterilization_package_uses_appointment_idx"
  ON "sterilization_package_uses"("tenantId", "patientId", "appointmentId");

-- Al insertar: solo de una carga LIBERADA y de la sede de la cita; la hora la
-- pone el servidor.
CREATE FUNCTION public.dx_sterilization_package_uses_before_insert() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public."sterilization_loads" l
     WHERE l."tenantId" = NEW."tenantId" AND l."id" = NEW."loadId"
       AND l."status" = 'RELEASED'
  ) THEN
    RAISE EXCEPTION 'sterilization_package_uses: solo se usan paquetes de una carga liberada (DX-192)'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public."appointments" a
     WHERE a."tenantId" = NEW."tenantId" AND a."id" = NEW."appointmentId"
       AND a."locationId" = NEW."locationId"
  ) THEN
    RAISE EXCEPTION 'sterilization_package_uses: la carga es de otra sede que la cita (DX-192)'
      USING ERRCODE = 'check_violation';
  END IF;
  NEW."createdAt" := pg_catalog.timezone('UTC', pg_catalog.now());
  RETURN NEW;
END;
$$;

CREATE TRIGGER "sterilization_package_uses_before_insert"
  BEFORE INSERT ON "sterilization_package_uses"
  FOR EACH ROW EXECUTE FUNCTION public.dx_sterilization_package_uses_before_insert();

-- Solo de añadir: nunca UPDATE (salvo la fusión de pacientes, que reasigna el
-- paciente por su puerta); DELETE/TRUNCATE solo un superusuario.
CREATE FUNCTION public.dx_sterilization_package_uses_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  -- DX-266: la fusión de pacientes solo reasigna el paciente (el resto de
  -- la fila no cambia): ver public.dx_patient_merge_gate.
  IF TG_OP = 'UPDATE' AND TG_LEVEL = 'ROW' AND public.dx_patient_merge_active() THEN
    IF public.dx_patient_merge_gate(TG_TABLE_NAME, pg_catalog.to_jsonb(OLD), pg_catalog.to_jsonb(NEW)) THEN
      RETURN NEW;
    END IF;
  END IF;
  IF TG_OP IN ('DELETE', 'TRUNCATE') AND EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = current_user AND rolsuper
  ) THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'sterilization_package_uses: un paquete usado no se modifica ni se borra (DX-192)'
    USING ERRCODE = 'insufficient_privilege';
END;
$$;

CREATE TRIGGER "sterilization_package_uses_guard"
  BEFORE UPDATE OR DELETE ON "sterilization_package_uses"
  FOR EACH ROW EXECUTE FUNCTION public.dx_sterilization_package_uses_guard();
CREATE TRIGGER "sterilization_package_uses_no_truncate"
  BEFORE TRUNCATE ON "sterilization_package_uses"
  FOR EACH STATEMENT EXECUTE FUNCTION public.dx_sterilization_package_uses_guard();

ALTER TABLE "sterilization_package_uses" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "sterilization_package_uses"
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
ALTER TABLE "sterilization_package_uses" FORCE ROW LEVEL SECURITY;

-- La app solo inserta y lee (append-only, prisma/append-only-tables.ts).
REVOKE UPDATE, DELETE, TRUNCATE ON "sterilization_package_uses" FROM dentalix_app;

-- ---------------------------------------------------------------------------
-- Fusión de pacientes (DX-266): la lista de 20270219090100 (DX-171, con los
-- envíos y respuestas de la encuesta) + sterilization_package_uses
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.dx_patient_merge_tables()
RETURNS text[]
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT ARRAY[
    'anesthesia_administrations.patientId',
    'appointment_plan_items.patientId',
    'appointment_reserved_overrides.patientId',
    'appointment_status_reversals.patientId',
    'appointment_waitlist.patientId',
    'appointments.patientId',
    'cancellation_fees.patientId',
    'clinical_entries.patientId',
    'clinical_entry_addenda.patientId',
    'clinical_entry_diagnoses.patientId',
    'clinical_record_copies.patientId',
    'closing_queue_dismissals.patientId',
    'collection_notes.patientId',
    'data_processing_consents.patientId',
    'dental_lab_orders.patientId',
    'external_order_copy_links.patientId',
    'external_orders.patientId',
    'leads.patientId',
    'medical_history_reviews.patientId',
    'medical_history_submissions.patientId',
    'medical_history_versions.patientId',
    'online_booking_requests.patientId',
    'online_booking_verifications.patientId',
    'opening_balances.patientId',
    'ortho_cases.patientId',
    'ortho_visits.patientId',
    'patient_access_links.patientId',
    'patient_agreements.patientId',
    'patient_certificate_copy_links.patientId',
    'patient_certificates.patientId',
    'patient_consent_countersignatures.patientId',
    'patient_consents.patientId',
    'patient_coverages.patientId',
    'patient_credit_entries.patientId',
    'patient_credit_refunds.patientId',
    'patient_credit_transfers.patientId',
    'patient_dentition_events.patientId',
    'patient_documents.patientId',
    'patient_implants.patientId',
    'patient_majority_reviews.patientId',
    'patient_recalls.patientId',
    'patient_responsible_parties.patientId',
    'patient_responsible_parties.responsiblePatientId',
    'patient_retention_actions.patientId',
    'payment_links.patientId',
    'payment_plans.patientId',
    'payment_promises.patientId',
    'payment_reports.patientId',
    'payments.patientId',
    'perio_exams.patientId',
    'post_op_checks.patientId',
    'post_op_instruction_deliveries.patientId',
    'prescription_copy_links.patientId',
    'prescriptions.patientId',
    'quote_follow_up_messages.patientId',
    'recall_contacts.patientId',
    'reminder_opt_out_links.patientId',
    'reminder_opt_out_match_warnings.patientId',
    'satisfaction_survey_dispatches.patientId',
    'satisfaction_survey_responses.patientId',
    'sedation_records.patientId',
    'signature_requests.patientId',
    'signed_consent_pdf_links.patientId',
    'signed_consent_pdfs.patientId',
    'staff_tasks.patientId',
    'sterilization_package_uses.patientId',
    'tooth_records.patientId',
    'treatment_plan_acceptances.patientId',
    'treatment_plan_items.patientId',
    'treatment_plan_repricings.patientId',
    'treatment_plans.patientId',
    'waitlist_offers.patientId'
  ]::text[]
$$;
