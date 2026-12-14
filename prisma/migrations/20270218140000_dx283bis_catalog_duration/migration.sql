-- DX-283-bis: duración opcional por procedimiento del catálogo. «Agendar
-- visita» suma la de los ítems de la visita para sugerir la duración del
-- hueco (sin ninguna, 30 min como hasta ahora).
--
-- Cambios (ADITIVOS, compatibles hacia atrás: el código anterior no lee ni
-- escribe la columna):
--   dental_catalog_items."durationMinutes"  integer NULL, sin DEFAULT: NULL =
--                        sin duración. CHECK: NULL o múltiplo de 5 entre 5 y
--                        480, el mismo rango que appointment_types. Expand
--                        puro: columna NULL sin DEFAULT solo toca el catálogo
--                        de PG; el CHECK se valida en la misma sentencia sobre
--                        filas todas NULL (tabla pequeña y no caliente).
--
-- Vuelta atrás: desplegar la API anterior y
--   ALTER TABLE public."dental_catalog_items"
--     DROP CONSTRAINT "dental_catalog_items_duration_check",
--     DROP COLUMN "durationMinutes";

SET LOCAL lock_timeout = '5s';

ALTER TABLE "dental_catalog_items"
  ADD COLUMN "durationMinutes" INTEGER,
  ADD CONSTRAINT "dental_catalog_items_duration_check" CHECK (
    "durationMinutes" IS NULL
    OR ("durationMinutes" BETWEEN 5 AND 480 AND "durationMinutes" % 5 = 0)
  );
