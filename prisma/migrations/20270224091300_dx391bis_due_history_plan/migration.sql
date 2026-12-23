-- DX-391-bis: patient_recalls_due_history cruza las filas de antes y de después
-- (tablas de transición) en una sentencia sin parámetros, así que PL/pgSQL deja
-- en la conexión el plan de su PRIMER uso. Si ese primer uso traía pocas filas,
-- el plan es un bucle anidado y una escritura masiva posterior es cuadrática
-- (16.000 filas: 23 s en vez de 0,06 s). Sin bucles anidados, el cruce por id
-- es siempre por hash o por mezcla. La opción vale solo dentro de la función.
--
-- Vuelta atrás:
--   ALTER FUNCTION public.dx_recall_due_history_on_recalls() RESET enable_nestloop;
SET LOCAL lock_timeout = '5s';

ALTER FUNCTION public.dx_recall_due_history_on_recalls() SET enable_nestloop = off;
