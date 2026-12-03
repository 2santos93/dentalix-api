-- DX-126-bis: candado de envío por fila de WhatsApp.
--
-- Solo el valor de enum: se usa (CHECK, índice parcial) en 20270215090100,
-- porque un valor nuevo no se puede usar en la transacción que lo crea.
--   OutboundMessageStatus  + SENDING   la fila de WhatsApp que un worker
--                                      ganó con un UPDATE condicional y cuya
--                                      llamada al proveedor está en curso (o
--                                      quedó sin confirmar si el worker murió).
--
-- Aditiva e idempotente (IF NOT EXISTS). Sin vuelta atrás de ADD VALUE: un
-- valor sin filas es inocuo.

ALTER TYPE "OutboundMessageStatus" ADD VALUE IF NOT EXISTS 'SENDING';
