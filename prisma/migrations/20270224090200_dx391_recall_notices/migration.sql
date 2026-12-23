-- DX-391: avisos automáticos de recall por sede. Un barrido avisa al paciente
-- antes del vencimiento, el día del vencimiento y luego cada N días, hasta un
-- tope de avisos o de meses; se detiene con una cita futura de ese tipo, un
-- «Rechaza», el recall desactivado o el paciente archivado.
--
-- Cambios (aditivos; única relajación: recall_contacts."authorId" admite NULL):
--   location_recall_notice_settings  ajustes por sede (sin fila = apagado).
--                        Sin DELETE para la app.
--   recall_notices       una fila por (recall, vencimiento, etapa): enviado
--                        (SENT), tarea de WhatsApp para recepción (MANUAL) u
--                        omitido (SKIPPED + motivo). El UNIQUE impide que dos
--                        workers manden la misma etapa. Etapa 0 = aviso
--                        previo, 1 = vencimiento, k = vencimiento + (k − 1)
--                        repeticiones. Inmutable: sin UPDATE ni DELETE para la
--                        app (la fusión de pacientes solo reasigna el
--                        paciente).
--   recall_contacts."authorId"  NULL solo con NOTICE_SENT (CHECK NOT VALID; se
--                        valida en 20270224090300). El código anterior siempre
--                        lo rellena.
--   email_outbox_recall_notice_reference_key  un solo email por aviso.
--   dx_patient_merge_tables()  la de 20270221140200 +
--                        recall_notices.patientId (DX-266).
--
-- Las FK de las tablas nuevas van DENTRO de los CREATE TABLE (nacen vacías,
-- DX-134). RLS ENABLE + FORCE con la política NULLIF (DX-251). Funciones con
-- search_path fijo y pg_temp al final (SEC-032).
--
-- Vuelta atrás: desplegar la API anterior, recrear dx_patient_merge_tables con
-- la definición de 20270221140200 y
--   DROP TABLE public."recall_notices";
--   DROP TABLE public."location_recall_notice_settings";
--   DROP FUNCTION public.dx_recall_notices_guard();
--   DROP INDEX public."email_outbox_recall_notice_reference_key";
--   DROP TYPE "RecallNoticeStatus"; DROP TYPE "RecallNoticeSkipReason";
--   (recall_contacts."authorId" no vuelve a NOT NULL si hay NOTICE_SENT.)

SET LOCAL lock_timeout = '5s';

CREATE TYPE "RecallNoticeStatus" AS ENUM ('SENT', 'MANUAL', 'SKIPPED');
CREATE TYPE "RecallNoticeSkipReason" AS ENUM (
  'OPTED_OUT',
  'CHANNEL_NONE',
  'NO_CONSENT',
  'NO_EMAIL',
  'NO_PHONE',
  'NO_LINK_HOST',
  'RECENT_NOTICE'
);

-- ---------------------------------------------------------------------------
-- location_recall_notice_settings
-- ---------------------------------------------------------------------------

CREATE TABLE "location_recall_notice_settings" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "locationId" UUID NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "daysBefore" INTEGER NOT NULL,
    "repeatEveryDays" INTEGER NOT NULL,
    "maxNotices" INTEGER NOT NULL,
    "maxMonthsOverdue" INTEGER NOT NULL,
    "sendFromHour" INTEGER NOT NULL,
    "sendUntilHour" INTEGER NOT NULL,
    "updatedById" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "location_recall_notice_settings_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "location_recall_notice_settings_tenantId_fkey"
      FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "location_recall_notice_settings_location_fkey"
      FOREIGN KEY ("tenantId", "locationId") REFERENCES "locations"("tenantId", "id")
      ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "location_recall_notice_settings_updated_by_fkey"
      FOREIGN KEY ("updatedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    -- Los mismos límites que la API (400 en español antes).
    CONSTRAINT "location_recall_notice_settings_sequence_check" CHECK (
      "daysBefore" BETWEEN 0 AND 60
      AND "repeatEveryDays" BETWEEN 7 AND 180
      AND "maxNotices" BETWEEN 1 AND 12
      AND "maxMonthsOverdue" BETWEEN 1 AND 24
    ),
    CONSTRAINT "location_recall_notice_settings_window_check" CHECK (
      "sendFromHour" BETWEEN 0 AND 23
      AND "sendUntilHour" BETWEEN 1 AND 24
      AND "sendUntilHour" > "sendFromHour"
    )
);

CREATE UNIQUE INDEX "location_recall_notice_settings_tenant_location_key"
  ON "location_recall_notice_settings"("tenantId", "locationId");
CREATE INDEX "location_recall_notice_settings_updated_by_idx"
  ON "location_recall_notice_settings"("updatedById") WHERE "updatedById" IS NOT NULL;

ALTER TABLE "location_recall_notice_settings" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "location_recall_notice_settings"
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
ALTER TABLE "location_recall_notice_settings" FORCE ROW LEVEL SECURITY;

REVOKE DELETE, TRUNCATE ON "location_recall_notice_settings" FROM dentalix_app;

-- ---------------------------------------------------------------------------
-- recall_notices
-- ---------------------------------------------------------------------------

CREATE TABLE "recall_notices" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    -- Puntero suave: la fusión de pacientes borra el recall repetido del mismo
    -- tipo; sus avisos siguen siendo historia del paciente conservado.
    "recallId" UUID NOT NULL,
    "patientId" UUID NOT NULL,
    "locationId" UUID NOT NULL,
    "dueAt" DATE NOT NULL,
    "stage" SMALLINT NOT NULL,
    "status" "RecallNoticeStatus" NOT NULL,
    "reason" "RecallNoticeSkipReason",
    "recipientMasked" TEXT,
    "language" TEXT,
    "emailOutboxId" UUID,
    "decidedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "recall_notices_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "recall_notices_tenantId_fkey"
      FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "recall_notices_patient_fkey"
      FOREIGN KEY ("tenantId", "patientId") REFERENCES "patients"("tenantId", "id")
      ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "recall_notices_location_fkey"
      FOREIGN KEY ("tenantId", "locationId") REFERENCES "locations"("tenantId", "id")
      ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "recall_notices_stage_check" CHECK ("stage" BETWEEN 0 AND 200),
    -- Enviado: el email, el destinatario enmascarado y el idioma. Tarea de
    -- WhatsApp: nada del envío. Omitido: solo su motivo.
    CONSTRAINT "recall_notices_state_check" CHECK (
      CASE "status"
        WHEN 'SENT' THEN "reason" IS NULL
          AND "emailOutboxId" IS NOT NULL
          AND "recipientMasked" IS NOT NULL
          AND char_length("recipientMasked") BETWEEN 1 AND 320
          AND "language" IS NOT NULL
          AND "language" IN ('es', 'en')
        ELSE ("reason" IS NOT NULL) = ("status" = 'SKIPPED')
          AND "emailOutboxId" IS NULL
          AND "recipientMasked" IS NULL
          AND "language" IS NULL
      END
    )
);

CREATE UNIQUE INDEX "recall_notices_recall_due_stage_key"
  ON "recall_notices"("tenantId", "recallId", "dueAt", "stage");
CREATE INDEX "recall_notices_patient_idx"
  ON "recall_notices"("tenantId", "patientId", "decidedAt");
CREATE INDEX "recall_notices_location_idx"
  ON "recall_notices"("tenantId", "locationId", "decidedAt");

-- DELETE/TRUNCATE solo un superusuario (purga y limpieza de test).
CREATE FUNCTION public.dx_recall_notices_guard() RETURNS trigger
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
  RAISE EXCEPTION 'recall_notices: un aviso de recall registrado no se modifica ni se borra (DX-391)'
    USING ERRCODE = 'insufficient_privilege';
END;
$$;

CREATE TRIGGER "recall_notices_guard"
  BEFORE UPDATE OR DELETE ON "recall_notices"
  FOR EACH ROW EXECUTE FUNCTION public.dx_recall_notices_guard();
CREATE TRIGGER "recall_notices_no_truncate"
  BEFORE TRUNCATE ON "recall_notices"
  FOR EACH STATEMENT EXECUTE FUNCTION public.dx_recall_notices_guard();

ALTER TABLE "recall_notices" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "recall_notices"
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
ALTER TABLE "recall_notices" FORCE ROW LEVEL SECURITY;

REVOKE UPDATE, DELETE, TRUNCATE ON "recall_notices" FROM dentalix_app;

-- ---------------------------------------------------------------------------
-- recall_contacts: el aviso automático no tiene autor
-- ---------------------------------------------------------------------------

ALTER TABLE "recall_contacts" ALTER COLUMN "authorId" DROP NOT NULL;
ALTER TABLE "recall_contacts" ADD CONSTRAINT "recall_contacts_author_check"
  CHECK (("authorId" IS NULL) = ("outcome" = 'NOTICE_SENT')) NOT VALID;

-- ---------------------------------------------------------------------------
-- email_outbox: un email por aviso (DX-272)
-- ---------------------------------------------------------------------------
-- La plantilla acaba de nacer: el predicado no casa con ninguna fila.
CREATE UNIQUE INDEX "email_outbox_recall_notice_reference_key"
  ON "email_outbox" ("tenantId", "referenceId")
  WHERE "template" = 'recall-notice' AND "referenceId" IS NOT NULL;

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
