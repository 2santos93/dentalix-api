-- DX-206: lado hijo de la FK y cupo por año. Solo en su fichero (CONCURRENTLY
-- no admite transacción); si se interrumpe, DROP INDEX CONCURRENTLY y repetir.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "treatment_plan_items_membership_idx"
  ON "treatment_plan_items"("tenantId", "membershipId", "membershipYear")
  WHERE "membershipId" IS NOT NULL;
