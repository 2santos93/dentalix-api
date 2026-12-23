-- DX-391: valor de enum del email del aviso automático de recall.
--
-- Cambios:
--   EmailTemplate  recall-notice  «te toca tu próxima visita de control», al
--                                 paciente o a su responsable. Sin el tipo de
--                                 control ni nada clínico.
--
-- ADD VALUE va en su propio fichero: un valor nuevo no se puede usar en la
-- misma transacción que lo crea.
--
-- Vuelta atrás: no hace falta; el código anterior no usa el valor.

SET LOCAL lock_timeout = '5s';

ALTER TYPE "EmailTemplate" ADD VALUE IF NOT EXISTS 'recall-notice';
