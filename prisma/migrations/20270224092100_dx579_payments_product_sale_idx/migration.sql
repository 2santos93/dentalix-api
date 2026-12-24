-- DX-579: lado hijo de la FK. Solo en su fichero (CONCURRENTLY no admite
-- transacción); si se interrumpe, DROP INDEX CONCURRENTLY y repetir.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "payments_product_sale_idx"
  ON "payments"("tenantId", "productSaleId") WHERE "productSaleId" IS NOT NULL;
