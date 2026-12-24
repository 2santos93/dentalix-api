-- DX-579: lado hijo de la FK. Solo en su fichero (CONCURRENTLY no admite
-- transacción); si se interrumpe, DROP INDEX CONCURRENTLY y repetir.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "inventory_movements_sale_line_idx"
  ON "inventory_movements"("tenantId", "productSaleLineId") WHERE "productSaleLineId" IS NOT NULL;
