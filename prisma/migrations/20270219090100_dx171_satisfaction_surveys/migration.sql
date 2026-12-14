-- DX-171: encuesta de satisfacción tras la visita, con seguimiento del
-- detractor. Por sede: activada, canales (email y wa.me), horas tras COMPLETED
-- (2 por defecto), intervalo mínimo por paciente (30 días por defecto), franja
-- horaria local y enlace opcional de reseña de Google. Un barrido programa un
-- envío por cita completada; el paciente responde en /s/:token (NPS 0–10 y un
-- comentario opcional) y una nota ≤ 6 deja una tarea «Detractor» al ADMIN en
-- «Pendientes» (DX-201), sin el comentario.
--
-- Cambios (todos ADITIVOS salvo staff_tasks."createdById", que admite NULL
-- solo en las tareas que abre una encuesta; el código anterior no lee ni
-- escribe nada nuevo y sus tareas siempre llevan autor):
--   location_satisfaction_survey_settings  ajustes por sede (sin fila =
--                        apagada). FK directa a tenants RESTRICT, FK
--                        compuesta a la sede, FK a users de quien lo cambió.
--                        "enabledAt": desde cuándo está activa (solo entran
--                        las citas completadas después). Sin DELETE para la
--                        app.
--   satisfaction_survey_dispatches  un envío por cita (UNIQUE): enviado
--                        (SENT, por email o por wa.me), pendiente de que
--                        recepción abra el wa.me (PENDING_WHATSAPP) u omitido
--                        (SKIPPED + motivo). El token viaja solo en el
--                        enlace; aquí su hash (UNIQUE). Caduca 7 días tras el
--                        envío. FK COMPUESTA a la cita del MISMO paciente, a la
--                        sede, al paciente y al profesional. Guarda: solo
--                        PENDING_WHATSAPP → SENT; lo demás no cambia (la
--                        fusión solo reasigna el paciente).
--   satisfaction_survey_responses  la respuesta (UNIQUE por envío: un solo
--                        uso). Nota 0–10 y comentario ≤ 500 (dato personal:
--                        la supresión parcial del paciente lo borra). Guarda:
--                        inmutable salvo esa supresión.
--   staff_tasks."surveyResponseId"  la tarea «Detractor» de una respuesta (una
--                        por respuesta, sin autor). CHECK NOT VALID: autor
--                        ⇔ sin encuesta; se valida en 20270219090200.
--   dx_staff_tasks_guard()  la de DX-201 + "surveyResponseId" inmutable.
--   email_outbox_satisfaction_survey_reference_key  un solo email por envío.
--   dx_patient_merge_tables()  la de DX-201 (20270218090200) + los dos
--                        patientId nuevos (DX-266).
--
-- FK sobre tablas con RLS FORCE (DX-134): las de las tablas nuevas van DENTRO
-- de los CREATE TABLE (nacen vacías); la de staff_tasks, con NO FORCE antes y
-- FORCE después (la columna nace en NULL). RLS ENABLE + FORCE con la política
-- NULLIF (DX-251). Funciones con search_path fijo y pg_temp al final
-- (SEC-032).
--
-- Vuelta atrás: desplegar la API anterior, recrear dx_patient_merge_tables y
-- dx_staff_tasks_guard con la definición de 20270218090200 y
--   ALTER TABLE public."staff_tasks" DROP COLUMN "surveyResponseId";
--   (staff_tasks."createdById" vuelve a NOT NULL cuando no quede ninguna
--   tarea de encuesta)
--   DROP TABLE public."satisfaction_survey_responses";
--   DROP TABLE public."satisfaction_survey_dispatches";
--   DROP TABLE public."location_satisfaction_survey_settings";
--   DROP FUNCTION public.dx_satisfaction_survey_dispatches_guard();
--   DROP FUNCTION public.dx_satisfaction_survey_responses_guard();
--   DROP INDEX public."email_outbox_satisfaction_survey_reference_key";
--   DROP TYPE "SatisfactionSurveyStatus"; DROP TYPE "SatisfactionSurveyChannel";
--   DROP TYPE "SatisfactionSurveySkipReason";

SET LOCAL lock_timeout = '5s';

-- ---------------------------------------------------------------------------
-- Tipos
-- ---------------------------------------------------------------------------

CREATE TYPE "SatisfactionSurveyStatus" AS ENUM ('SENT', 'PENDING_WHATSAPP', 'SKIPPED');
CREATE TYPE "SatisfactionSurveyChannel" AS ENUM ('EMAIL', 'WHATSAPP');
CREATE TYPE "SatisfactionSurveySkipReason" AS ENUM (
  'OPTED_OUT',
  'CHANNEL_NONE',
  'CHANNEL_DISABLED',
  'NO_EMAIL',
  'NO_PHONE',
  'NO_CONSENT',
  'RECENT_SURVEY',
  'NO_LINK_HOST'
);

-- ---------------------------------------------------------------------------
-- location_satisfaction_survey_settings
-- ---------------------------------------------------------------------------

CREATE TABLE "location_satisfaction_survey_settings" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "locationId" UUID NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "emailEnabled" BOOLEAN NOT NULL DEFAULT true,
    "whatsappEnabled" BOOLEAN NOT NULL DEFAULT true,
    "delayHours" INTEGER NOT NULL,
    "minIntervalDays" INTEGER NOT NULL,
    "sendFromHour" INTEGER NOT NULL,
    "sendUntilHour" INTEGER NOT NULL,
    "reviewUrl" TEXT,
    "enabledAt" TIMESTAMP(3),
    "updatedById" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "location_satisfaction_survey_settings_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "location_satisfaction_survey_settings_tenantId_fkey"
      FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "location_satisfaction_survey_settings_location_fkey"
      FOREIGN KEY ("tenantId", "locationId") REFERENCES "locations"("tenantId", "id")
      ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "location_satisfaction_survey_settings_updated_by_fkey"
      FOREIGN KEY ("updatedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    -- Los mismos límites que la API (400 en español antes): de 1 a 72 horas,
    -- de 0 a 365 días, franja local [desde, hasta) con desde 0–23 y hasta 1–24
    -- mayor que desde; activada, con algún canal y con su fecha.
    CONSTRAINT "location_satisfaction_survey_settings_values_check" CHECK (
      "delayHours" BETWEEN 1 AND 72
      AND "minIntervalDays" BETWEEN 0 AND 365
      AND "sendFromHour" BETWEEN 0 AND 23
      AND "sendUntilHour" BETWEEN 1 AND 24
      AND "sendUntilHour" > "sendFromHour"
      AND (NOT "enabled" OR ("emailEnabled" OR "whatsappEnabled"))
      AND (NOT "enabled" OR "enabledAt" IS NOT NULL)
    ),
    -- Enlace de reseña: solo https, sin espacios, ≤ 500.
    CONSTRAINT "location_satisfaction_survey_settings_review_url_check" CHECK (
      "reviewUrl" IS NULL
      OR (char_length("reviewUrl") BETWEEN 9 AND 500
          AND "reviewUrl" ~ '^https://[^[:space:]]+$')
    )
);

-- Una fila por sede (el PUT hace upsert) y lado hijo de la FK a la sede.
CREATE UNIQUE INDEX "location_satisfaction_survey_settings_tenant_location_key"
  ON "location_satisfaction_survey_settings"("tenantId", "locationId");
CREATE INDEX "location_satisfaction_survey_settings_updated_by_idx"
  ON "location_satisfaction_survey_settings"("updatedById") WHERE "updatedById" IS NOT NULL;

ALTER TABLE "location_satisfaction_survey_settings" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "location_satisfaction_survey_settings"
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
ALTER TABLE "location_satisfaction_survey_settings" FORCE ROW LEVEL SECURITY;

-- La app lee y guarda (upsert); nunca borra: «apagada» es enabled = false.
REVOKE DELETE, TRUNCATE ON "location_satisfaction_survey_settings" FROM dentalix_app;

-- ---------------------------------------------------------------------------
-- satisfaction_survey_dispatches
-- ---------------------------------------------------------------------------

CREATE TABLE "satisfaction_survey_dispatches" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "appointmentId" UUID NOT NULL,
    "patientId" UUID NOT NULL,
    "locationId" UUID NOT NULL,
    "providerId" UUID NOT NULL,
    "status" "SatisfactionSurveyStatus" NOT NULL,
    "channel" "SatisfactionSurveyChannel",
    "reason" "SatisfactionSurveySkipReason",
    "toGuardian" BOOLEAN NOT NULL DEFAULT false,
    "recipientMasked" TEXT,
    "language" TEXT,
    "tokenHash" TEXT,
    "emailOutboxId" UUID,
    "sentAt" TIMESTAMP(3),
    "expiresAt" TIMESTAMP(3),
    "sentById" UUID,
    "decidedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "satisfaction_survey_dispatches_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "satisfaction_survey_dispatches_tenantId_fkey"
      FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "satisfaction_survey_dispatches_patient_fkey"
      FOREIGN KEY ("tenantId", "patientId") REFERENCES "patients"("tenantId", "id")
      ON DELETE RESTRICT ON UPDATE CASCADE,
    -- La cita, de la MISMA clínica Y del MISMO paciente (SEC-004); la fusión
    -- mueve las dos en la misma sentencia.
    CONSTRAINT "satisfaction_survey_dispatches_appointment_fkey"
      FOREIGN KEY ("tenantId", "patientId", "appointmentId")
      REFERENCES "appointments"("tenantId", "patientId", "id")
      ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "satisfaction_survey_dispatches_location_fkey"
      FOREIGN KEY ("tenantId", "locationId") REFERENCES "locations"("tenantId", "id")
      ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "satisfaction_survey_dispatches_provider_fkey"
      FOREIGN KEY ("providerId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "satisfaction_survey_dispatches_sent_by_fkey"
      FOREIGN KEY ("sentById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    -- Enviado: canal, token, destinatario, idioma y caducidad (7 días tras el
    -- envío); el email lleva su fila del outbox y el wa.me, quién lo abrió.
    -- Pendiente de wa.me: canal WHATSAPP, token y destinatario, sin envío.
    -- Omitido: su motivo y nada del envío.
    CONSTRAINT "satisfaction_survey_dispatches_state_check" CHECK (
      CASE "status"
        WHEN 'SENT' THEN "reason" IS NULL
          AND "channel" IS NOT NULL
          AND "tokenHash" IS NOT NULL
          AND "recipientMasked" IS NOT NULL
          AND "language" IN ('es', 'en')
          AND "sentAt" IS NOT NULL
          AND "expiresAt" = "sentAt" + interval '7 days'
          AND (("channel" = 'EMAIL') = ("emailOutboxId" IS NOT NULL))
          AND (("channel" = 'WHATSAPP') = ("sentById" IS NOT NULL))
        WHEN 'PENDING_WHATSAPP' THEN "reason" IS NULL
          AND "channel" = 'WHATSAPP'
          AND "tokenHash" IS NOT NULL
          AND "recipientMasked" IS NOT NULL
          AND "language" IN ('es', 'en')
          AND "sentAt" IS NULL AND "expiresAt" IS NULL
          AND "emailOutboxId" IS NULL AND "sentById" IS NULL
        ELSE "reason" IS NOT NULL
          AND "tokenHash" IS NULL
          AND "recipientMasked" IS NULL
          AND "language" IS NULL
          AND "sentAt" IS NULL AND "expiresAt" IS NULL
          AND "emailOutboxId" IS NULL AND "sentById" IS NULL
          AND NOT "toGuardian"
      END
    ),
    CONSTRAINT "satisfaction_survey_dispatches_masked_check" CHECK (
      "recipientMasked" IS NULL OR char_length("recipientMasked") BETWEEN 1 AND 320
    ),
    CONSTRAINT "satisfaction_survey_dispatches_token_hash_check" CHECK (
      "tokenHash" IS NULL OR "tokenHash" ~ '^[0-9a-f]{64}$'
    )
);

-- Un envío por cita: el barrido lo usa como barrera (dos pasadas o dos
-- workers no envían dos veces) y el panel de la cita lo lee.
CREATE UNIQUE INDEX "satisfaction_survey_dispatches_appointment_key"
  ON "satisfaction_survey_dispatches"("tenantId", "appointmentId");
-- La página pública busca por el hash del token.
CREATE UNIQUE INDEX "satisfaction_survey_dispatches_token_hash_key"
  ON "satisfaction_survey_dispatches"("tokenHash") WHERE "tokenHash" IS NOT NULL;
-- Destino de la FK compuesta de la respuesta (mismo paciente).
CREATE UNIQUE INDEX "satisfaction_survey_dispatches_tenant_id_patient_key"
  ON "satisfaction_survey_dispatches"("tenantId", "id", "patientId");
-- El intervalo mínimo: el último envío (no omitido) del paciente. También es
-- el lado hijo de la FK al paciente.
CREATE INDEX "satisfaction_survey_dispatches_patient_idx"
  ON "satisfaction_survey_dispatches"("tenantId", "patientId", "decidedAt");
-- La tasa de respuesta del informe: los envíos de una sede en un período.
CREATE INDEX "satisfaction_survey_dispatches_location_idx"
  ON "satisfaction_survey_dispatches"("tenantId", "locationId", "decidedAt");
-- Lados hijos de las FK a la cita (con el paciente), al profesional y a quien
-- abrió el wa.me.
CREATE INDEX "satisfaction_survey_dispatches_appointment_patient_idx"
  ON "satisfaction_survey_dispatches"("tenantId", "patientId", "appointmentId");
CREATE INDEX "satisfaction_survey_dispatches_provider_idx"
  ON "satisfaction_survey_dispatches"("providerId");
CREATE INDEX "satisfaction_survey_dispatches_sent_by_idx"
  ON "satisfaction_survey_dispatches"("sentById") WHERE "sentById" IS NOT NULL;

-- Guarda: un envío solo pasa de PENDING_WHATSAPP a SENT (recepción abrió el
-- wa.me: canal, token, destinatario e idioma no cambian); lo demás no cambia
-- ni se borra. DELETE/TRUNCATE solo un superusuario (purga y limpieza de
-- test); la fusión de pacientes solo reasigna el paciente.
CREATE FUNCTION public.dx_satisfaction_survey_dispatches_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  send_mutable text[] := ARRAY['status', 'sentAt', 'expiresAt', 'sentById'];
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
    RAISE EXCEPTION 'satisfaction_survey_dispatches: un envío de encuesta no se borra (DX-171)'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF OLD."status" = 'PENDING_WHATSAPP' AND NEW."status" = 'SENT'
     AND (pg_catalog.to_jsonb(NEW) - send_mutable) = (pg_catalog.to_jsonb(OLD) - send_mutable) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'satisfaction_survey_dispatches: un envío de encuesta solo pasa de pendiente de WhatsApp a enviado (DX-171)'
    USING ERRCODE = 'restrict_violation';
END;
$$;

CREATE TRIGGER "satisfaction_survey_dispatches_guard"
  BEFORE UPDATE OR DELETE ON "satisfaction_survey_dispatches"
  FOR EACH ROW EXECUTE FUNCTION public.dx_satisfaction_survey_dispatches_guard();
CREATE TRIGGER "satisfaction_survey_dispatches_no_truncate"
  BEFORE TRUNCATE ON "satisfaction_survey_dispatches"
  FOR EACH STATEMENT EXECUTE FUNCTION public.dx_satisfaction_survey_dispatches_guard();

ALTER TABLE "satisfaction_survey_dispatches" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "satisfaction_survey_dispatches"
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
ALTER TABLE "satisfaction_survey_dispatches" FORCE ROW LEVEL SECURITY;

-- La app inserta, lee y marca el envío del wa.me; nunca borra.
REVOKE DELETE, TRUNCATE ON "satisfaction_survey_dispatches" FROM dentalix_app;

-- ---------------------------------------------------------------------------
-- satisfaction_survey_responses
-- ---------------------------------------------------------------------------

CREATE TABLE "satisfaction_survey_responses" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "dispatchId" UUID NOT NULL,
    "appointmentId" UUID NOT NULL,
    "patientId" UUID NOT NULL,
    "locationId" UUID NOT NULL,
    "providerId" UUID NOT NULL,
    "score" SMALLINT NOT NULL,
    "comment" TEXT,
    "commentSuppressedAt" TIMESTAMP(3),
    "respondedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "satisfaction_survey_responses_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "satisfaction_survey_responses_tenantId_fkey"
      FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    -- El envío del MISMO paciente; la fusión mueve los dos.
    CONSTRAINT "satisfaction_survey_responses_dispatch_fkey"
      FOREIGN KEY ("tenantId", "dispatchId", "patientId")
      REFERENCES "satisfaction_survey_dispatches"("tenantId", "id", "patientId")
      ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "satisfaction_survey_responses_patient_fkey"
      FOREIGN KEY ("tenantId", "patientId") REFERENCES "patients"("tenantId", "id")
      ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "satisfaction_survey_responses_appointment_fkey"
      FOREIGN KEY ("tenantId", "patientId", "appointmentId")
      REFERENCES "appointments"("tenantId", "patientId", "id")
      ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "satisfaction_survey_responses_location_fkey"
      FOREIGN KEY ("tenantId", "locationId") REFERENCES "locations"("tenantId", "id")
      ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "satisfaction_survey_responses_provider_fkey"
      FOREIGN KEY ("providerId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "satisfaction_survey_responses_score_check" CHECK ("score" BETWEEN 0 AND 10),
    -- El mismo tope que la API; suprimido, sin comentario.
    CONSTRAINT "satisfaction_survey_responses_comment_check" CHECK (
      ("comment" IS NULL OR char_length(btrim("comment")) BETWEEN 1 AND 500)
      AND ("commentSuppressedAt" IS NULL OR "comment" IS NULL)
    )
);

-- Un solo uso: una respuesta por envío.
CREATE UNIQUE INDEX "satisfaction_survey_responses_dispatch_key"
  ON "satisfaction_survey_responses"("tenantId", "dispatchId");
-- Destino de la FK compuesta de la tarea «Detractor».
CREATE UNIQUE INDEX "satisfaction_survey_responses_tenant_id_key"
  ON "satisfaction_survey_responses"("tenantId", "id");
-- El informe: las respuestas de una sede en un período.
CREATE INDEX "satisfaction_survey_responses_location_idx"
  ON "satisfaction_survey_responses"("tenantId", "locationId", "respondedAt");
-- Lados hijos de las FK al envío, al paciente, a la cita y al profesional.
CREATE INDEX "satisfaction_survey_responses_dispatch_patient_idx"
  ON "satisfaction_survey_responses"("tenantId", "dispatchId", "patientId");
CREATE INDEX "satisfaction_survey_responses_patient_idx"
  ON "satisfaction_survey_responses"("tenantId", "patientId", "appointmentId");
CREATE INDEX "satisfaction_survey_responses_provider_idx"
  ON "satisfaction_survey_responses"("providerId");

-- Al insertar: la hora la pone el servidor y nace sin suprimir.
CREATE FUNCTION public.dx_satisfaction_survey_responses_before_insert() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW."commentSuppressedAt" IS NOT NULL THEN
    RAISE EXCEPTION 'satisfaction_survey_responses: una respuesta nace sin suprimir (DX-171)'
      USING ERRCODE = 'check_violation';
  END IF;
  NEW."respondedAt" := pg_catalog.timezone('UTC', pg_catalog.now());
  RETURN NEW;
END;
$$;

CREATE TRIGGER "satisfaction_survey_responses_before_insert"
  BEFORE INSERT ON "satisfaction_survey_responses"
  FOR EACH ROW EXECUTE FUNCTION public.dx_satisfaction_survey_responses_before_insert();

-- Guarda: una respuesta no cambia ni se borra, salvo la supresión parcial del
-- paciente (DX-039), que solo borra el comentario y pone la marca con la hora
-- del servidor. DELETE/TRUNCATE solo un superusuario; la fusión solo
-- reasigna el paciente.
CREATE FUNCTION public.dx_satisfaction_survey_responses_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  suppress_mutable text[] := ARRAY['comment', 'commentSuppressedAt'];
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
    RAISE EXCEPTION 'satisfaction_survey_responses: una respuesta no se borra (DX-171)'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF OLD."commentSuppressedAt" IS NULL
     AND NEW."comment" IS NULL AND NEW."commentSuppressedAt" IS NOT NULL
     AND (pg_catalog.to_jsonb(NEW) - suppress_mutable) = (pg_catalog.to_jsonb(OLD) - suppress_mutable) THEN
    NEW."commentSuppressedAt" := pg_catalog.timezone('UTC', pg_catalog.now());
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'satisfaction_survey_responses: una respuesta no se modifica; solo se suprime su comentario (DX-171)'
    USING ERRCODE = 'restrict_violation';
END;
$$;

CREATE TRIGGER "satisfaction_survey_responses_guard"
  BEFORE UPDATE OR DELETE ON "satisfaction_survey_responses"
  FOR EACH ROW EXECUTE FUNCTION public.dx_satisfaction_survey_responses_guard();
CREATE TRIGGER "satisfaction_survey_responses_no_truncate"
  BEFORE TRUNCATE ON "satisfaction_survey_responses"
  FOR EACH STATEMENT EXECUTE FUNCTION public.dx_satisfaction_survey_responses_guard();

ALTER TABLE "satisfaction_survey_responses" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "satisfaction_survey_responses"
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
ALTER TABLE "satisfaction_survey_responses" FORCE ROW LEVEL SECURITY;

-- La app inserta, lee y suprime el comentario; nunca borra.
REVOKE DELETE, TRUNCATE ON "satisfaction_survey_responses" FROM dentalix_app;

-- ---------------------------------------------------------------------------
-- staff_tasks: la tarea «Detractor» de una respuesta
-- ---------------------------------------------------------------------------

ALTER TABLE "staff_tasks"
  ADD COLUMN "surveyResponseId" UUID;
ALTER TABLE "staff_tasks" ALTER COLUMN "createdById" DROP NOT NULL;

-- FK bajo FORCE (DX-134): añadirla valida leyendo la hija con la RLS del
-- owner, así que se quita FORCE a staff_tasks y se devuelve justo después.
-- La columna acaba de nacer en NULL: la validación no encuentra nada que
-- comprobar. ACCESS EXCLUSIVE hasta el COMMIT (lock_timeout arriba).
ALTER TABLE "staff_tasks" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "staff_tasks" ADD CONSTRAINT "staff_tasks_survey_response_fkey"
  FOREIGN KEY ("tenantId", "surveyResponseId")
  REFERENCES "satisfaction_survey_responses"("tenantId", "id")
  ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "staff_tasks" FORCE ROW LEVEL SECURITY;

-- Con autor ⇔ sin encuesta: las de la clínica llevan quién las creó; la de
-- una encuesta, la respuesta que la abrió (y nadie como autor).
ALTER TABLE "staff_tasks" ADD CONSTRAINT "staff_tasks_origin_check"
  CHECK (("createdById" IS NULL) = ("surveyResponseId" IS NOT NULL)) NOT VALID;

-- Una tarea por respuesta (y lado hijo de la FK).
CREATE UNIQUE INDEX "staff_tasks_survey_response_key"
  ON "staff_tasks"("tenantId", "surveyResponseId") WHERE "surveyResponseId" IS NOT NULL;

-- La guarda de DX-201 con una columna más en la identidad: la encuesta que
-- abrió la tarea no cambia.
CREATE OR REPLACE FUNCTION public.dx_staff_tasks_guard() RETURNS trigger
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
     OR NEW."surveyResponseId" IS DISTINCT FROM OLD."surveyResponseId"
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

-- ---------------------------------------------------------------------------
-- email_outbox: un solo email por envío
-- ---------------------------------------------------------------------------

CREATE UNIQUE INDEX "email_outbox_satisfaction_survey_reference_key"
  ON "email_outbox"("tenantId", "referenceId")
  WHERE "template" = 'satisfaction-survey' AND "referenceId" IS NOT NULL;

-- ---------------------------------------------------------------------------
-- Fusión de pacientes (DX-266): la lista de 20270218090200 (DX-201) + los
-- dos envíos y respuestas de la encuesta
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
    'tooth_records.patientId',
    'treatment_plan_acceptances.patientId',
    'treatment_plan_items.patientId',
    'treatment_plan_repricings.patientId',
    'treatment_plans.patientId',
    'waitlist_offers.patientId'
  ]::text[]
$$;
