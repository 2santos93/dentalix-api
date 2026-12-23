-- DX-391: desenlace del contacto que deja un aviso automático de recall.
--
-- Cambios:
--   RecallContactOutcome  NOTICE_SENT  lo escribe solo el barrido, sin autor;
--                                      no cuenta como intento de recepción.
--
-- ADD VALUE va en su propio fichero: un valor nuevo no se puede usar en la
-- misma transacción que lo crea.
--
-- Vuelta atrás: no hace falta mientras no haya filas con el valor. Con ellas,
-- la API anterior no sabe leerlas (recall_contacts es append-only): apagar
-- los avisos no basta, hay que volver a una API que conozca NOTICE_SENT.

SET LOCAL lock_timeout = '5s';

ALTER TYPE "RecallContactOutcome" ADD VALUE IF NOT EXISTS 'NOTICE_SENT';
