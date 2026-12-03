-- DX-126-bis: candado de envío por fila de WhatsApp y destinatario responsable.
--
-- Cambios en outbound_messages:
--   "sendingUntil"   plazo del envío en curso. Un worker pasa la fila de
--            PENDING a SENDING con un UPDATE condicional (WHERE status =
--            'PENDING'): solo quien lo gana llama al proveedor. Si el worker
--            muere a mitad, la fila NO vuelve a PENDING: al vencer el plazo
--            queda FAILED «envío sin confirmar», salvo que el webhook de
--            estado la reconozca antes (por el wamid o por
--            biz_opaque_callback_data = id de la fila). Nunca un doble envío.
--   outbound_messages_sending_check   SENDING si y solo si hay plazo, y solo
--            en el canal WHATSAPP (el email sigue con su propio flujo).
--   outbound_messages_payload_check   el payload cifrado vive en PENDING y en
--            SENDING (se borra al terminar, como en DX-088).
--   outbound_messages_whatsapp_check  igual que en DX-126, salvo que un
--            recordatorio NO enviado (CANCELLED) puede no tener hash de
--            teléfono: el responsable del menor sin móvil válido deja su fila
--            con el motivo y sin número. El NULL se trata aparte: con
--            `NULL ~ '...'` el CHECK de DX-126 daba NULL y dejaba pasar una
--            fila sin hash en cualquier estado.
--   outbound_messages_whatsapp_sending_idx   el barrido de los envíos
--            vencidos (solo filas SENDING: pocas y efímeras).
--
-- Los CHECK nuevos se añaden NOT VALID y se validan en 20270215090200, con
-- su propia transacción. Ninguna fila existente es SENDING ni tiene plazo:
-- todas cumplen. lock_timeout evita quedar encolado detrás de una
-- transacción larga.
--
-- Sin FK nuevas hacia patients: nada que añadir a la fusión de pacientes
-- (DX-266). Compatible hacia atrás: el código anterior no escribe SENDING ni
-- el plazo, y sus filas siguen cumpliendo los CHECK nuevos.
--
-- Vuelta atrás: desplegar la API anterior, pasar a FAILED las filas SENDING y
--   ALTER TABLE "outbound_messages" DROP CONSTRAINT
--     "outbound_messages_sending_check";
--   restaurar "outbound_messages_payload_check" y
--     "outbound_messages_whatsapp_check" de 20270214100100;
--   DROP INDEX "outbound_messages_whatsapp_sending_idx";
--   ALTER TABLE "outbound_messages" DROP COLUMN "sendingUntil".

SET LOCAL lock_timeout = '5s';

ALTER TABLE "outbound_messages" ADD COLUMN "sendingUntil" TIMESTAMP(3);

ALTER TABLE "outbound_messages" ADD CONSTRAINT "outbound_messages_sending_check"
  CHECK (
    (("status" = 'SENDING') = ("sendingUntil" IS NOT NULL))
    AND ("status" <> 'SENDING' OR "channel" = 'WHATSAPP')
  ) NOT VALID;

ALTER TABLE "outbound_messages" DROP CONSTRAINT "outbound_messages_payload_check";
ALTER TABLE "outbound_messages" ADD CONSTRAINT "outbound_messages_payload_check"
  CHECK ("payload" IS NULL OR "status" IN ('PENDING', 'SENDING')) NOT VALID;

ALTER TABLE "outbound_messages" DROP CONSTRAINT "outbound_messages_whatsapp_check";
ALTER TABLE "outbound_messages" ADD CONSTRAINT "outbound_messages_whatsapp_check"
  CHECK (
    "channel" <> 'WHATSAPP'
    OR ("locationId" IS NOT NULL
        AND "appointmentId" IS NOT NULL
        AND "reminderLeadHours" BETWEEN 1 AND 168
        AND "reminderStart" IS NOT NULL
        AND (("recipientHash" IS NOT NULL AND "recipientHash" ~ '^[0-9a-f]{64}$')
             OR ("recipientHash" IS NULL AND "status" = 'CANCELLED'))
        AND ("costCategory" IS NULL OR "costCategory" IN ('UTILITY'))
        AND ("costEstimateUsd" IS NULL OR "costEstimateUsd" >= 0))
  ) NOT VALID;

CREATE INDEX "outbound_messages_whatsapp_sending_idx"
  ON "outbound_messages"("tenantId", "sendingUntil")
  WHERE "status" = 'SENDING';
