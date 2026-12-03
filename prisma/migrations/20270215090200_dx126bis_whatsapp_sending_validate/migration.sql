-- DX-126-bis: VALIDATE de lo que 20270215090100 añadió NOT VALID. Su propia
-- transacción: SHARE UPDATE EXCLUSIVE lee la tabla sin bloquear las
-- escrituras. Ninguna fila existente es SENDING ni tiene plazo, y las de
-- WhatsApp ya cumplían el CHECK anterior (más estricto): todas cumplen.

SET LOCAL lock_timeout = '5s';

ALTER TABLE "outbound_messages" VALIDATE CONSTRAINT "outbound_messages_sending_check";
ALTER TABLE "outbound_messages" VALIDATE CONSTRAINT "outbound_messages_payload_check";
ALTER TABLE "outbound_messages" VALIDATE CONSTRAINT "outbound_messages_whatsapp_check";
