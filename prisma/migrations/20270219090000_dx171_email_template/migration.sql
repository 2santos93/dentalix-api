-- DX-171: valor de enum del email de la encuesta de satisfacción tras la
-- visita.
--
-- Cambios:
--   EmailTemplate  satisfaction-survey  el email al paciente (o a su
--                                       responsable) con el enlace a la
--                                       encuesta de una pregunta (NPS 0–10).
--                                       Solo el nombre de la clínica y la
--                                       fecha de la cita: nada clínico.
--
-- ADD VALUE va en su propio fichero: un valor nuevo no se puede usar en la
-- misma transacción que lo crea.
--
-- Fecha: posterior a la última migración existente (20270218140000,
-- DX-283-bis).
--
-- Compatible hacia atrás: solo AÑADE un valor que el código anterior no usa.

SET LOCAL lock_timeout = '5s';

ALTER TYPE "EmailTemplate" ADD VALUE IF NOT EXISTS 'satisfaction-survey';
