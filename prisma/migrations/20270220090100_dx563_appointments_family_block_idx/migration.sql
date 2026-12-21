-- DX-563: las citas de un bloque familiar (el recordatorio único al
-- responsable). Parcial: solo las de un bloque. CONCURRENTLY para no bloquear
-- las escrituras de appointments (tabla caliente, DX-148), única sentencia (no
-- puede ir en transacción). Aditivo: la columna nace entera a NULL
-- (20270220090000), así que el índice nace vacío.
-- Si se corta, deja un índice INVALID: el IF NOT EXISTS no lo repara; hay que
-- DROP INDEX CONCURRENTLY y repetirla.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "appointments_tenant_family_block_idx" ON "appointments" ("tenantId", "familyBlockId") WHERE "familyBlockId" IS NOT NULL;
