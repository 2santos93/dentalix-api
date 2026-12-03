-- DX-126: recordatorios automáticos por WhatsApp Business (Cloud API).
--
-- Solo los valores de enum: se usan (índices parciales, CHECK) en
-- 20270214100100, porque un valor nuevo no se puede usar en la transacción
-- que lo crea.
--   OutboundChannel        + WHATSAPP   el envío automático por la API del
--                                       proveedor (WHATSAPP_LINK sigue siendo
--                                       el botón wa.me manual).
--   OutboundMessageStatus  + DELIVERED, READ   lo que cuenta el webhook del
--                                       proveedor después de SENT.
--
-- Aditiva e idempotente (IF NOT EXISTS). Sin vuelta atrás de ADD VALUE: un
-- valor sin filas es inocuo.

ALTER TYPE "OutboundChannel" ADD VALUE IF NOT EXISTS 'WHATSAPP';
ALTER TYPE "OutboundMessageStatus" ADD VALUE IF NOT EXISTS 'DELIVERED';
ALTER TYPE "OutboundMessageStatus" ADD VALUE IF NOT EXISTS 'READ';
