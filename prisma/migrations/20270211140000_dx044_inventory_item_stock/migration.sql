-- DX-044 (DB-009): stock del insumo materializado.
--
-- inventory_items."stock" = Σ con signo de TODOS los movimientos del insumo
-- (IN +, OUT −, ADJUSTMENT ±, la regla de signedQuantity() del dominio). Lo
-- mantiene la MISMA función de trigger que DX-078 creó para la cantidad del
-- lote, dx_inventory_lot_quantity_refresh(): misma tabla de transición, un
-- segundo UPDATE agrupado por insumo en vez de por lote. Trigger de
-- SENTENCIA, por conjuntos (un UPDATE por sentencia, sin búsquedas por fila
-- ni auto-joins) y en la transacción del movimiento: el stock nunca se
-- separa de los movimientos. La app nunca escribe la columna.
--
-- Así listar el inventario (con o sin «bajo mínimo») deja de agregar
-- inventory_movements: filtra y pagina en la BD sobre la columna.
--
-- Columna aditiva con DEFAULT constante (solo metadatos, sin reescribir la
-- tabla); la API anterior no la lee. Sin CHECK: un insumo sin lotes puede
-- quedar en negativo, como siempre. El valor de las filas existentes lo
-- calcula y verifica 20270211140100 (backfill absoluto, idempotente): lo que
-- se mueva entre las dos migraciones ya lo suma el trigger y el backfill lo
-- recalcula entero.
--
-- Sin FK hacia patients: no entra en la fusión de pacientes (DX-266).
--
-- Vuelta atrás: desplegar la API anterior, volver a crear la función con el
-- cuerpo de 20270210140200 (solo lotes) y DROP COLUMN "stock".

SET LOCAL lock_timeout = '5s';

ALTER TABLE "inventory_items"
  ADD COLUMN "stock" DECIMAL(14,3) NOT NULL DEFAULT 0;

-- La misma función: los triggers de DX-078 (ins/upd/del, de sentencia, con
-- tablas de transición) siguen llamándola. Corre con los permisos de quien
-- escribe (bajo su RLS). search_path fijo con pg_temp AL FINAL (SEC-032).
CREATE OR REPLACE FUNCTION public.dx_inventory_lot_quantity_refresh() RETURNS trigger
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
    -- DX-044: el stock del insumo, con o sin lote.
    UPDATE public.inventory_items i
       SET "stock" = i."stock" + d.delta
      FROM (SELECT n."tenantId", n."itemId",
                   sum(CASE WHEN n."type" = 'OUT' THEN -n."quantity" ELSE n."quantity" END) AS delta
              FROM new_rows n
             GROUP BY n."tenantId", n."itemId") d
     WHERE i."tenantId" = d."tenantId" AND i."id" = d."itemId" AND d.delta <> 0;
  ELSIF TG_OP = 'DELETE' THEN
    UPDATE public.inventory_lots l
       SET "quantity" = l."quantity" - d.delta
      FROM (SELECT o."tenantId", o."lotId",
                   sum(CASE WHEN o."type" = 'OUT' THEN -o."quantity" ELSE o."quantity" END) AS delta
              FROM old_rows o
             WHERE o."lotId" IS NOT NULL
             GROUP BY o."tenantId", o."lotId") d
     WHERE l."tenantId" = d."tenantId" AND l."id" = d."lotId" AND d.delta <> 0;
    UPDATE public.inventory_items i
       SET "stock" = i."stock" - d.delta
      FROM (SELECT o."tenantId", o."itemId",
                   sum(CASE WHEN o."type" = 'OUT' THEN -o."quantity" ELSE o."quantity" END) AS delta
              FROM old_rows o
             GROUP BY o."tenantId", o."itemId") d
     WHERE i."tenantId" = d."tenantId" AND i."id" = d."itemId" AND d.delta <> 0;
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
    -- Un UPDATE que cambia el insumo del movimiento resta del viejo y suma
    -- al nuevo (el par (tenantId, itemId) de cada lado).
    UPDATE public.inventory_items i
       SET "stock" = i."stock" + d.delta
      FROM (SELECT x."tenantId", x."itemId", sum(x.delta) AS delta
              FROM (SELECT n."tenantId", n."itemId",
                           CASE WHEN n."type" = 'OUT' THEN -n."quantity" ELSE n."quantity" END AS delta
                      FROM new_rows n
                    UNION ALL
                    SELECT o."tenantId", o."itemId",
                           CASE WHEN o."type" = 'OUT' THEN o."quantity" ELSE -o."quantity" END
                      FROM old_rows o) x
             GROUP BY x."tenantId", x."itemId") d
     WHERE i."tenantId" = d."tenantId" AND i."id" = d."itemId" AND d.delta <> 0;
  END IF;
  RETURN NULL;
END;
$$;
