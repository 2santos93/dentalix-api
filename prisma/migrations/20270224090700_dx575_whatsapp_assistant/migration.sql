-- DX-575: asistente de WhatsApp sin IA (porción A). Un menú fijo contesta a
-- quien escribe a la clínica: confirmar la cita o hablar con recepción.
--
-- Cambios:
--   location_whatsapp_assistant_settings  ajustes por sede (sin fila =
--                        apagado): bienvenida, opciones y horario de atención
--                        de recepción. Sin DELETE para la app.
--   whatsapp_assistant_sessions  una fila por clínica y teléfono (solo su
--                        HMAC): intentos no entendidos, sede elegida, pausa tras
--                        pasar a recepción y ventana del límite por número. La
--                        fila se bloquea por mensaje. Sin paciente (se resuelve
--                        cada vez): nada que añadir a la fusión (DX-266).
--   staff_tasks."whatsappSessionId", "contactPhone", "contactMessage"  la
--                        conversación que el asistente pasó a recepción, a qué
--                        número contestar y su último mensaje. Los dos últimos se
--                        borran en la supresión parcial del paciente.
--   staff_tasks_origin_check  exactamente uno: autor, encuesta o conversación
--                        (antes, autor o encuesta). Se valida en 20270224090800.
--   dx_staff_tasks_guard()  la de 20270219090100 + la conversación en la
--                        identidad y el contacto en la supresión.
--   appointments."whatsappAssistantAt"  «Atendido por el asistente».
--   outbound_messages_whatsapp_check  una respuesta del asistente
--                        (template = 'assistant') no es de ninguna cita ni sede:
--                        solo lleva el HMAC del teléfono y no cuenta en el tope
--                        ni en las cifras de recordatorios.
--   whatsapp_inbound_messages_kind_check  un tipo más: ASSISTANT.
--   audit_events_actor_check  el de 20270224090400 + origen ASSISTANT.
--
-- Los CHECK van NOT VALID y se validan en 20270224090800. Compatible hacia
-- atrás: el código anterior no escribe nada nuevo y sus filas cumplen.
--
-- Vuelta atrás: desplegar la API anterior, recrear dx_staff_tasks_guard y
-- staff_tasks_origin_check de 20270219090100 (tras cerrar y retirar las tareas
-- del asistente), outbound_messages_whatsapp_check de 20270215090100,
-- whatsapp_inbound_messages_kind_check de 20270214100100 y
-- audit_events_actor_check de 20270224090400, y
--   ALTER TABLE public."staff_tasks" DROP COLUMN "whatsappSessionId",
--     DROP COLUMN "contactPhone", DROP COLUMN "contactMessage";
--   ALTER TABLE public."appointments" DROP COLUMN "whatsappAssistantAt";
--   DROP TABLE public."whatsapp_assistant_sessions";
--   DROP TABLE public."location_whatsapp_assistant_settings";

SET LOCAL lock_timeout = '5s';

-- ---------------------------------------------------------------------------
-- location_whatsapp_assistant_settings
-- ---------------------------------------------------------------------------

CREATE TABLE "location_whatsapp_assistant_settings" (
    "tenantId" UUID NOT NULL,
    "locationId" UUID NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "welcomeText" TEXT,
    "options" TEXT[] NOT NULL,
    "attentionDays" INTEGER[] NOT NULL,
    "attentionFromMinute" INTEGER NOT NULL,
    "attentionUntilMinute" INTEGER NOT NULL,
    "updatedById" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "location_whatsapp_assistant_settings_pkey" PRIMARY KEY ("tenantId", "locationId"),
    CONSTRAINT "location_whatsapp_assistant_settings_tenantId_fkey"
      FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "location_whatsapp_assistant_settings_location_fkey"
      FOREIGN KEY ("tenantId", "locationId") REFERENCES "locations"("tenantId", "id")
      ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "location_whatsapp_assistant_settings_updated_by_fkey"
      FOREIGN KEY ("updatedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    -- Los mismos límites que la API (400 en español antes). Días 0 = domingo.
    CONSTRAINT "location_whatsapp_assistant_settings_values_check" CHECK (
      ("welcomeText" IS NULL OR char_length("welcomeText") BETWEEN 1 AND 500)
      AND "options" <@ ARRAY['CONFIRM', 'RESCHEDULE', 'BOOK']::text[]
      AND cardinality("options") <= 3
      AND "attentionDays" <@ ARRAY[0, 1, 2, 3, 4, 5, 6]
      AND cardinality("attentionDays") BETWEEN 1 AND 7
      AND "attentionFromMinute" BETWEEN 0 AND 1439
      AND "attentionUntilMinute" BETWEEN 1 AND 1440
      AND "attentionUntilMinute" > "attentionFromMinute"
    )
);

CREATE INDEX "location_whatsapp_assistant_settings_updated_by_idx"
  ON "location_whatsapp_assistant_settings"("updatedById") WHERE "updatedById" IS NOT NULL;

ALTER TABLE "location_whatsapp_assistant_settings" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "location_whatsapp_assistant_settings"
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
ALTER TABLE "location_whatsapp_assistant_settings" FORCE ROW LEVEL SECURITY;

REVOKE DELETE, TRUNCATE ON "location_whatsapp_assistant_settings" FROM dentalix_app;

-- ---------------------------------------------------------------------------
-- whatsapp_assistant_sessions
-- ---------------------------------------------------------------------------

CREATE TABLE "whatsapp_assistant_sessions" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "phoneHash" TEXT NOT NULL,
    "locationId" UUID,
    "misses" INTEGER NOT NULL DEFAULT 0,
    "lastSeenAt" TIMESTAMP(3),
    "pausedUntil" TIMESTAMP(3),
    "windowStartedAt" TIMESTAMP(3),
    "windowCount" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "whatsapp_assistant_sessions_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "whatsapp_assistant_sessions_tenantId_fkey"
      FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "whatsapp_assistant_sessions_location_fkey"
      FOREIGN KEY ("tenantId", "locationId") REFERENCES "locations"("tenantId", "id")
      ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "whatsapp_assistant_sessions_values_check" CHECK (
      "phoneHash" ~ '^[0-9a-f]{64}$'
      AND "misses" >= 0
      AND "windowCount" >= 0
    )
);

-- Una conversación por clínica y teléfono, y destino de la FK compuesta de
-- staff_tasks (SEC-004).
CREATE UNIQUE INDEX "whatsapp_assistant_sessions_tenant_phone_key"
  ON "whatsapp_assistant_sessions"("tenantId", "phoneHash");
CREATE UNIQUE INDEX "whatsapp_assistant_sessions_tenant_id_key"
  ON "whatsapp_assistant_sessions"("tenantId", "id");
CREATE INDEX "whatsapp_assistant_sessions_location_idx"
  ON "whatsapp_assistant_sessions"("tenantId", "locationId") WHERE "locationId" IS NOT NULL;

ALTER TABLE "whatsapp_assistant_sessions" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "whatsapp_assistant_sessions"
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
ALTER TABLE "whatsapp_assistant_sessions" FORCE ROW LEVEL SECURITY;

REVOKE DELETE, TRUNCATE ON "whatsapp_assistant_sessions" FROM dentalix_app;

-- ---------------------------------------------------------------------------
-- staff_tasks: la conversación que pasó a recepción
-- ---------------------------------------------------------------------------

ALTER TABLE "staff_tasks" ADD COLUMN "whatsappSessionId" UUID;
ALTER TABLE "staff_tasks" ADD COLUMN "contactPhone" TEXT;
ALTER TABLE "staff_tasks" ADD COLUMN "contactMessage" TEXT;

-- FK bajo FORCE (DX-134): la columna acaba de nacer en NULL.
ALTER TABLE "whatsapp_assistant_sessions" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "staff_tasks" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "staff_tasks" ADD CONSTRAINT "staff_tasks_whatsapp_session_fkey"
  FOREIGN KEY ("tenantId", "whatsappSessionId")
  REFERENCES "whatsapp_assistant_sessions"("tenantId", "id")
  ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "staff_tasks" FORCE ROW LEVEL SECURITY;
ALTER TABLE "whatsapp_assistant_sessions" FORCE ROW LEVEL SECURITY;

CREATE INDEX "staff_tasks_whatsapp_session_idx"
  ON "staff_tasks"("tenantId", "whatsappSessionId", "status") WHERE "whatsappSessionId" IS NOT NULL;

ALTER TABLE "staff_tasks" DROP CONSTRAINT "staff_tasks_origin_check";
ALTER TABLE "staff_tasks" ADD CONSTRAINT "staff_tasks_origin_check"
  CHECK (num_nonnulls("createdById", "surveyResponseId", "whatsappSessionId") = 1) NOT VALID;
ALTER TABLE "staff_tasks" ADD CONSTRAINT "staff_tasks_contact_check"
  CHECK (
    (num_nonnulls("contactPhone", "contactMessage") = 0 OR "whatsappSessionId" IS NOT NULL)
    AND ("contactPhone" IS NULL OR "contactPhone" ~ '^\+[1-9][0-9]{5,19}$')
    AND ("contactMessage" IS NULL OR char_length("contactMessage") BETWEEN 1 AND 500)
  ) NOT VALID;

CREATE OR REPLACE FUNCTION public.dx_staff_tasks_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  suppress_mutable text[] := ARRAY['title', 'contactPhone', 'contactMessage', 'suppressedAt', 'updatedAt'];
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
     OR NEW."surveyResponseId" IS DISTINCT FROM OLD."surveyResponseId"
     OR NEW."whatsappSessionId" IS DISTINCT FROM OLD."whatsappSessionId"
     OR NEW."patientId" IS DISTINCT FROM OLD."patientId"
     OR NEW."appointmentId" IS DISTINCT FROM OLD."appointmentId" THEN
    RAISE EXCEPTION 'staff_tasks: la identidad, el paciente y la cita de la tarea no cambian (DX-201)'
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW."suppressedAt" IS NOT NULL THEN
    IF (pg_catalog.to_jsonb(NEW) - suppress_mutable) IS DISTINCT FROM (pg_catalog.to_jsonb(OLD) - suppress_mutable) THEN
      RAISE EXCEPTION 'staff_tasks: al suprimir una tarea solo cambian el título, el contacto y la marca (DX-201)'
        USING ERRCODE = 'restrict_violation';
    END IF;
    NEW."suppressedAt" := pg_catalog.timezone('UTC', pg_catalog.now());
    RETURN NEW;
  END IF;
  IF NEW."contactPhone" IS DISTINCT FROM OLD."contactPhone" THEN
    RAISE EXCEPTION 'staff_tasks: el teléfono de la conversación no cambia (DX-575)'
      USING ERRCODE = 'restrict_violation';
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

-- ---------------------------------------------------------------------------
-- Cita, mensajes y auditoría
-- ---------------------------------------------------------------------------

ALTER TABLE "appointments" ADD COLUMN "whatsappAssistantAt" TIMESTAMP(3);

ALTER TABLE "outbound_messages" DROP CONSTRAINT "outbound_messages_whatsapp_check";
ALTER TABLE "outbound_messages" ADD CONSTRAINT "outbound_messages_whatsapp_check"
  CHECK (
    "channel" <> 'WHATSAPP'
    OR ("template" = 'assistant'
        AND num_nonnulls("locationId", "appointmentId", "reminderLeadHours", "reminderStart",
                         "payload", "costCategory", "costEstimateUsd") = 0
        AND "recipientHash" IS NOT NULL
        AND "recipientHash" ~ '^[0-9a-f]{64}$')
    OR ("template" <> 'assistant'
        AND "locationId" IS NOT NULL
        AND "appointmentId" IS NOT NULL
        AND "reminderLeadHours" BETWEEN 1 AND 168
        AND "reminderStart" IS NOT NULL
        AND (("recipientHash" IS NOT NULL AND "recipientHash" ~ '^[0-9a-f]{64}$')
             OR ("recipientHash" IS NULL AND "status" = 'CANCELLED'))
        AND ("costCategory" IS NULL OR "costCategory" IN ('UTILITY'))
        AND ("costEstimateUsd" IS NULL OR "costEstimateUsd" >= 0))
  ) NOT VALID;

ALTER TABLE "whatsapp_inbound_messages" DROP CONSTRAINT "whatsapp_inbound_messages_kind_check";
ALTER TABLE "whatsapp_inbound_messages" ADD CONSTRAINT "whatsapp_inbound_messages_kind_check"
  CHECK ("kind" IN ('CONFIRM', 'CANCEL', 'CALL_ME', 'TEXT', 'OPT_OUT', 'UNMATCHED', 'ASSISTANT')) NOT VALID;

ALTER TABLE "audit_events" DROP CONSTRAINT "audit_events_actor_check";
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_actor_check"
  CHECK (
    "actorUserId" IS NOT NULL
    OR "action" = 'LOGIN_FAILED'
    -- IS TRUE: un CHECK que da NULL PASA.
    OR ("action" = 'UPDATE'
        AND "resourceType" = 'PATIENT'
        AND "actorRole" IS NULL
        AND "resourceId" = "patientId"
        AND "metadata" ->> 'reason' = 'REMINDER_OPT_OUT'
        AND "metadata" ->> 'origin' IN ('LINK', 'MESSAGE')) IS TRUE
    OR ("action" = 'UPDATE'
        AND "resourceType" = 'PAYMENT_PROMISE'
        AND "actorRole" IS NULL
        AND "resourceId" IS NOT NULL
        AND "metadata" ->> 'origin' = 'JOB'
        AND "metadata" ->> 'reason' IN ('PROMISE_KEPT', 'PROMISE_BROKEN')) IS TRUE
    OR ("action" = 'UPDATE'
        AND "resourceType" = 'MEDICAL_HISTORY_SUBMISSION'
        AND "actorRole" IS NULL
        AND "resourceId" IS NOT NULL
        AND "patientId" IS NOT NULL
        AND "metadata" ->> 'origin' = 'LINK'
        AND "metadata" ->> 'reason' = 'ANAMNESIS_SUBMITTED') IS TRUE
    OR ("action" = 'CREATE'
        AND "resourceType" = 'DATA_CONSENT'
        AND "actorRole" IS NULL
        AND "patientId" IS NOT NULL
        AND "metadata" ->> 'origin' = 'LINK'
        AND "metadata" ->> 'reason' = 'ANAMNESIS_LINK') IS TRUE
    -- DX-402: el barrido congeló una tasa de respaldo en un abono.
    OR ("action" = 'UPDATE'
        AND "resourceType" = 'PAYMENT'
        AND "actorRole" IS NULL
        AND "resourceId" IS NOT NULL
        AND "metadata" ->> 'origin' = 'JOB'
        AND "metadata" ->> 'reason' = 'EXCHANGE_RATE_BACKUP') IS TRUE
    -- DX-243: el paciente abre el enlace de firma, pide el código, lo
    -- verifica (o lo bloquea al fallar 5 veces) y firma.
    OR ("resourceType" = 'SIGNATURE_REQUEST'
        AND "actorRole" IS NULL
        AND "resourceId" IS NOT NULL
        AND "patientId" IS NOT NULL
        AND "metadata" ->> 'origin' = 'LINK'
        AND (("action" = 'VIEW' AND "metadata" ->> 'reason' = 'SIGNATURE_LINK_OPENED')
          OR ("action" = 'SEND' AND "metadata" ->> 'reason' = 'SIGNATURE_CODE_SENT')
          OR ("action" = 'UPDATE' AND "metadata" ->> 'reason' IN ('SIGNATURE_CODE_VERIFIED', 'SIGNATURE_LINK_LOCKED'))
          OR ("action" = 'SIGN' AND "metadata" ->> 'reason' = 'SIGNATURE_PATIENT_SIGNED'))) IS TRUE
    -- DX-361: el paciente confirma, cancela o pide que lo llamen desde el
    -- enlace de confirmación de la cita.
    OR ("action" = 'UPDATE'
        AND "resourceType" = 'APPOINTMENT'
        AND "actorRole" IS NULL
        AND "resourceId" IS NOT NULL
        AND "patientId" IS NOT NULL
        AND "metadata" ->> 'origin' = 'LINK'
        AND "metadata" ->> 'reason' IN ('CONFIRMATION_LINK_CONFIRMED',
                                        'CONFIRMATION_LINK_CANCELLED',
                                        'CONFIRMATION_LINK_CALL_REQUESTED')) IS TRUE
    -- DX-422: el trabajo del PDF firmado encontró un consentimiento cuyo
    -- hash no casa con lo guardado (no se archiva nada). Solo ids.
    OR ("action" = 'VIEW'
        AND "resourceType" = 'CONSENT'
        AND "actorRole" IS NULL
        AND "resourceId" IS NOT NULL
        AND "patientId" IS NOT NULL
        AND "metadata" ->> 'origin' = 'JOB'
        AND "metadata" ->> 'reason' = 'SIGNED_PDF_INTEGRITY_MISMATCH') IS TRUE
    -- DX-435: el paciente acepta o rechaza la oferta de hueco desde el
    -- enlace, el enlace caduca o el hueco se lo queda otro paciente.
    OR ("action" = 'UPDATE'
        AND "resourceType" = 'WAITLIST_OFFER'
        AND "actorRole" IS NULL
        AND "resourceId" IS NOT NULL
        AND "patientId" IS NOT NULL
        AND "metadata" ->> 'origin' = 'PUBLIC_LINK'
        AND "metadata" ->> 'reason' IN ('SLOT_OFFER_ACCEPTED',
                                        'SLOT_OFFER_DECLINED',
                                        'SLOT_OFFER_EXPIRED',
                                        'SLOT_OFFER_TAKEN_BY_OTHER')) IS TRUE
    -- DX-435: la cita que crea (CREATE) o adelanta (UPDATE) la aceptación
    -- desde el enlace, con el paciente de la cita.
    OR ("action" IN ('CREATE', 'UPDATE')
        AND "resourceType" = 'APPOINTMENT'
        AND "actorRole" IS NULL
        AND "resourceId" IS NOT NULL
        AND "patientId" IS NOT NULL
        AND "metadata" ->> 'origin' = 'PUBLIC_LINK'
        AND "metadata" ->> 'reason' = 'SLOT_OFFER_ACCEPTED') IS TRUE
    -- DX-443: el paciente (o su responsable) descarga su copia del PDF
    -- firmado desde el enlace de un solo uso del email. Solo ids.
    OR ("action" = 'EXPORT'
        AND "resourceType" = 'CONSENT'
        AND "actorRole" IS NULL
        AND "resourceId" IS NOT NULL
        AND "patientId" IS NOT NULL
        AND "metadata" ->> 'origin' = 'PUBLIC_LINK'
        AND "metadata" ->> 'reason' = 'SIGNED_PDF_COPY_DOWNLOADED') IS TRUE
    -- DX-437: el paciente pide (o quita) «Avisarme si se libera un hueco
    -- antes» desde el enlace de confirmación de la cita.
    OR ("action" = 'UPDATE'
        AND "resourceType" = 'APPOINTMENT'
        AND "actorRole" IS NULL
        AND "resourceId" IS NOT NULL
        AND "patientId" IS NOT NULL
        AND "metadata" ->> 'origin' = 'PUBLIC_LINK'
        AND "metadata" ->> 'reason' IN ('CONFIRMATION_LINK_EARLIER_REQUESTED',
                                        'CONFIRMATION_LINK_EARLIER_CLEARED')) IS TRUE
    -- DX-467: alguien sin sesión (una farmacia, el propio paciente) comprueba
    -- una receta por su código en la página pública: la consulta de una
    -- receta encontrada (válida o anulada) y la que encuentra el hash
    -- alterado. Solo ids y el motivo: el código no va en el evento.
    OR ("action" = 'VIEW'
        AND "resourceType" = 'PRESCRIPTION'
        AND "actorRole" IS NULL
        AND "resourceId" IS NOT NULL
        AND "patientId" IS NOT NULL
        AND "metadata" ->> 'origin' = 'PUBLIC_LINK'
        AND "metadata" ->> 'reason' IN ('PRESCRIPTION_VERIFIED',
                                        'PRESCRIPTION_INTEGRITY_MISMATCH')) IS TRUE
    -- DX-468: el paciente (o el responsable de un menor) abre la copia de su
    -- receta desde el enlace caducable que le envió la clínica. Solo ids y el
    -- motivo: el token no va en el evento.
    OR ("action" = 'VIEW'
        AND "resourceType" = 'PRESCRIPTION'
        AND "actorRole" IS NULL
        AND "resourceId" IS NOT NULL
        AND "patientId" IS NOT NULL
        AND "metadata" ->> 'origin' = 'PUBLIC_LINK'
        AND "metadata" ->> 'reason' = 'PRESCRIPTION_COPY_OPENED') IS TRUE
    -- DX-306: el paciente (o el responsable de un menor) abre la copia de su
    -- certificado (VIEW) o descarga su PDF (EXPORT) desde el enlace caducable
    -- que le envió la clínica por WhatsApp. Solo ids y el motivo.
    OR ("action" IN ('VIEW', 'EXPORT')
        AND "resourceType" = 'PATIENT_CERTIFICATE'
        AND "actorRole" IS NULL
        AND "resourceId" IS NOT NULL
        AND "patientId" IS NOT NULL
        AND "metadata" ->> 'origin' = 'PUBLIC_LINK'
        AND (("action" = 'VIEW' AND "metadata" ->> 'reason' = 'CERTIFICATE_COPY_OPENED')
          OR ("action" = 'EXPORT' AND "metadata" ->> 'reason' = 'CERTIFICATE_COPY_DOWNLOADED'))) IS TRUE
    -- DX-569: el paciente (sin sesión) reporta su pago desde el enlace de
    -- pago: el alta del reporte. Solo ids y el motivo: ni importes ni la
    -- referencia van en el evento.
    OR ("action" = 'CREATE'
        AND "resourceType" = 'PAYMENT_REPORT'
        AND "actorRole" IS NULL
        AND "resourceId" IS NOT NULL
        AND "patientId" IS NOT NULL
        AND "metadata" ->> 'origin' = 'PUBLIC_LINK'
        AND "metadata" ->> 'reason' = 'PAYMENT_REPORT_SUBMITTED') IS TRUE
    -- DX-290: el recordatorio automático (trabajo de la cola, sin usuario)
    -- crea el enlace de anamnesis de un paciente nuevo o con la anamnesis
    -- caducada. Solo ids y el motivo: ni el token ni la URL van en el evento.
    OR ("action" = 'CREATE'
        AND "resourceType" = 'MEDICAL_HISTORY_SUBMISSION'
        AND "actorRole" IS NULL
        AND "resourceId" IS NOT NULL
        AND "patientId" IS NOT NULL
        AND "metadata" ->> 'origin' = 'JOB'
        AND "metadata" ->> 'reason' = 'ANAMNESIS_LINK_SENT_WITH_REMINDER') IS TRUE
    -- DX-572: el paciente (o el responsable de un menor) abre la copia de su
    -- orden de estudios o referencia (VIEW) o descarga su PDF y gasta el
    -- enlace de un solo uso (EXPORT). Solo ids y el motivo: ni el token, ni
    -- los estudios, ni la nota van en el evento.
    OR ("action" IN ('VIEW', 'EXPORT')
        AND "resourceType" = 'EXTERNAL_ORDER'
        AND "actorRole" IS NULL
        AND "resourceId" IS NOT NULL
        AND "patientId" IS NOT NULL
        AND "metadata" ->> 'origin' = 'PUBLIC_LINK'
        AND (("action" = 'VIEW' AND "metadata" ->> 'reason' = 'EXTERNAL_ORDER_COPY_OPENED')
          OR ("action" = 'EXPORT' AND "metadata" ->> 'reason' = 'EXTERNAL_ORDER_COPY_DOWNLOADED'))) IS TRUE
    -- DX-561: el seguimiento automático de presupuestos (trabajo de la cola,
    -- sin usuario) envía al paciente un enlace de aceptación nuevo por opción.
    -- Solo ids, el paso y el motivo: ni el token, ni la URL, ni importes.
    OR ("action" = 'SEND'
        AND "resourceType" = 'SIGNATURE_REQUEST'
        AND "actorRole" IS NULL
        AND "resourceId" IS NOT NULL
        AND "patientId" IS NOT NULL
        AND "metadata" ->> 'origin' = 'JOB'
        AND "metadata" ->> 'reason' = 'QUOTE_FOLLOW_UP_SENT') IS TRUE
    -- DX-016: la página pública de reserva online (sin sesión): el código
    -- del email enviado, verificado o bloqueado; la solicitud o reserva
    -- creada; y, en la misma transacción, la ficha nueva del paciente, su
    -- consentimiento de datos y la cita. Solo ids y el motivo.
    OR ("actorRole" IS NULL
        AND "patientId" IS NOT NULL
        AND "metadata" ->> 'origin' = 'ONLINE_BOOKING'
        AND (("resourceType" = 'ONLINE_BOOKING'
              AND "resourceId" IS NOT NULL
              AND (("action" = 'SEND' AND "metadata" ->> 'reason' = 'ONLINE_BOOKING_CODE_SENT')
                OR ("action" = 'UPDATE' AND "metadata" ->> 'reason' IN ('ONLINE_BOOKING_CODE_VERIFIED',
                                                                       'ONLINE_BOOKING_CODE_LOCKED',
                                                                       'ONLINE_BOOKING_RECALL_LINK_OPENED'))
                OR ("action" = 'CREATE' AND "metadata" ->> 'reason' IN ('ONLINE_BOOKING_REQUESTED',
                                                                       'ONLINE_BOOKING_BOOKED'))))
          OR ("action" = 'CREATE'
              AND "resourceType" = 'PATIENT'
              AND "resourceId" = "patientId"
              AND "metadata" ->> 'reason' = 'ONLINE_BOOKING_PATIENT_CREATED')
          OR ("action" = 'CREATE'
              AND "resourceType" = 'DATA_CONSENT'
              AND "metadata" ->> 'reason' = 'ONLINE_BOOKING_CONSENT')
          OR ("action" = 'CREATE'
              AND "resourceType" = 'APPOINTMENT'
              AND "resourceId" IS NOT NULL
              AND "metadata" ->> 'reason' = 'ONLINE_BOOKING_BOOKED'))) IS TRUE
    -- DX-101: el paciente verifica el enlace de acceso (VIEW) o lo bloquea
    -- al quinto fallo (UPDATE). Solo ids, el motivo y el número de fallos.
    OR ("resourceType" = 'PATIENT_ACCESS_LINK'
        AND "actorRole" IS NULL
        AND "resourceId" IS NOT NULL
        AND "patientId" IS NOT NULL
        AND "metadata" ->> 'origin' = 'PUBLIC_LINK'
        AND (("action" = 'VIEW' AND "metadata" ->> 'reason' = 'PATIENT_ACCESS_VERIFIED')
          OR ("action" = 'UPDATE' AND "metadata" ->> 'reason' = 'PATIENT_ACCESS_LOCKED'))) IS TRUE
    -- DX-556: la retención anonimiza un prospecto perdido (el trabajo
    -- programado, sin usuario). Solo el id y el motivo.
    OR ("action" = 'UPDATE'
        AND "resourceType" = 'LEAD'
        AND "actorRole" IS NULL
        AND "resourceId" IS NOT NULL
        AND "patientId" IS NULL
        AND "metadata" ->> 'origin' = 'JOB'
        AND "metadata" ->> 'reason' = 'LEAD_ANONYMIZED') IS TRUE
    -- DX-101-bis: el paciente (o el responsable de un menor) acepta con su
    -- firma un presupuesto desde el portal (SIGN del plan). Solo ids y el
    -- motivo: ni la firma, ni importes, ni el enlace van en el evento.
    OR ("action" = 'SIGN'
        AND "resourceType" = 'TREATMENT_PLAN'
        AND "actorRole" IS NULL
        AND "resourceId" IS NOT NULL
        AND "patientId" IS NOT NULL
        AND "metadata" ->> 'origin' = 'PUBLIC_LINK'
        AND "metadata" ->> 'reason' = 'PORTAL_QUOTE_ACCEPTED') IS TRUE
    -- DX-265: el paciente marca «Ya llegué» desde el enlace de su cita
    -- (PATIENT_LINK) o con el QR de la sede (SEDE_QR): la cita pasa a
    -- «Llegó». Solo ids, el motivo, el origen y el cambio de estado.
    OR ("action" = 'UPDATE'
        AND "resourceType" = 'APPOINTMENT'
        AND "actorRole" IS NULL
        AND "resourceId" IS NOT NULL
        AND "patientId" IS NOT NULL
        AND "metadata" ->> 'origin' IN ('PATIENT_LINK', 'SEDE_QR')
        AND "metadata" ->> 'reason' = 'PATIENT_SELF_CHECK_IN') IS TRUE
    -- DX-126: el paciente responde al recordatorio de WhatsApp: los botones
    -- (los mismos casos de uso y motivos que el enlace de confirmación) o un
    -- texto libre («Respondió por WhatsApp»). Solo ids, el motivo y el
    -- origen: el texto no va en el evento.
    OR ("action" = 'UPDATE'
        AND "resourceType" = 'APPOINTMENT'
        AND "actorRole" IS NULL
        AND "resourceId" IS NOT NULL
        AND "patientId" IS NOT NULL
        AND "metadata" ->> 'origin' = 'WHATSAPP'
        AND "metadata" ->> 'reason' IN ('CONFIRMATION_LINK_CONFIRMED',
                                        'CONFIRMATION_LINK_CANCELLED',
                                        'CONFIRMATION_LINK_CALL_REQUESTED',
                                        'WHATSAPP_REPLY_RECEIVED')) IS TRUE
    -- DX-575: el asistente de WhatsApp (sin usuario) confirma la cita que el
    -- paciente eligió en el menú. Solo ids, el motivo y el origen.
    OR ("action" = 'UPDATE'
        AND "resourceType" = 'APPOINTMENT'
        AND "actorRole" IS NULL
        AND "resourceId" IS NOT NULL
        AND "patientId" IS NOT NULL
        AND "metadata" ->> 'origin' = 'ASSISTANT'
        AND "metadata" ->> 'reason' = 'CONFIRMATION_LINK_CONFIRMED') IS TRUE
    -- DX-575: el asistente pasa la conversación a recepción (abre la tarea).
    -- Sin paciente si el número no es de uno solo. Ni el teléfono ni el texto.
    OR ("action" = 'CREATE'
        AND "resourceType" = 'STAFF_TASK'
        AND "actorRole" IS NULL
        AND "resourceId" IS NOT NULL
        AND "metadata" ->> 'origin' = 'ASSISTANT'
        AND "metadata" ->> 'reason' = 'WHATSAPP_ASSISTANT_HANDOFF') IS TRUE
  ) NOT VALID;
