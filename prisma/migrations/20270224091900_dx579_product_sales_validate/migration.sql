-- DX-579: valida las restricciones NOT VALID de 20270224091800 (SHARE UPDATE
-- EXCLUSIVE: no para las escrituras).
SET LOCAL lock_timeout = '5s';

ALTER TABLE "inventory_items" VALIDATE CONSTRAINT "inventory_items_sale_price_check";
ALTER TABLE "inventory_items" VALIDATE CONSTRAINT "inventory_items_sale_currency_fkey";
ALTER TABLE "inventory_movements" VALIDATE CONSTRAINT "inventory_movements_sale_line_fkey";
ALTER TABLE "payments" VALIDATE CONSTRAINT "payments_product_sale_fkey";
ALTER TABLE "payments" VALIDATE CONSTRAINT "payments_target_check";
ALTER TABLE "payments" VALIDATE CONSTRAINT "payments_tendered_check";
