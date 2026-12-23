-- DX-575: «Pedir una cita» en el asistente de WhatsApp.
--
--   whatsapp_assistant_sessions."awaiting"  lo que se acaba de preguntar a un
--                        número desconocido (su nombre o el motivo). Lo que
--                        contesta no se guarda aquí: va a su prospecto.
--   leads."fromAssistant", "createdById" anulable  el prospecto que abre el
--                        asistente no tiene autor, y solo ese
--                        (leads_author_check). dx_leads_guard ya impide cambiar
--                        el autor.
--   audit_events_actor_check  el de 20270224090900 + la reserva o solicitud
--                        online y el prospecto con origen ASSISTANT.
--
-- Los CHECK van NOT VALID y se validan en 20270224091200. Compatible hacia
-- atrás: el código anterior siempre escribe el autor.
--
-- Vuelta atrás: desplegar la API anterior, recrear el CHECK de actor de
-- 20270224090900 y
--   ALTER TABLE public."whatsapp_assistant_sessions" DROP COLUMN "awaiting";
-- Con prospectos del asistente ya creados, "createdById" sigue anulable.

SET LOCAL lock_timeout = '5s';

ALTER TABLE "whatsapp_assistant_sessions" ADD COLUMN "awaiting" TEXT;
ALTER TABLE "whatsapp_assistant_sessions" ADD CONSTRAINT "whatsapp_assistant_sessions_awaiting_check"
  CHECK ("awaiting" IS NULL OR "awaiting" IN ('NAME', 'REASON')) NOT VALID;

ALTER TABLE "leads" ADD COLUMN "fromAssistant" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "leads" ALTER COLUMN "createdById" DROP NOT NULL;
ALTER TABLE "leads" ADD CONSTRAINT "leads_author_check"
  CHECK (("createdById" IS NULL) = "fromAssistant") NOT VALID;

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
    -- DX-575: el paciente mueve su cita desde el asistente de WhatsApp.
    OR ("action" = 'UPDATE'
        AND "resourceType" = 'APPOINTMENT'
        AND "actorRole" IS NULL
        AND "resourceId" IS NOT NULL
        AND "patientId" IS NOT NULL
        AND "metadata" ->> 'origin' = 'ASSISTANT'
        AND "metadata" ->> 'reason' = 'APPOINTMENT_MOVED') IS TRUE
    -- DX-575: un paciente conocido pide cita desde el asistente: la reserva
    -- o solicitud online y, si queda reservada, la cita.
    OR ("action" = 'CREATE'
        AND "resourceType" IN ('ONLINE_BOOKING', 'APPOINTMENT')
        AND "actorRole" IS NULL
        AND "resourceId" IS NOT NULL
        AND "patientId" IS NOT NULL
        AND "metadata" ->> 'origin' = 'ASSISTANT'
        AND ("metadata" ->> 'reason' = 'ONLINE_BOOKING_BOOKED'
             OR ("resourceType" = 'ONLINE_BOOKING'
                 AND "metadata" ->> 'reason' = 'ONLINE_BOOKING_REQUESTED'))) IS TRUE
    -- DX-575: un número desconocido deja su nombre (alta del prospecto) y el
    -- motivo (cambio). Ni uno ni otro van en el evento.
    OR ("resourceType" = 'LEAD'
        AND "actorRole" IS NULL
        AND "resourceId" IS NOT NULL
        AND "metadata" ->> 'origin' = 'ASSISTANT'
        AND (("action" = 'CREATE' AND "metadata" ->> 'reason' = 'LEAD_CREATED')
          OR ("action" = 'UPDATE' AND "metadata" ->> 'reason' = 'LEAD_UPDATED'))) IS TRUE
  ) NOT VALID;
