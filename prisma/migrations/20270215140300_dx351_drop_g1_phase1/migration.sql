-- DX-351 (GLOBAL-G1 fase 2, spec §11; G1-B §12): fuera lo que solo existía
-- para la convivencia con las réplicas anteriores a la fase 1.
--
--   - `dx_g1_backfill_location_regional(uuid)` y
--     `dx_g1b_backfill_location_hour_cycle(uuid)`: los barridos de fase 1.
--     Con las columnas NOT NULL (20270215140200) no tienen nada que rellenar
--     y ya no los llama nadie (el job, el script y las ramas de compatibilidad
--     del alta y del registro se retiran con este ticket). Ningún trigger ni
--     vista los usa; sus grants se van con ellos.
--   - `location_schedules.timezone`: la columna legada de zona del horario.
--     Solo la leían las réplicas anteriores a G1; el código la mantenía igual
--     a `locations."timeZone"` (doble escritura R20), que se retira. Ningún
--     índice, CHECK, trigger ni función la nombra (la única era el barrido de
--     arriba, que se borra antes). La zona de la sede es solo
--     `locations."timeZone"`.
--
-- Bloqueos: DROP COLUMN es solo de catálogo (sin reescribir la tabla), con
-- ACCESS EXCLUSIVE en `location_schedules` un instante; lock_timeout para
-- fallar limpio y repetir el deploy.
--
-- Vuelta atrás: no hay (la columna y las funciones solo servían a réplicas
-- que ya no existen). Con la API anterior, `PUT /locations/schedule` y el
-- cambio de zona escribirían la columna y fallarían: no se vuelve a una API
-- anterior a DX-351 sobre esta base.

SET LOCAL lock_timeout = '5s';

DROP FUNCTION public.dx_g1_backfill_location_regional(uuid);
DROP FUNCTION public.dx_g1b_backfill_location_hour_cycle(uuid);

ALTER TABLE "location_schedules" DROP COLUMN "timezone";
