-- DX-391: enlace de autorreserva del aviso de recall. Un token de 14 días y un
-- solo uso que abre una sesión de la reserva online (DX-016) atada al
-- paciente, la sede y el tipo de cita del recall.
--
-- Cambios (aditivos):
--   recall_booking_links  el enlace: solo el SHA-256 del token. Lo crea el
--                        barrido en la transacción del aviso; "usedAt" lo pone
--                        la reserva. Sin DELETE para la app.
--   online_booking_verifications."recallBookingLinkId"  la sesión que abrió un
--                        enlace (NULL en las demás). FK NOT VALID; se valida
--                        en 20270224090500.
--   dx_patient_merge_tables()  la de 20270224090200 +
--                        recall_booking_links.patientId (DX-266).
--
-- Vuelta atrás: desplegar la API anterior, recrear dx_patient_merge_tables con
-- la definición de 20270224090200, quitar la columna de
-- online_booking_verifications y la tabla recall_booking_links.
SET LOCAL lock_timeout = '5s';

CREATE TABLE "recall_booking_links" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "patientId" UUID NOT NULL,
    -- Puntero suave, como recall_notices: la fusión borra el recall repetido.
    "recallId" UUID NOT NULL,
    "locationId" UUID NOT NULL,
    "appointmentTypeId" UUID NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "usedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "recall_booking_links_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "recall_booking_links_tenantId_fkey"
      FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "recall_booking_links_patient_fkey"
      FOREIGN KEY ("tenantId", "patientId") REFERENCES "patients"("tenantId", "id")
      ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "recall_booking_links_location_fkey"
      FOREIGN KEY ("tenantId", "locationId") REFERENCES "locations"("tenantId", "id")
      ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "recall_booking_links_type_fkey"
      FOREIGN KEY ("tenantId", "appointmentTypeId") REFERENCES "appointment_types"("tenantId", "id")
      ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "recall_booking_links_token_check" CHECK ("tokenHash" ~ '^[0-9a-f]{64}$'),
    CONSTRAINT "recall_booking_links_expiry_check" CHECK ("expiresAt" > "createdAt")
);

CREATE UNIQUE INDEX "recall_booking_links_tenant_id_key"
  ON "recall_booking_links"("tenantId", "id");
CREATE UNIQUE INDEX "recall_booking_links_token_key"
  ON "recall_booking_links"("tenantId", "tokenHash");
CREATE INDEX "recall_booking_links_patient_idx"
  ON "recall_booking_links"("tenantId", "patientId");
CREATE INDEX "recall_booking_links_location_idx"
  ON "recall_booking_links"("tenantId", "locationId");
CREATE INDEX "recall_booking_links_type_idx"
  ON "recall_booking_links"("tenantId", "appointmentTypeId");

ALTER TABLE "recall_booking_links" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "recall_booking_links"
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
ALTER TABLE "recall_booking_links" FORCE ROW LEVEL SECURITY;

REVOKE DELETE, TRUNCATE ON "recall_booking_links" FROM dentalix_app;

ALTER TABLE "online_booking_verifications" ADD COLUMN "recallBookingLinkId" UUID;
ALTER TABLE "online_booking_verifications"
  ADD CONSTRAINT "online_booking_verifications_recall_link_fkey"
  FOREIGN KEY ("tenantId", "recallBookingLinkId") REFERENCES "recall_booking_links"("tenantId", "id")
  ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
CREATE INDEX "online_booking_verifications_recall_link_idx"
  ON "online_booking_verifications"("tenantId", "recallBookingLinkId");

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
