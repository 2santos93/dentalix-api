-- DX-444: series fotográficas del paciente.
--
-- Cambios:
--   patient_photo_series        una serie por fila: plantilla de plataforma
--                     (sus tomas viven en el código, photo-series-templates.ts),
--                     día de la toma y etiqueta opcional. Solo se anula, con
--                     motivo.
--   patient_photo_series_items  qué documento ocupa cada toma. La foto sigue
--                     siendo un patient_documents (PHOTO) inalterable: aquí solo
--                     se enlaza. Reemplazar cierra el enlace anterior (quién y
--                     cuándo) y añade otro; nada se borra.
--   dx_patient_merge_tables()   la de DX-192 (20270219140200) +
--                     patient_photo_series.patientId. Los enlaces no llevan
--                     paciente: siguen a su serie y a su documento.
--
-- RLS ENABLE + FORCE con la política NULLIF (DX-251); FK compuestas (SEC-004)
-- y directa a tenants con RESTRICT, dentro de los CREATE TABLE.
--
-- Compatible hacia atrás: tablas nuevas y una función de catálogo que solo
-- AÑADE una entrada. Vuelta atrás: desplegar la API anterior, recrear
-- dx_patient_merge_tables con la lista de 20270219140200 y borrar las tablas.

SET LOCAL lock_timeout = '5s';

CREATE TYPE "PhotoSeriesTemplate" AS ENUM ('ORTHODONTICS', 'AESTHETIC_BEFORE_AFTER');

-- ---------------------------------------------------------------------------
-- patient_photo_series
-- ---------------------------------------------------------------------------
CREATE TABLE "patient_photo_series" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "patientId" UUID NOT NULL,
    "locationId" UUID NOT NULL,
    "template" "PhotoSeriesTemplate" NOT NULL,
    "takenOn" DATE NOT NULL,
    "label" VARCHAR(80),
    "createdById" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "voidedAt" TIMESTAMP(3),
    "voidedById" UUID,
    "voidReason" VARCHAR(500),

    CONSTRAINT "patient_photo_series_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "patient_photo_series_tenantId_fkey"
      FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "patient_photo_series_patient_fkey"
      FOREIGN KEY ("tenantId", "patientId") REFERENCES "patients"("tenantId", "id")
      ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "patient_photo_series_location_fkey"
      FOREIGN KEY ("tenantId", "locationId") REFERENCES "locations"("tenantId", "id")
      ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "patient_photo_series_created_by_fkey"
      FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "patient_photo_series_voided_by_fkey"
      FOREIGN KEY ("voidedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "patient_photo_series_label_check"
      CHECK ("label" IS NULL OR char_length(btrim("label")) BETWEEN 1 AND 80),
    CONSTRAINT "patient_photo_series_void_check" CHECK (
      (("voidedAt" IS NULL) = ("voidedById" IS NULL))
      AND (("voidedAt" IS NULL) = ("voidReason" IS NULL))
      AND ("voidReason" IS NULL OR char_length(btrim("voidReason")) BETWEEN 3 AND 500)
    )
);

-- Destino de la FK compuesta de los enlaces (SEC-004).
CREATE UNIQUE INDEX "patient_photo_series_tenant_id_key"
  ON "patient_photo_series"("tenantId", "id");
-- La ficha, de la más reciente a la más antigua (y lado hijo de la FK).
CREATE INDEX "patient_photo_series_patient_idx"
  ON "patient_photo_series"("tenantId", "patientId", "takenOn" DESC);
CREATE INDEX "patient_photo_series_location_idx"
  ON "patient_photo_series"("tenantId", "locationId");
CREATE INDEX "patient_photo_series_created_by_idx" ON "patient_photo_series"("createdById");
CREATE INDEX "patient_photo_series_voided_by_idx" ON "patient_photo_series"("voidedById");

-- Nace sin anular y con la hora del servidor.
CREATE FUNCTION public.dx_patient_photo_series_before_insert() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW."voidedAt" IS NOT NULL THEN
    RAISE EXCEPTION 'patient_photo_series: una serie nace sin anular (DX-444)'
      USING ERRCODE = 'check_violation';
  END IF;
  NEW."createdAt" := pg_catalog.timezone('UTC', pg_catalog.now());
  RETURN NEW;
END;
$$;

CREATE TRIGGER "patient_photo_series_before_insert"
  BEFORE INSERT ON "patient_photo_series"
  FOR EACH ROW EXECUTE FUNCTION public.dx_patient_photo_series_before_insert();

-- Guarda: el único cambio es anular, una vez. DELETE/TRUNCATE solo un
-- superusuario (limpieza de test).
CREATE FUNCTION public.dx_patient_photo_series_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  mutable text[] := ARRAY['voidedAt', 'voidedById', 'voidReason'];
BEGIN
  -- DX-266: la fusión de pacientes solo reasigna el paciente (el resto de
  -- la fila no cambia): ver public.dx_patient_merge_gate.
  IF TG_OP = 'UPDATE' AND TG_LEVEL = 'ROW' AND public.dx_patient_merge_active() THEN
    IF public.dx_patient_merge_gate(TG_TABLE_NAME, pg_catalog.to_jsonb(OLD), pg_catalog.to_jsonb(NEW)) THEN
      RETURN NEW;
    END IF;
  END IF;
  IF TG_OP IN ('DELETE', 'TRUNCATE') THEN
    IF EXISTS (
      SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = current_user AND rolsuper
    ) THEN
      RETURN OLD;
    END IF;
    RAISE EXCEPTION 'patient_photo_series: una serie no se borra; se anula (DX-444)'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF OLD."voidedAt" IS NOT NULL OR NEW."voidedAt" IS NULL
     OR (pg_catalog.to_jsonb(NEW) - mutable) IS DISTINCT FROM (pg_catalog.to_jsonb(OLD) - mutable) THEN
    RAISE EXCEPTION 'patient_photo_series: una serie solo se anula, una vez (DX-444)'
      USING ERRCODE = 'restrict_violation';
  END IF;
  NEW."voidedAt" := pg_catalog.timezone('UTC', pg_catalog.now());
  RETURN NEW;
END;
$$;

CREATE TRIGGER "patient_photo_series_guard"
  BEFORE UPDATE OR DELETE ON "patient_photo_series"
  FOR EACH ROW EXECUTE FUNCTION public.dx_patient_photo_series_guard();
CREATE TRIGGER "patient_photo_series_no_truncate"
  BEFORE TRUNCATE ON "patient_photo_series"
  FOR EACH STATEMENT EXECUTE FUNCTION public.dx_patient_photo_series_guard();

ALTER TABLE "patient_photo_series" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "patient_photo_series"
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
ALTER TABLE "patient_photo_series" FORCE ROW LEVEL SECURITY;

REVOKE DELETE, TRUNCATE ON "patient_photo_series" FROM dentalix_app;

-- ---------------------------------------------------------------------------
-- patient_photo_series_items
-- ---------------------------------------------------------------------------
CREATE TABLE "patient_photo_series_items" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "seriesId" UUID NOT NULL,
    "position" INTEGER NOT NULL,
    "documentId" UUID NOT NULL,
    "linkedById" UUID NOT NULL,
    "linkedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "replacedAt" TIMESTAMP(3),
    "replacedById" UUID,

    CONSTRAINT "patient_photo_series_items_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "patient_photo_series_items_tenantId_fkey"
      FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "patient_photo_series_items_series_fkey"
      FOREIGN KEY ("tenantId", "seriesId") REFERENCES "patient_photo_series"("tenantId", "id")
      ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "patient_photo_series_items_document_fkey"
      FOREIGN KEY ("tenantId", "documentId") REFERENCES "patient_documents"("tenantId", "id")
      ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "patient_photo_series_items_linked_by_fkey"
      FOREIGN KEY ("linkedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "patient_photo_series_items_replaced_by_fkey"
      FOREIGN KEY ("replacedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "patient_photo_series_items_position_check" CHECK ("position" BETWEEN 1 AND 20),
    CONSTRAINT "patient_photo_series_items_replaced_check"
      CHECK (("replacedAt" IS NULL) = ("replacedById" IS NULL))
);

-- Una foto viva por toma, y una foto no ocupa dos tomas de la misma serie.
CREATE UNIQUE INDEX "patient_photo_series_items_live_position_key"
  ON "patient_photo_series_items"("tenantId", "seriesId", "position") WHERE "replacedAt" IS NULL;
CREATE UNIQUE INDEX "patient_photo_series_items_live_document_key"
  ON "patient_photo_series_items"("tenantId", "seriesId", "documentId") WHERE "replacedAt" IS NULL;
-- Lados hijos de las FK.
CREATE INDEX "patient_photo_series_items_series_idx"
  ON "patient_photo_series_items"("tenantId", "seriesId", "position");
CREATE INDEX "patient_photo_series_items_document_idx"
  ON "patient_photo_series_items"("tenantId", "documentId");
CREATE INDEX "patient_photo_series_items_linked_by_idx" ON "patient_photo_series_items"("linkedById");
CREATE INDEX "patient_photo_series_items_replaced_by_idx" ON "patient_photo_series_items"("replacedById");

-- Solo una foto vigente del MISMO paciente, en una serie sin anular.
CREATE FUNCTION public.dx_patient_photo_series_items_before_insert() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW."replacedAt" IS NOT NULL OR NOT EXISTS (
    SELECT 1
      FROM public."patient_photo_series" s
      JOIN public."patient_documents" d
        ON d."tenantId" = s."tenantId" AND d."patientId" = s."patientId"
     WHERE s."tenantId" = NEW."tenantId" AND s."id" = NEW."seriesId" AND s."voidedAt" IS NULL
       AND d."id" = NEW."documentId" AND d."category" = 'PHOTO' AND d."voidedAt" IS NULL
  ) THEN
    RAISE EXCEPTION 'patient_photo_series_items: solo una foto vigente del paciente en una serie sin anular (DX-444)'
      USING ERRCODE = 'check_violation';
  END IF;
  NEW."linkedAt" := pg_catalog.timezone('UTC', pg_catalog.now());
  RETURN NEW;
END;
$$;

CREATE TRIGGER "patient_photo_series_items_before_insert"
  BEFORE INSERT ON "patient_photo_series_items"
  FOR EACH ROW EXECUTE FUNCTION public.dx_patient_photo_series_items_before_insert();

-- Guarda: el único cambio es cerrar el enlace, una vez.
CREATE FUNCTION public.dx_patient_photo_series_items_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  mutable text[] := ARRAY['replacedAt', 'replacedById'];
BEGIN
  IF TG_OP IN ('DELETE', 'TRUNCATE') THEN
    IF EXISTS (
      SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = current_user AND rolsuper
    ) THEN
      RETURN OLD;
    END IF;
    RAISE EXCEPTION 'patient_photo_series_items: un enlace no se borra (DX-444)'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF OLD."replacedAt" IS NOT NULL OR NEW."replacedAt" IS NULL
     OR (pg_catalog.to_jsonb(NEW) - mutable) IS DISTINCT FROM (pg_catalog.to_jsonb(OLD) - mutable) THEN
    RAISE EXCEPTION 'patient_photo_series_items: un enlace solo se reemplaza, una vez (DX-444)'
      USING ERRCODE = 'restrict_violation';
  END IF;
  NEW."replacedAt" := pg_catalog.timezone('UTC', pg_catalog.now());
  RETURN NEW;
END;
$$;

CREATE TRIGGER "patient_photo_series_items_guard"
  BEFORE UPDATE OR DELETE ON "patient_photo_series_items"
  FOR EACH ROW EXECUTE FUNCTION public.dx_patient_photo_series_items_guard();
CREATE TRIGGER "patient_photo_series_items_no_truncate"
  BEFORE TRUNCATE ON "patient_photo_series_items"
  FOR EACH STATEMENT EXECUTE FUNCTION public.dx_patient_photo_series_items_guard();

ALTER TABLE "patient_photo_series_items" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "patient_photo_series_items"
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
ALTER TABLE "patient_photo_series_items" FORCE ROW LEVEL SECURITY;

REVOKE DELETE, TRUNCATE ON "patient_photo_series_items" FROM dentalix_app;

-- ---------------------------------------------------------------------------
-- Fusión de pacientes (DX-266)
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
    'patient_photo_series.patientId',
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
