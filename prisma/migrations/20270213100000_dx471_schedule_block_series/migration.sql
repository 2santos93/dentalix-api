-- DX-471: bloques reservados recurrentes por día de la semana.
--
-- Una serie es un conjunto de filas de schedule_blocks (una por día, ya en la
-- zona de la sede: el cambio de hora sale bien porque cada fila es su propio
-- instante) que comparten "seriesId". No hay tabla de reglas: la regla de la
-- serie (días, horas, tipos, liberación) se lee de sus filas vivas, y editarla
-- sustituye las filas futuras. Sin FK: es solo una marca de grupo dentro de la
-- misma tabla, que ya tiene RLS FORCE y la FK compuesta de sede.
--
-- Columna aditiva y NULL (solo metadatos, sin reescribir la tabla): las filas
-- existentes quedan como bloques sueltos. Sin CHECK: los datos reales pueden
-- tener citas debajo de futuros reservados y nada aquí las toca. La API
-- anterior no la lee ni la escribe.
--
-- Sin FK hacia patients: no entra en la fusión de pacientes (DX-266).
--
-- Vuelta atrás: desplegar la API anterior y ALTER TABLE "schedule_blocks"
-- DROP COLUMN "seriesId" (tras 20270213100100).

SET LOCAL lock_timeout = '5s';

ALTER TABLE "schedule_blocks" ADD COLUMN "seriesId" UUID;
