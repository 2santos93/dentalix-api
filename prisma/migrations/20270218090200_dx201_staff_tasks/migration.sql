-- DX-201: tareas internas simples dentro de «Pendientes». Un encargo entre el
-- personal («llamar con el resultado de la RX», «pedir autorización al
-- seguro», «el doctor revisa este presupuesto») con responsable (una persona
-- o un rol de la sede), vencimiento opcional, prioridad, paciente o cita
-- opcionales y un hilo de notas de solo añadir. No es historia clínica.
--
-- Cambios (todos ADITIVOS, compatibles hacia atrás: el código anterior no lee
-- ni escribe nada de esto):
--   staff_tasks          la tarea. FK COMPUESTAS por clínica a sede,
--                        paciente y cita (del MISMO paciente: con cita hay
--                        paciente, CHECK); FK a users del responsable, de
--                        quien la crea y de quien la cierra.
--                        Responsable: una persona O un rol, nunca los dos
--                        (CHECK). Estado y columnas del cierre coherentes
--                        (CHECK). Guarda: nace abierta; la identidad, el
--                        paciente y la cita no cambian (salvo el paciente en
--                        la fusión); cerrada no se edita (se reabre); la hora
--                        del cierre y de la supresión la pone el servidor;
--                        suprimida es inmutable. Sin DELETE para la app. Abre
--                        la puerta de la fusión (DX-266).
--   staff_task_notes     el hilo. Solo de añadir: nunca UPDATE; DELETE solo
--                        de las notas de una tarea suprimida (la supresión
--                        parcial del paciente, DX-039) o un superusuario.
--                        La hora la pone el servidor.
--   dx_patient_merge_tables()  la de DX-556 (20270114090200) +
--                        staff_tasks.patientId (lista cerrada de DX-266).
--
-- FK sobre tablas con RLS FORCE (DX-134): van DENTRO de los CREATE TABLE
-- (nacen vacías: la validación no lee filas). FK directa a tenants con
-- RESTRICT. RLS ENABLE + FORCE con la política NULLIF (DX-251). Funciones con
-- search_path fijo y pg_temp al final (SEC-032). Grants: ALTER DEFAULT
-- PRIVILEGES ya cubre a dentalix_app; aquí se le quita lo que no usa.
--
-- Vuelta atrás: desplegar la API anterior, recrear dx_patient_merge_tables con
-- la definición de 20270114090200 y
--   DROP TABLE public."staff_task_notes"; DROP TABLE public."staff_tasks";
--   DROP FUNCTION public.dx_staff_tasks_before_insert();
--   DROP FUNCTION public.dx_staff_tasks_guard();
--   DROP FUNCTION public.dx_staff_task_notes_before_insert();
--   DROP FUNCTION public.dx_staff_task_notes_guard();
--   DROP TYPE "StaffTaskStatus"; DROP TYPE "StaffTaskPriority";

SET LOCAL lock_timeout = '5s';

-- ---------------------------------------------------------------------------
-- Tipos
-- ---------------------------------------------------------------------------

CREATE TYPE "StaffTaskStatus" AS ENUM ('OPEN', 'DONE');
CREATE TYPE "StaffTaskPriority" AS ENUM ('NORMAL', 'HIGH');

-- ---------------------------------------------------------------------------
-- staff_tasks
-- ---------------------------------------------------------------------------

CREATE TABLE "staff_tasks" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "locationId" UUID NOT NULL,
    "title" TEXT NOT NULL,
    "assigneeUserId" UUID,
    "assigneeRole" "ClinicRole",
    "dueOn" DATE,
    "priority" "StaffTaskPriority" NOT NULL DEFAULT 'NORMAL',
    "patientId" UUID,
    "appointmentId" UUID,
    "status" "StaffTaskStatus" NOT NULL DEFAULT 'OPEN',
    "createdById" UUID NOT NULL,
    "doneAt" TIMESTAMP(3),
    "doneById" UUID,
    "suppressedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "staff_tasks_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "staff_tasks_tenantId_fkey"
      FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "staff_tasks_location_fkey"
      FOREIGN KEY ("tenantId", "locationId") REFERENCES "locations"("tenantId", "id")
      ON DELETE RESTRICT ON UPDATE CASCADE,
    -- El responsable: un usuario. Que sea miembro activo de la clínica (y de
    -- la sede, si está restringido) lo comprueba la API al asignarlo: el
    -- único (tenantId, userId) de clinic_memberships es parcial (vivos) y no
    -- admite FK.
    CONSTRAINT "staff_tasks_assignee_fkey"
      FOREIGN KEY ("assigneeUserId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "staff_tasks_patient_fkey"
      FOREIGN KEY ("tenantId", "patientId") REFERENCES "patients"("tenantId", "id")
      ON DELETE RESTRICT ON UPDATE CASCADE,
    -- La cita, de la MISMA clínica Y del MISMO paciente. Con "appointmentId"
    -- NULL la FK no se comprueba; con cita, el paciente es obligatorio
    -- (staff_tasks_appointment_patient_check) y la FK siempre se comprueba.
    CONSTRAINT "staff_tasks_appointment_fkey"
      FOREIGN KEY ("tenantId", "patientId", "appointmentId")
      REFERENCES "appointments"("tenantId", "patientId", "id")
      ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "staff_tasks_created_by_fkey"
      FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "staff_tasks_done_by_fkey"
      FOREIGN KEY ("doneById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    -- El mismo tope que la API (400 en español antes).
    CONSTRAINT "staff_tasks_title_check" CHECK (char_length(btrim("title")) BETWEEN 1 AND 200),
    -- Una persona O un rol.
    CONSTRAINT "staff_tasks_assignee_check" CHECK (
      pg_catalog.num_nonnulls("assigneeUserId", "assigneeRole") = 1
    ),
    CONSTRAINT "staff_tasks_appointment_patient_check" CHECK (
      "appointmentId" IS NULL OR "patientId" IS NOT NULL
    ),
    -- OPEN sin cierre; DONE con quién y cuándo.
    CONSTRAINT "staff_tasks_state_check" CHECK (
      CASE "status"
        WHEN 'OPEN' THEN "doneAt" IS NULL AND "doneById" IS NULL
        ELSE "doneAt" IS NOT NULL AND "doneById" IS NOT NULL
      END
    )
);

-- Destino de la FK compuesta de las notas (SEC-004).
CREATE UNIQUE INDEX "staff_tasks_tenant_id_key" ON "staff_tasks"("tenantId", "id");
-- «Mías»: las de una persona por estado y vencimiento.
CREATE INDEX "staff_tasks_assignee_user_idx"
  ON "staff_tasks"("tenantId", "assigneeUserId", "status", "dueOn")
  WHERE "assigneeUserId" IS NOT NULL;
-- «Mías» por rol: las abiertas de un rol en la sede.
CREATE INDEX "staff_tasks_assignee_role_open_idx"
  ON "staff_tasks"("tenantId", "locationId", "assigneeRole", "dueOn")
  WHERE "status" = 'OPEN' AND "assigneeRole" IS NOT NULL;
-- «Todas de la sede» y «Completadas»: por sede, estado y vencimiento (y lado
-- hijo de la FK a la sede).
CREATE INDEX "staff_tasks_location_status_idx"
  ON "staff_tasks"("tenantId", "locationId", "status", "dueOn");
-- Tareas del paciente (y lado hijo de la FK al paciente).
CREATE INDEX "staff_tasks_patient_idx"
  ON "staff_tasks"("tenantId", "patientId", "createdAt" DESC)
  WHERE "patientId" IS NOT NULL;
-- Tareas de la cita (icono en la agenda; lado hijo de la FK a la cita).
CREATE INDEX "staff_tasks_appointment_idx"
  ON "staff_tasks"("tenantId", "patientId", "appointmentId")
  WHERE "appointmentId" IS NOT NULL;
CREATE INDEX "staff_tasks_assignee_idx"
  ON "staff_tasks"("assigneeUserId") WHERE "assigneeUserId" IS NOT NULL;
CREATE INDEX "staff_tasks_created_by_idx" ON "staff_tasks"("createdById");
CREATE INDEX "staff_tasks_done_by_idx"
  ON "staff_tasks"("doneById") WHERE "doneById" IS NOT NULL;

-- Al insertar: nace abierta, sin cierre ni supresión; la hora la pone el
-- servidor.
CREATE FUNCTION public.dx_staff_tasks_before_insert() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW."status" IS DISTINCT FROM 'OPEN'
     OR NEW."doneAt" IS NOT NULL
     OR NEW."doneById" IS NOT NULL
     OR NEW."suppressedAt" IS NOT NULL THEN
    RAISE EXCEPTION 'staff_tasks: una tarea nace abierta (DX-201)'
      USING ERRCODE = 'check_violation';
  END IF;
  NEW."createdAt" := pg_catalog.timezone('UTC', pg_catalog.now());
  RETURN NEW;
END;
$$;

CREATE TRIGGER "staff_tasks_before_insert"
  BEFORE INSERT ON "staff_tasks"
  FOR EACH ROW EXECUTE FUNCTION public.dx_staff_tasks_before_insert();

-- Guarda:
--   · DELETE/TRUNCATE solo un superusuario (purga y limpieza de test);
--   · suprimida ya no cambia;
--   · la identidad (clínica, alta, autor), el paciente y la cita no cambian
--     (la fusión reasigna el paciente por su puerta);
--   · suprimir (la supresión parcial del paciente) solo cambia el título y la
--     marca, con la hora del servidor;
--   · cerrada no se edita: solo se reabre (DONE → OPEN, sin cierre);
--   · al cerrar (OPEN → DONE) la hora la pone el servidor.
CREATE FUNCTION public.dx_staff_tasks_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  suppress_mutable text[] := ARRAY['title', 'suppressedAt', 'updatedAt'];
  reopen_mutable text[] := ARRAY['status', 'doneAt', 'doneById', 'updatedAt'];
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
    RAISE EXCEPTION 'staff_tasks: una tarea no se borra; se cierra (DX-201)'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF OLD."suppressedAt" IS NOT NULL THEN
    RAISE EXCEPTION 'staff_tasks: una tarea suprimida no se modifica (DX-201)'
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW."id" IS DISTINCT FROM OLD."id"
     OR NEW."tenantId" IS DISTINCT FROM OLD."tenantId"
     OR NEW."createdAt" IS DISTINCT FROM OLD."createdAt"
     OR NEW."createdById" IS DISTINCT FROM OLD."createdById"
     OR NEW."patientId" IS DISTINCT FROM OLD."patientId"
     OR NEW."appointmentId" IS DISTINCT FROM OLD."appointmentId" THEN
    RAISE EXCEPTION 'staff_tasks: la identidad, el paciente y la cita de la tarea no cambian (DX-201)'
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW."suppressedAt" IS NOT NULL THEN
    IF (pg_catalog.to_jsonb(NEW) - suppress_mutable) IS DISTINCT FROM (pg_catalog.to_jsonb(OLD) - suppress_mutable) THEN
      RAISE EXCEPTION 'staff_tasks: al suprimir una tarea solo cambian el título y la marca (DX-201)'
        USING ERRCODE = 'restrict_violation';
    END IF;
    NEW."suppressedAt" := pg_catalog.timezone('UTC', pg_catalog.now());
    RETURN NEW;
  END IF;
  IF OLD."status" = 'DONE' THEN
    IF NEW."status" = 'DONE'
       OR (pg_catalog.to_jsonb(NEW) - reopen_mutable) IS DISTINCT FROM (pg_catalog.to_jsonb(OLD) - reopen_mutable) THEN
      RAISE EXCEPTION 'staff_tasks: una tarea cerrada no se edita; se reabre (DX-201)'
        USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW."status" = 'DONE' THEN
    NEW."doneAt" := pg_catalog.timezone('UTC', pg_catalog.now());
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "staff_tasks_guard"
  BEFORE UPDATE OR DELETE ON "staff_tasks"
  FOR EACH ROW EXECUTE FUNCTION public.dx_staff_tasks_guard();
CREATE TRIGGER "staff_tasks_no_truncate"
  BEFORE TRUNCATE ON "staff_tasks"
  FOR EACH STATEMENT EXECUTE FUNCTION public.dx_staff_tasks_guard();

ALTER TABLE "staff_tasks" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "staff_tasks"
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
ALTER TABLE "staff_tasks" FORCE ROW LEVEL SECURITY;

-- La app lee, crea, edita, cierra, reabre y suprime (también bloquea con FOR
-- UPDATE); nunca borra.
REVOKE DELETE, TRUNCATE ON "staff_tasks" FROM dentalix_app;

-- ---------------------------------------------------------------------------
-- staff_task_notes
-- ---------------------------------------------------------------------------

CREATE TABLE "staff_task_notes" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "taskId" UUID NOT NULL,
    "body" TEXT NOT NULL,
    "authorId" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "staff_task_notes_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "staff_task_notes_tenantId_fkey"
      FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "staff_task_notes_task_fkey"
      FOREIGN KEY ("tenantId", "taskId") REFERENCES "staff_tasks"("tenantId", "id")
      ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "staff_task_notes_author_fkey"
      FOREIGN KEY ("authorId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    -- El mismo tope que la API.
    CONSTRAINT "staff_task_notes_body_check" CHECK (char_length(btrim("body")) BETWEEN 1 AND 1000)
);

-- Hilo de la tarea en orden (y lado hijo de la FK a la tarea).
CREATE INDEX "staff_task_notes_task_idx" ON "staff_task_notes"("tenantId", "taskId", "createdAt");
CREATE INDEX "staff_task_notes_author_idx" ON "staff_task_notes"("authorId");

-- Al insertar: solo en una tarea no suprimida; la hora la pone el servidor.
CREATE FUNCTION public.dx_staff_task_notes_before_insert() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public."staff_tasks" t
     WHERE t."tenantId" = NEW."tenantId" AND t."id" = NEW."taskId"
       AND t."suppressedAt" IS NULL
  ) THEN
    RAISE EXCEPTION 'staff_task_notes: la tarea está suprimida (DX-201)'
      USING ERRCODE = 'check_violation';
  END IF;
  NEW."createdAt" := pg_catalog.timezone('UTC', pg_catalog.now());
  RETURN NEW;
END;
$$;

CREATE TRIGGER "staff_task_notes_before_insert"
  BEFORE INSERT ON "staff_task_notes"
  FOR EACH ROW EXECUTE FUNCTION public.dx_staff_task_notes_before_insert();

-- Solo de añadir: nunca UPDATE; DELETE solo de las notas de una tarea ya
-- suprimida (supresión parcial del paciente) o un superusuario (purga y
-- limpieza de test).
CREATE FUNCTION public.dx_staff_task_notes_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF TG_OP IN ('DELETE', 'TRUNCATE') AND EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = current_user AND rolsuper
  ) THEN
    RETURN OLD;
  END IF;
  IF TG_OP = 'DELETE' AND EXISTS (
    SELECT 1 FROM public."staff_tasks" t
     WHERE t."tenantId" = OLD."tenantId" AND t."id" = OLD."taskId"
       AND t."suppressedAt" IS NOT NULL
  ) THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'staff_task_notes: una nota no se modifica ni se borra (DX-201)'
    USING ERRCODE = 'insufficient_privilege';
END;
$$;

CREATE TRIGGER "staff_task_notes_guard"
  BEFORE UPDATE OR DELETE ON "staff_task_notes"
  FOR EACH ROW EXECUTE FUNCTION public.dx_staff_task_notes_guard();
CREATE TRIGGER "staff_task_notes_no_truncate"
  BEFORE TRUNCATE ON "staff_task_notes"
  FOR EACH STATEMENT EXECUTE FUNCTION public.dx_staff_task_notes_guard();

ALTER TABLE "staff_task_notes" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "staff_task_notes"
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
ALTER TABLE "staff_task_notes" FORCE ROW LEVEL SECURITY;

-- La app inserta, lee y (solo la supresión, sobre una tarea suprimida) borra:
-- conserva DELETE; dx_staff_task_notes_guard impide todo lo demás.

-- ---------------------------------------------------------------------------
-- Fusión de pacientes (DX-266): la lista de 20270114090200 (DX-556) +
-- staff_tasks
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
    'sedation_records.patientId',
    'signature_requests.patientId',
    'signed_consent_pdf_links.patientId',
    'signed_consent_pdfs.patientId',
    'staff_tasks.patientId',
    'tooth_records.patientId',
    'treatment_plan_acceptances.patientId',
    'treatment_plan_items.patientId',
    'treatment_plan_repricings.patientId',
    'treatment_plans.patientId',
    'waitlist_offers.patientId'
  ]::text[]
$$;
