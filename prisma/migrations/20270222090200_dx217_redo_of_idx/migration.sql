-- DX-217: los retratamientos de un ítem (¿ya tiene uno?, informe) y el lado hijo
-- de treatment_plan_items_redo_of_fkey. Parcial: solo los retratamientos.
-- CONCURRENTLY para no bloquear las escrituras de treatment_plan_items (DX-148),
-- única sentencia (no puede ir en transacción). La columna nace a NULL
-- (20270222090000), así que el índice nace vacío.
-- Si se corta, deja un índice INVALID: el IF NOT EXISTS no lo repara; hay que
-- DROP INDEX CONCURRENTLY y repetirla.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "treatment_plan_items_tenant_redo_of_idx" ON "treatment_plan_items" ("tenantId", "redoOfItemId") WHERE "redoOfItemId" IS NOT NULL;
