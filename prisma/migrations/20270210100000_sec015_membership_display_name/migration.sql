-- SEC-015: nombre visible del miembro EN ESTA CLÍNICA. Hasta ahora el ADMIN
-- de una clínica renombraba con PATCH /staff/:userId la fila global
-- `users.fullName` (sin RLS), y el cambio aparecía en todas las clínicas de la
-- persona. Desde aquí el ADMIN solo escribe `clinic_memberships.displayName`
-- (con RLS por tenant); `users.fullName` solo lo cambia su dueño desde /me.
--
-- Expand, solo `clinic_memberships`: columna NULLABLE sin DEFAULT (solo
-- catálogo, sin reescribir la tabla). NULL = se muestra `users.fullName`, así
-- que las filas existentes no cambian de nombre. Las réplicas anteriores no
-- la leen ni la escriben.
--
-- CHECK 2..120 caracteres sin los espacios de los extremos, mismos topes que
-- la API (MinLength 2, INPUT_NAME_MAX 120; responde 400 antes y esto es la
-- red). NOT VALID + VALIDATE en la misma transacción, como DX-324: el
-- VALIDATE corre bajo el ACCESS EXCLUSIVE del ADD COLUMN y es breve porque
-- todas las filas tienen NULL.
--
-- lock_timeout 5 s: si una transacción larga retiene la tabla, falla limpia
-- y se reintenta el deploy.
--
-- Sin trigger UTC (DX-226): no hay columnas de fecha. Grants: no aplica
-- (columna nueva de tabla existente). Fusión de pacientes: no aplica.

SET LOCAL lock_timeout = '5s';

ALTER TABLE "clinic_memberships"
  ADD COLUMN "displayName" TEXT;

ALTER TABLE "clinic_memberships"
  ADD CONSTRAINT "clinic_memberships_display_name_check" CHECK (
    "displayName" IS NULL
    OR length(btrim("displayName")) BETWEEN 2 AND 120
  ) NOT VALID;
ALTER TABLE "clinic_memberships"
  VALIDATE CONSTRAINT "clinic_memberships_display_name_check";
