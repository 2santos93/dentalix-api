-- DX-126: recordatorios automáticos de cita por WhatsApp Business (Cloud API
-- de Meta detrás del puerto MessagingProvider), con botones Confirmar,
-- Cancelar y Llamarme, y la respuesta de texto libre (absorbe DX-127).
--
-- Cambios:
--   tenants  "whatsappPhoneNumberId" y "whatsappVerifyTokenHash": RUTEO del
--            webhook a la clínica ANTES de conocerla (como el host), por el
--            número de destino (phone_number_id) y, en el alta GET, por el
--            HMAC del verify token. Únicos en toda la BD. Ningún secreto:
--            el número no lo es y el hash es un HMAC con clave fuera de la BD.
--   whatsapp_channels   el canal de la clínica (uno por clínica): número,
--            plantilla utility aprobada (nombre e idioma), tarifa propia y
--            las credenciales CIFRADAS (AES-256-GCM, la clínica como AAD):
--            token de acceso, app secret y verify token. RLS FORCE.
--   location_whatsapp_settings   WhatsApp por sede, en tabla propia (no se
--            toca locations ni location_reminder_settings): activo,
--            antelaciones (por defecto 48 h y 2 h) y tope mensual. RLS FORCE.
--   outbound_messages   el registro de salientes de DX-085 es también la
--            cola de WhatsApp (sin tabla message_outbox aparte): sede, clave
--            del recordatorio (antelación + hora de inicio), hash del
--            teléfono, payload cifrado que se borra al terminar (patrón
--            DX-088), id del mensaje en el proveedor (wamid), enlace de
--            confirmación de los botones, coste estimado por categoría y
--            fechas de entrega y lectura. Índices parciales solo de WHATSAPP.
--   whatsapp_inbound_messages   un wamid ENTRANTE procesado por clínica: el
--            webhook es idempotente (Meta reintenta). Solo ids y el tipo de
--            respuesta; nunca el texto. RLS FORCE.
--   appointments   "whatsappReplyAt" y "whatsappReplyText": la respuesta de
--            texto libre del paciente («Respondió por WhatsApp»).
--   audit_events_actor_check   UNIÓN EXACTA del de main (20270202090000,
--            DX-265) y el UPDATE de APPOINTMENT sin usuario con origen
--            WHATSAPP (botones y texto libre). NOT VALID; su VALIDATE va en
--            20270214100200.
--
-- Bloqueo: tablas nuevas; en tablas existentes, ADD COLUMN sin DEFAULT
-- volátil (solo catálogo), CHECK y FK NOT VALID (VALIDATE en el fichero
-- siguiente) e índices sobre outbound_messages (no es tabla caliente) y
-- tenants. lock_timeout evita quedar encolado detrás de una transacción
-- larga.
--
-- Sin FK hacia patients en lo nuevo: nada que añadir a la fusión de
-- pacientes (DX-266). Compatible hacia atrás: el código anterior no lee ni
-- escribe nada de esto y el CHECK de actor solo admite una escritura más.
--
-- Vuelta atrás: desplegar la API anterior y
--   DROP TABLE "whatsapp_inbound_messages", "whatsapp_channels",
--     "location_whatsapp_settings";
--   ALTER TABLE "outbound_messages" DROP las columnas nuevas, sus índices y
--     CHECK, y restaurar "outbound_messages_sent_at_check" de DX-085;
--   ALTER TABLE "appointments" DROP las dos columnas y su CHECK;
--   ALTER TABLE "tenants" DROP las dos columnas;
--   restaurar el CHECK de actor de 20270202090000 (NOT VALID).

SET LOCAL lock_timeout = '5s';

-- ---------------------------------------------------------------------------
-- 1. Ruteo del webhook (tenants no tiene RLS: es el ruteo host -> clínica)
-- ---------------------------------------------------------------------------
ALTER TABLE "tenants"
  ADD COLUMN "whatsappPhoneNumberId" TEXT,
  ADD COLUMN "whatsappVerifyTokenHash" TEXT;
ALTER TABLE "tenants" ADD CONSTRAINT "tenants_whatsapp_route_check"
  CHECK (("whatsappPhoneNumberId" IS NULL) = ("whatsappVerifyTokenHash" IS NULL)
         AND ("whatsappPhoneNumberId" IS NULL OR "whatsappPhoneNumberId" ~ '^[0-9]{5,30}$')
         AND ("whatsappVerifyTokenHash" IS NULL OR "whatsappVerifyTokenHash" ~ '^[0-9a-f]{64}$'))
  NOT VALID;
CREATE UNIQUE INDEX "tenants_whatsapp_phone_number_id_key"
  ON "tenants"("whatsappPhoneNumberId") WHERE "whatsappPhoneNumberId" IS NOT NULL;
CREATE UNIQUE INDEX "tenants_whatsapp_verify_token_hash_key"
  ON "tenants"("whatsappVerifyTokenHash") WHERE "whatsappVerifyTokenHash" IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 2. Canal de WhatsApp de la clínica
-- ---------------------------------------------------------------------------
CREATE TABLE "whatsapp_channels" (
    "tenantId" UUID NOT NULL,
    "provider" TEXT NOT NULL DEFAULT 'META',
    "phoneNumberId" TEXT NOT NULL,
    "businessAccountId" TEXT,
    "displayPhone" TEXT,
    -- Cifrados (formato `v1.<base64url>`): nunca salen de la API.
    "accessTokenEnc" TEXT NOT NULL,
    "appSecretEnc" TEXT NOT NULL,
    "verifyTokenEnc" TEXT NOT NULL,
    -- Para que el ADMIN reconozca el token sin verlo.
    "accessTokenLast4" TEXT NOT NULL,
    "templateName" TEXT NOT NULL,
    -- Código de idioma de Meta (es, en_US, pt_BR...); NULL = el del locale de
    -- la sede de cada cita.
    "templateLanguage" TEXT,
    -- Tarifa propia por mensaje utility (USD); NULL = la de la plataforma.
    "utilityRateUsd" DECIMAL(10,4),
    "updatedById" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "whatsapp_channels_pkey" PRIMARY KEY ("tenantId"),
    CONSTRAINT "whatsapp_channels_provider_check" CHECK ("provider" IN ('META')),
    CONSTRAINT "whatsapp_channels_phone_number_id_check"
      CHECK ("phoneNumberId" ~ '^[0-9]{5,30}$'),
    CONSTRAINT "whatsapp_channels_business_account_id_check"
      CHECK ("businessAccountId" IS NULL OR "businessAccountId" ~ '^[0-9]{5,30}$'),
    CONSTRAINT "whatsapp_channels_display_phone_check"
      CHECK ("displayPhone" IS NULL OR "displayPhone" ~ '^\+[1-9][0-9]{6,14}$'),
    CONSTRAINT "whatsapp_channels_secrets_check"
      CHECK ("accessTokenEnc" ~ '^v1\.[A-Za-z0-9_-]+$'
             AND "appSecretEnc" ~ '^v1\.[A-Za-z0-9_-]+$'
             AND "verifyTokenEnc" ~ '^v1\.[A-Za-z0-9_-]+$'
             AND length("accessTokenLast4") = 4),
    CONSTRAINT "whatsapp_channels_template_check"
      CHECK ("templateName" ~ '^[a-z0-9_]+$' AND length("templateName") <= 512
             AND ("templateLanguage" IS NULL OR "templateLanguage" ~ '^[a-z]{2,3}(_[A-Za-z]{2,4})?$')),
    CONSTRAINT "whatsapp_channels_rate_check"
      CHECK ("utilityRateUsd" IS NULL OR ("utilityRateUsd" >= 0 AND "utilityRateUsd" <= 10)),
    CONSTRAINT "whatsapp_channels_tenantId_fkey"
      FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

ALTER TABLE "whatsapp_channels" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "whatsapp_channels" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "whatsapp_channels"
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

-- ---------------------------------------------------------------------------
-- 3. WhatsApp por sede (tabla propia de DX-126, FK compuesta a locations)
-- ---------------------------------------------------------------------------
CREATE TABLE "location_whatsapp_settings" (
    "tenantId" UUID NOT NULL,
    "locationId" UUID NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "leadHours" INTEGER[] NOT NULL DEFAULT ARRAY[48, 2]::INTEGER[],
    "monthlyCap" INTEGER,
    "updatedById" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "location_whatsapp_settings_pkey" PRIMARY KEY ("tenantId", "locationId"),
    -- La API responde 400 en español antes; esto es la red: como mucho 3
    -- antelaciones de 1 h a 7 días, activo exige al menos una, tope 1..1e6.
    CONSTRAINT "location_whatsapp_settings_check" CHECK (
      cardinality("leadHours") <= 3
      AND (cardinality("leadHours") = 0 OR array_ndims("leadHours") = 1)
      AND array_position("leadHours", NULL) IS NULL
      AND 1 <= ALL ("leadHours")
      AND 168 >= ALL ("leadHours")
      AND (NOT "enabled" OR cardinality("leadHours") >= 1)
      AND ("monthlyCap" IS NULL OR "monthlyCap" BETWEEN 1 AND 1000000)
    ),
    CONSTRAINT "location_whatsapp_settings_tenantId_fkey"
      FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    -- FK COMPUESTA (SEC-004): la sede es de la MISMA clínica.
    CONSTRAINT "location_whatsapp_settings_tenantId_locationId_fkey"
      FOREIGN KEY ("tenantId", "locationId") REFERENCES "locations"("tenantId", "id")
      ON DELETE CASCADE ON UPDATE CASCADE
);

ALTER TABLE "location_whatsapp_settings" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "location_whatsapp_settings" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "location_whatsapp_settings"
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

-- ---------------------------------------------------------------------------
-- 4. outbound_messages como cola de WhatsApp
-- ---------------------------------------------------------------------------
ALTER TABLE "outbound_messages"
  ADD COLUMN "locationId" UUID,
  ADD COLUMN "reminderLeadHours" INTEGER,
  ADD COLUMN "reminderStart" TIMESTAMP(3),
  ADD COLUMN "recipientHash" TEXT,
  ADD COLUMN "payload" BYTEA,
  ADD COLUMN "providerMessageId" TEXT,
  ADD COLUMN "confirmationId" UUID,
  ADD COLUMN "costCategory" TEXT,
  ADD COLUMN "costEstimateUsd" DECIMAL(10,4),
  ADD COLUMN "deliveredAt" TIMESTAMP(3),
  ADD COLUMN "readAt" TIMESTAMP(3),
  ADD COLUMN "failedAt" TIMESTAMP(3);

-- SENT, DELIVERED y READ ya salieron: los tres llevan "sentAt" (antes solo
-- SENT). Mismo nombre: la regla de DX-085 ampliada.
ALTER TABLE "outbound_messages" DROP CONSTRAINT "outbound_messages_sent_at_check";
ALTER TABLE "outbound_messages" ADD CONSTRAINT "outbound_messages_sent_at_check"
  CHECK (("status" IN ('SENT', 'DELIVERED', 'READ')) = ("sentAt" IS NOT NULL)) NOT VALID;

ALTER TABLE "outbound_messages" ADD CONSTRAINT "outbound_messages_whatsapp_check"
  CHECK (
    "channel" <> 'WHATSAPP'
    OR ("locationId" IS NOT NULL
        AND "appointmentId" IS NOT NULL
        AND "reminderLeadHours" BETWEEN 1 AND 168
        AND "reminderStart" IS NOT NULL
        AND "recipientHash" ~ '^[0-9a-f]{64}$'
        AND ("costCategory" IS NULL OR "costCategory" IN ('UTILITY'))
        AND ("costEstimateUsd" IS NULL OR "costEstimateUsd" >= 0))
  ) NOT VALID;
-- El payload cifrado solo vive mientras el mensaje está pendiente (DX-088).
ALTER TABLE "outbound_messages" ADD CONSTRAINT "outbound_messages_payload_check"
  CHECK ("payload" IS NULL OR "status" = 'PENDING') NOT VALID;
ALTER TABLE "outbound_messages" ADD CONSTRAINT "outbound_messages_provider_message_id_check"
  CHECK ("providerMessageId" IS NULL OR length("providerMessageId") BETWEEN 1 AND 200) NOT VALID;
-- FK COMPUESTA (SEC-004): la sede tiene que ser del MISMO tenant.
ALTER TABLE "outbound_messages" ADD CONSTRAINT "outbound_messages_tenantId_locationId_fkey"
  FOREIGN KEY ("tenantId", "locationId") REFERENCES "locations"("tenantId", "id")
  ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;

-- Idempotencia del recordatorio: uno por (cita, antelación, hora de inicio).
CREATE UNIQUE INDEX "outbound_messages_whatsapp_reminder_key"
  ON "outbound_messages"("tenantId", "appointmentId", "reminderLeadHours", "reminderStart")
  WHERE "channel" = 'WHATSAPP';
-- El webhook encuentra el mensaje por su wamid (bajo la clínica ya resuelta).
CREATE UNIQUE INDEX "outbound_messages_provider_message_key"
  ON "outbound_messages"("tenantId", "providerMessageId")
  WHERE "providerMessageId" IS NOT NULL;
-- Panel y tope mensual por sede; lado hijo de la FK compuesta a locations.
CREATE INDEX "outbound_messages_whatsapp_location_idx"
  ON "outbound_messages"("tenantId", "locationId", "createdAt")
  WHERE "locationId" IS NOT NULL;
-- Respuesta sin contexto: el último recordatorio enviado a ese teléfono.
CREATE INDEX "outbound_messages_whatsapp_recipient_idx"
  ON "outbound_messages"("tenantId", "recipientHash", "createdAt" DESC)
  WHERE "channel" = 'WHATSAPP';

-- ---------------------------------------------------------------------------
-- 5. Mensajes entrantes ya procesados (idempotencia del webhook)
-- ---------------------------------------------------------------------------
CREATE TABLE "whatsapp_inbound_messages" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "providerMessageId" TEXT NOT NULL,
    "outboundMessageId" UUID,
    "kind" TEXT NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "whatsapp_inbound_messages_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "whatsapp_inbound_messages_provider_message_id_check"
      CHECK (length("providerMessageId") BETWEEN 1 AND 200),
    CONSTRAINT "whatsapp_inbound_messages_kind_check"
      CHECK ("kind" IN ('CONFIRM', 'CANCEL', 'CALL_ME', 'TEXT', 'OPT_OUT', 'UNMATCHED')),
    CONSTRAINT "whatsapp_inbound_messages_tenantId_fkey"
      FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    -- FK COMPUESTA (SEC-004) al recordatorio respondido, del MISMO tenant.
    -- CASCADE: dato derivado del mensaje (que cae con su cita).
    CONSTRAINT "whatsapp_inbound_messages_tenantId_outboundMessageId_fkey"
      FOREIGN KEY ("tenantId", "outboundMessageId") REFERENCES "outbound_messages"("tenantId", "id")
      ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "whatsapp_inbound_messages_tenant_provider_key"
  ON "whatsapp_inbound_messages"("tenantId", "providerMessageId");
-- Lado hijo de la FK compuesta a outbound_messages.
CREATE INDEX "whatsapp_inbound_messages_tenant_outbound_idx"
  ON "whatsapp_inbound_messages"("tenantId", "outboundMessageId")
  WHERE "outboundMessageId" IS NOT NULL;

ALTER TABLE "whatsapp_inbound_messages" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "whatsapp_inbound_messages" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "whatsapp_inbound_messages"
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

-- ---------------------------------------------------------------------------
-- 6. «Respondió por WhatsApp» en la cita
-- ---------------------------------------------------------------------------
ALTER TABLE "appointments"
  ADD COLUMN "whatsappReplyAt" TIMESTAMP(3),
  ADD COLUMN "whatsappReplyText" TEXT;
ALTER TABLE "appointments" ADD CONSTRAINT "appointments_whatsapp_reply_check"
  CHECK (("whatsappReplyAt" IS NULL) = ("whatsappReplyText" IS NULL)
         AND ("whatsappReplyText" IS NULL OR length("whatsappReplyText") BETWEEN 1 AND 1000))
  NOT VALID;

-- ---------------------------------------------------------------------------
-- 7. CHECK de actor: unión exacta del de 20270202090000 + DX-126
-- ---------------------------------------------------------------------------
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
                                                                       'ONLINE_BOOKING_CODE_LOCKED'))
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
  ) NOT VALID;
