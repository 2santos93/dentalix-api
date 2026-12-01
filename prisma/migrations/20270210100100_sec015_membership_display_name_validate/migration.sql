-- SEC-015: valida el CHECK que 20270210100000 añadió NOT VALID. Su propia
-- transacción: VALIDATE recorre la tabla con SHARE UPDATE EXCLUSIVE, que deja
-- leer y escribir (molde de DX-066). Todas las filas cumplen: la columna nace
-- con NULL.

SET LOCAL lock_timeout = '5s';

ALTER TABLE "clinic_memberships"
  VALIDATE CONSTRAINT "clinic_memberships_display_name_check";
