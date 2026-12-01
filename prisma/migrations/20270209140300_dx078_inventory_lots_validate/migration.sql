-- DX-078: VALIDATE de los CHECK y FK que 20270209140200 añadió NOT VALID.
-- Su propia transacción: SHARE UPDATE EXCLUSIVE lee la tabla sin bloquear las
-- escrituras (molde de DX-058-bis). DX-134: la validación de una FK lee la
-- hija y la referenciada con la RLS del owner; sin NO FORCE no vería las
-- filas de ninguna clínica. FORCE de vuelta al final. Todas las filas
-- cumplen: las columnas nuevas nacen NULL (o false).

SET LOCAL lock_timeout = '5s';

ALTER TABLE "inventory_items" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "inventory_movements" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "inventory_suppliers" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "inventory_lots" NO FORCE ROW LEVEL SECURITY;

ALTER TABLE "inventory_items" VALIDATE CONSTRAINT "inventory_items_unit_cost_nonneg";
ALTER TABLE "inventory_items" VALIDATE CONSTRAINT "inventory_items_max_stock_check";
ALTER TABLE "inventory_items" VALIDATE CONSTRAINT "inventory_items_supplier_fkey";
ALTER TABLE "inventory_movements" VALIDATE CONSTRAINT "inventory_movements_unit_cost_check";
ALTER TABLE "inventory_movements" VALIDATE CONSTRAINT "inventory_movements_lot_fkey";

ALTER TABLE "inventory_lots" FORCE ROW LEVEL SECURITY;
ALTER TABLE "inventory_suppliers" FORCE ROW LEVEL SECURITY;
ALTER TABLE "inventory_movements" FORCE ROW LEVEL SECURITY;
ALTER TABLE "inventory_items" FORCE ROW LEVEL SECURITY;
