-- DX-078: inventario con lotes y caducidad, proveedores y «Por pedir».
--
-- Tablas nuevas (por clínica: FK directa a tenants RESTRICT, FK compuestas
-- (tenantId, …) hacia sus padres (SEC-004), RLS ENABLE + FORCE con la
-- política tenant_isolation):
--   inventory_suppliers  proveedor de la clínica (no de una sede): nombre,
--                        contacto y notas. Borrado blando; nombre único entre
--                        los vivos sin distinguir mayúsculas.
--   inventory_lots       lote de un insumo: nº de lote (único por insumo),
--                        caducidad (DATE, día civil), coste unitario y
--                        cantidad. La cantidad es la suma con signo de los
--                        movimientos del lote (IN +, OUT −, ADJUSTMENT ±):
--                        la mantiene el trigger de SENTENCIA de abajo, en la
--                        transacción del movimiento, y el CHECK
--                        "inventory_lots_quantity_nonneg" impide que quede en
--                        negativo (dos salidas concurrentes: la segunda espera
--                        el bloqueo de la fila del lote y, si ya no hay, falla).
--
-- Columnas nuevas en tablas existentes (aditivas, NULL o DEFAULT constante:
-- solo metadatos, sin reescribir la tabla; la API anterior no las lee):
--   inventory_items."unitCost"     coste de referencia (moneda de la sede) ≥ 0
--   inventory_items."supplierId"   proveedor habitual (FK compuesta)
--   inventory_items."maxStock"     stock máximo ≥ mínimo (para «Por pedir»)
--   inventory_items."tracksLots"   si el insumo controla lotes (false)
--   inventory_movements."lotId"    lote del movimiento (FK compuesta con el
--                                  ítem: el lote es del MISMO insumo)
--   inventory_movements."unitCost" coste unitario de una entrada (solo IN)
-- Sus CHECK y FK van NOT VALID; se validan en 20270209140300, en su propia
-- transacción. Las filas existentes cumplen: todas las columnas nuevas son
-- NULL o false.
--
-- Sin FK hacia patients: no entra en la fusión de pacientes (DX-266) ni en
-- el deshacer de importaciones.
--
-- DX-044 (stock materializado, pendiente): la regla del signo vive en un solo
-- sitio en SQL, dx_inventory_lot_quantity_refresh(), y es la misma que
-- signedQuantity() del dominio. DX-044 puede ampliar ESTA función (misma
-- tabla de transición, mismo GROUP BY) para mantener el stock del ítem sin
-- volver a agregar los movimientos.
--
-- Vuelta atrás: desplegar la API anterior y DROP TRIGGER de los tres
-- "inventory_movements_lot_quantity_*", DROP FUNCTION
-- dx_inventory_lot_quantity_refresh(), DROP de las columnas nuevas (con sus
-- restricciones) y DROP TABLE inventory_lots, inventory_suppliers.

SET LOCAL lock_timeout = '5s';

-- ---------------------------------------------------------------------------
-- inventory_suppliers
CREATE TABLE "inventory_suppliers" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "contact" TEXT,
    "notes" TEXT,
    "createdById" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "deletedAt" TIMESTAMP(3),

    CONSTRAINT "inventory_suppliers_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "inventory_suppliers_name_check"
      CHECK (char_length(btrim("name")) BETWEEN 1 AND 120),
    CONSTRAINT "inventory_suppliers_contact_check"
      CHECK ("contact" IS NULL OR char_length("contact") <= 300),
    CONSTRAINT "inventory_suppliers_tenantId_fkey" FOREIGN KEY ("tenantId")
      REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- Destino de la FK compuesta de inventory_items.supplier.
CREATE UNIQUE INDEX "inventory_suppliers_tenant_id_key"
  ON "inventory_suppliers"("tenantId", "id");
-- Nombre único entre los vivos, sin distinguir mayúsculas (índice de
-- expresión parcial: Prisma no lo expresa, vive solo aquí).
CREATE UNIQUE INDEX "inventory_suppliers_tenant_name_key"
  ON "inventory_suppliers"("tenantId", lower("name")) WHERE "deletedAt" IS NULL;

-- ---------------------------------------------------------------------------
-- inventory_lots
CREATE TABLE "inventory_lots" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "itemId" UUID NOT NULL,
    "lotNumber" TEXT NOT NULL,
    "expiresOn" DATE NOT NULL,
    "unitCost" DECIMAL(14,2),
    "quantity" DECIMAL(14,3) NOT NULL DEFAULT 0,
    "createdById" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "inventory_lots_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "inventory_lots_quantity_nonneg" CHECK ("quantity" >= 0),
    CONSTRAINT "inventory_lots_unit_cost_nonneg"
      CHECK ("unitCost" IS NULL OR "unitCost" >= 0),
    CONSTRAINT "inventory_lots_number_check"
      CHECK (char_length(btrim("lotNumber")) BETWEEN 1 AND 60),
    CONSTRAINT "inventory_lots_tenantId_fkey" FOREIGN KEY ("tenantId")
      REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "inventory_lots_item_fkey" FOREIGN KEY ("tenantId", "itemId")
      REFERENCES "inventory_items"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- Un nº de lote por insumo (y lado hijo de la FK al ítem).
CREATE UNIQUE INDEX "inventory_lots_item_number_key"
  ON "inventory_lots"("tenantId", "itemId", "lotNumber");
-- Destino de la FK compuesta de inventory_movements.lot (lote DEL ítem).
CREATE UNIQUE INDEX "inventory_lots_item_id_key"
  ON "inventory_lots"("tenantId", "itemId", "id");
CREATE UNIQUE INDEX "inventory_lots_tenant_id_key"
  ON "inventory_lots"("tenantId", "id");
-- FEFO y «Caducan pronto»: los lotes con existencias por caducidad.
CREATE INDEX "inventory_lots_item_fefo_idx"
  ON "inventory_lots"("tenantId", "itemId", "expiresOn", "createdAt")
  WHERE "quantity" > 0;
CREATE INDEX "inventory_lots_expiring_idx"
  ON "inventory_lots"("tenantId", "expiresOn") WHERE "quantity" > 0;

ALTER TABLE "inventory_suppliers" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "inventory_suppliers" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "inventory_suppliers"
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

ALTER TABLE "inventory_lots" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "inventory_lots" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "inventory_lots"
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

-- Borrado blando en los dos: la app no borra. UPDATE en los lotes: el
-- trigger actualiza la cantidad y la salida bloquea la fila (FOR UPDATE).
GRANT SELECT, INSERT, UPDATE ON "inventory_suppliers" TO dentalix_app;
REVOKE DELETE, TRUNCATE ON "inventory_suppliers" FROM dentalix_app;
GRANT SELECT, INSERT, UPDATE ON "inventory_lots" TO dentalix_app;
REVOKE DELETE, TRUNCATE ON "inventory_lots" FROM dentalix_app;

-- ---------------------------------------------------------------------------
-- inventory_items: coste, proveedor, máximo y control de lotes
ALTER TABLE "inventory_items"
  ADD COLUMN "unitCost" DECIMAL(14,2),
  ADD COLUMN "supplierId" UUID,
  ADD COLUMN "maxStock" DECIMAL(14,3),
  ADD COLUMN "tracksLots" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "inventory_items" ADD CONSTRAINT "inventory_items_unit_cost_nonneg"
  CHECK ("unitCost" IS NULL OR "unitCost" >= 0) NOT VALID;
ALTER TABLE "inventory_items" ADD CONSTRAINT "inventory_items_max_stock_check"
  CHECK ("maxStock" IS NULL OR "maxStock" >= "minStock") NOT VALID;
ALTER TABLE "inventory_items" ADD CONSTRAINT "inventory_items_supplier_fkey"
  FOREIGN KEY ("tenantId", "supplierId")
  REFERENCES "inventory_suppliers"("tenantId", "id")
  ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;

-- Lado hijo de la FK al proveedor.
CREATE INDEX "inventory_items_tenantId_supplierId_idx"
  ON "inventory_items"("tenantId", "supplierId");

-- ---------------------------------------------------------------------------
-- inventory_movements: lote y coste de la entrada
ALTER TABLE "inventory_movements"
  ADD COLUMN "lotId" UUID,
  ADD COLUMN "unitCost" DECIMAL(14,2);

ALTER TABLE "inventory_movements" ADD CONSTRAINT "inventory_movements_unit_cost_check"
  CHECK ("unitCost" IS NULL OR ("type" = 'IN' AND "unitCost" >= 0)) NOT VALID;
ALTER TABLE "inventory_movements" ADD CONSTRAINT "inventory_movements_lot_fkey"
  FOREIGN KEY ("tenantId", "itemId", "lotId")
  REFERENCES "inventory_lots"("tenantId", "itemId", "id")
  ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;

-- Lado hijo de la FK al lote (y movimientos de un lote).
CREATE INDEX "inventory_movements_tenantId_lotId_idx"
  ON "inventory_movements"("tenantId", "lotId");

-- ---------------------------------------------------------------------------
-- Cantidad del lote = Σ con signo de sus movimientos, en la MISMA
-- transacción. Trigger de SENTENCIA con tablas de transición, por conjuntos:
-- un UPDATE por sentencia agrupado por lote, sin búsquedas por fila. Un
-- movimiento sin lote no toca nada. En un DELETE o UPDATE (purga del owner,
-- correcciones a mano) se resta lo viejo y se suma lo nuevo, así la cantidad
-- nunca se separa de los movimientos. Corre con los permisos de quien escribe
-- (bajo su RLS). search_path fijo con pg_temp AL FINAL (SEC-032).
CREATE FUNCTION public.dx_inventory_lot_quantity_refresh() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    UPDATE public.inventory_lots l
       SET "quantity" = l."quantity" + d.delta
      FROM (SELECT n."tenantId", n."lotId",
                   sum(CASE WHEN n."type" = 'OUT' THEN -n."quantity" ELSE n."quantity" END) AS delta
              FROM new_rows n
             WHERE n."lotId" IS NOT NULL
             GROUP BY n."tenantId", n."lotId") d
     WHERE l."tenantId" = d."tenantId" AND l."id" = d."lotId" AND d.delta <> 0;
  ELSIF TG_OP = 'DELETE' THEN
    UPDATE public.inventory_lots l
       SET "quantity" = l."quantity" - d.delta
      FROM (SELECT o."tenantId", o."lotId",
                   sum(CASE WHEN o."type" = 'OUT' THEN -o."quantity" ELSE o."quantity" END) AS delta
              FROM old_rows o
             WHERE o."lotId" IS NOT NULL
             GROUP BY o."tenantId", o."lotId") d
     WHERE l."tenantId" = d."tenantId" AND l."id" = d."lotId" AND d.delta <> 0;
  ELSE
    UPDATE public.inventory_lots l
       SET "quantity" = l."quantity" + d.delta
      FROM (SELECT x."tenantId", x."lotId", sum(x.delta) AS delta
              FROM (SELECT n."tenantId", n."lotId",
                           CASE WHEN n."type" = 'OUT' THEN -n."quantity" ELSE n."quantity" END AS delta
                      FROM new_rows n WHERE n."lotId" IS NOT NULL
                    UNION ALL
                    SELECT o."tenantId", o."lotId",
                           CASE WHEN o."type" = 'OUT' THEN o."quantity" ELSE -o."quantity" END
                      FROM old_rows o WHERE o."lotId" IS NOT NULL) x
             GROUP BY x."tenantId", x."lotId") d
     WHERE l."tenantId" = d."tenantId" AND l."id" = d."lotId" AND d.delta <> 0;
  END IF;
  RETURN NULL;
END;
$$;

CREATE TRIGGER "inventory_movements_lot_quantity_ins"
  AFTER INSERT ON "inventory_movements"
  REFERENCING NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION public.dx_inventory_lot_quantity_refresh();
CREATE TRIGGER "inventory_movements_lot_quantity_upd"
  AFTER UPDATE ON "inventory_movements"
  REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION public.dx_inventory_lot_quantity_refresh();
CREATE TRIGGER "inventory_movements_lot_quantity_del"
  AFTER DELETE ON "inventory_movements"
  REFERENCING OLD TABLE AS old_rows
  FOR EACH STATEMENT EXECUTE FUNCTION public.dx_inventory_lot_quantity_refresh();
