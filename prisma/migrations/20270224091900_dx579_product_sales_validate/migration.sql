-- DX-579: valida las restricciones NOT VALID de 20270224091800. Las columnas
-- nuevas llegan sin relleno y todas las filas existentes cumplen.
--
-- FK bajo FORCE (DX-134): se quita FORCE a la hija y a la referenciada y se
-- devuelve al final, como 20270222090100. BLOQUEO: el ACCESS EXCLUSIVE de NO
-- FORCE dura hasta el COMMIT, mientras los VALIDATE leen las tablas; con
-- tablas grandes, desplegar con poco tráfico.
--
-- lock_timeout 5 s; para reintentar, `npx prisma migrate resolve --rolled-back
-- 20270224091900_dx579_product_sales_validate` y `deploy`.
SET LOCAL lock_timeout = '5s';

ALTER TABLE "inventory_items" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "inventory_movements" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "payments" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "product_sales" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "product_sale_lines" NO FORCE ROW LEVEL SECURITY;

ALTER TABLE "inventory_items" VALIDATE CONSTRAINT "inventory_items_sale_price_check";
ALTER TABLE "inventory_items" VALIDATE CONSTRAINT "inventory_items_sale_currency_fkey";
ALTER TABLE "inventory_movements" VALIDATE CONSTRAINT "inventory_movements_sale_line_fkey";
ALTER TABLE "payments" VALIDATE CONSTRAINT "payments_product_sale_fkey";
ALTER TABLE "payments" VALIDATE CONSTRAINT "payments_target_check";
ALTER TABLE "payments" VALIDATE CONSTRAINT "payments_tendered_check";

ALTER TABLE "inventory_items" FORCE ROW LEVEL SECURITY;
ALTER TABLE "inventory_movements" FORCE ROW LEVEL SECURITY;
ALTER TABLE "payments" FORCE ROW LEVEL SECURITY;
ALTER TABLE "product_sales" FORCE ROW LEVEL SECURITY;
ALTER TABLE "product_sale_lines" FORCE ROW LEVEL SECURITY;
