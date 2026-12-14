-- DX-171: valida el CHECK NOT VALID de 20270219090100 (autor ⇔ sin encuesta
-- en staff_tasks). VALIDATE toma SHARE UPDATE EXCLUSIVE: no bloquea las
-- escrituras. Todas las tareas anteriores llevan autor y ninguna encuesta.
--
-- Vuelta atrás: no hace falta (un CHECK validado se puede dejar o quitar con
-- la columna).

SET LOCAL lock_timeout = '5s';

ALTER TABLE "staff_tasks" VALIDATE CONSTRAINT "staff_tasks_origin_check";
