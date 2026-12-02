-- DX-471: las filas vivas de una serie de reservados, por hora (leer la regla,
-- sustituir las futuras al editarla y retirarlas). Parcial: solo las filas con
-- serie y sin borrar. CONCURRENTLY para no bloquear las escrituras de la
-- agenda; única sentencia (no puede ir en transacción) y sin lock_timeout
-- (DB-078). Si se corta, deja un índice INVALID que el IF NOT EXISTS no
-- repara: `DROP INDEX CONCURRENTLY IF EXISTS "schedule_blocks_tenant_series_idx"`,
-- `npx prisma migrate resolve --rolled-back 20270213100100_dx471_schedule_block_series_idx`
-- y repetir `migrate deploy`.
-- Vuelta atrás: DROP INDEX CONCURRENTLY "schedule_blocks_tenant_series_idx".
CREATE INDEX CONCURRENTLY IF NOT EXISTS "schedule_blocks_tenant_series_idx" ON "schedule_blocks" ("tenantId", "seriesId", "start") WHERE "seriesId" IS NOT NULL AND "deletedAt" IS NULL;
