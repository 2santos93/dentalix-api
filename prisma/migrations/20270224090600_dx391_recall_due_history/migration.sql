-- DX-391 (C): embudo de recall. `patient_recalls` solo guarda el vencimiento
-- VIGENTE: al hacerse el control, el anterior desaparecía y no se podía contar
-- cuántos de los que vencieron volvieron.
--
--   recall_due_history   un vencimiento ya cerrado: el que tenía el recall
--                        cuando el reloj AVANZÓ (se hizo el control). La escribe
--                        solo el trigger de patient_recalls. Inmutable salvo la
--                        fusión de pacientes.
--   location_recall_settings."bookingGoalPercent"  meta de reservas (1–100) de
--                        la sede; NULL = sin meta.
--   dx_patient_merge_tables()  la de 20270224090400 +
--                        recall_due_history.patientId (DX-266).
--
-- Cambiar el intervalo o corregir la fecha hacia atrás no cierra un ciclo: no
-- deja historia. La historia empieza en el despliegue: antes no se guardaba el
-- intervalo de entonces y no se puede reconstruir con exactitud.
--
-- Vuelta atrás: desplegar la API anterior, borrar el trigger
-- patient_recalls_due_history y su función, recrear dx_patient_merge_tables con
-- la definición de 20270224090400, y quitar la tabla y la columna.
SET LOCAL lock_timeout = '5s';

ALTER TABLE "location_recall_settings"
  ADD COLUMN "bookingGoalPercent" INTEGER,
  ADD CONSTRAINT "location_recall_settings_goal_check"
    CHECK ("bookingGoalPercent" BETWEEN 1 AND 100);

CREATE TABLE "recall_due_history" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenantId" UUID NOT NULL,
    "patientId" UUID NOT NULL,
    -- Puntero suave, como recall_notices: la fusión borra el recall repetido.
    "recallId" UUID NOT NULL,
    "recallTypeId" UUID NOT NULL,
    -- La sede del paciente al cerrarse (la de su última visita o la del recall).
    "locationId" UUID NOT NULL,
    -- El control del que salía el vencimiento.
    "lastDoneAt" DATE NOT NULL,
    "dueAt" DATE NOT NULL,
    "closedAt" TIMESTAMP(3) NOT NULL DEFAULT timezone('UTC'::text, now()),

    CONSTRAINT "recall_due_history_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "recall_due_history_tenantId_fkey"
      FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "recall_due_history_patient_fkey"
      FOREIGN KEY ("tenantId", "patientId") REFERENCES "patients"("tenantId", "id")
      ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "recall_due_history_type_fkey"
      FOREIGN KEY ("tenantId", "recallTypeId") REFERENCES "recall_types"("tenantId", "id")
      ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "recall_due_history_location_fkey"
      FOREIGN KEY ("tenantId", "locationId") REFERENCES "locations"("tenantId", "id")
      ON DELETE RESTRICT ON UPDATE CASCADE
);

-- Un cierre por recall y control: deshacer el control y repetirlo no duplica.
CREATE UNIQUE INDEX "recall_due_history_recall_done_key"
  ON "recall_due_history"("tenantId", "recallId", "lastDoneAt");
CREATE INDEX "recall_due_history_due_idx"
  ON "recall_due_history"("tenantId", "dueAt");
CREATE INDEX "recall_due_history_patient_idx"
  ON "recall_due_history"("tenantId", "patientId", "recallTypeId", "lastDoneAt");
CREATE INDEX "recall_due_history_type_idx"
  ON "recall_due_history"("tenantId", "recallTypeId");
CREATE INDEX "recall_due_history_location_idx"
  ON "recall_due_history"("tenantId", "locationId");

CREATE FUNCTION public.dx_recall_due_history_guard() RETURNS trigger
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
  RAISE EXCEPTION 'recall_due_history: un vencimiento cerrado no se modifica ni se borra (DX-391)'
    USING ERRCODE = 'insufficient_privilege';
END;
$$;

CREATE TRIGGER "recall_due_history_guard"
  BEFORE UPDATE OR DELETE ON "recall_due_history"
  FOR EACH ROW EXECUTE FUNCTION public.dx_recall_due_history_guard();
CREATE TRIGGER "recall_due_history_no_truncate"
  BEFORE TRUNCATE ON "recall_due_history"
  FOR EACH STATEMENT EXECUTE FUNCTION public.dx_recall_due_history_guard();

ALTER TABLE "recall_due_history" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "recall_due_history"
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
ALTER TABLE "recall_due_history" FORCE ROW LEVEL SECURITY;

REVOKE UPDATE, DELETE, TRUNCATE ON "recall_due_history" FROM dentalix_app;

-- Por conjuntos (tablas de transición), no por fila. SECURITY INVOKER: la RLS
-- de quien escribe el recall.
CREATE FUNCTION public.dx_recall_due_history_on_recalls() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  INSERT INTO public."recall_due_history"
    ("tenantId", "patientId", "recallId", "recallTypeId", "locationId", "lastDoneAt", "dueAt")
  SELECT o."tenantId", n."patientId", o."id", o."recallTypeId",
         coalesce(o."visitLocationId", o."locationId"), o."lastDoneAt", o."dueAt"
    FROM old_rows o
    JOIN new_rows n ON n."id" = o."id"
   WHERE o."active"
     AND n."lastDoneAt" > o."lastDoneAt"
  ON CONFLICT ("tenantId", "recallId", "lastDoneAt") DO NOTHING;
  RETURN NULL;
END;
$$;

CREATE TRIGGER "patient_recalls_due_history"
  AFTER UPDATE ON "patient_recalls"
  REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION public.dx_recall_due_history_on_recalls();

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
    'recall_booking_links.patientId',
    'recall_contacts.patientId',
    'recall_due_history.patientId',
    'recall_notices.patientId',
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
