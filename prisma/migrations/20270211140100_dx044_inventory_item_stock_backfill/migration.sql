-- DX-044: backfill VERIFICADO de inventory_items."stock" (columna de
-- 20270211140000).
--
-- Valor absoluto, no incremental: stock = Σ con signo de los movimientos del
-- insumo (IN +, OUT −, ADJUSTMENT ±). Idempotente: lo que el trigger ya sumó
-- entre la migración anterior y esta se recalcula entero.
--
-- Mientras corre, nadie escribe movimientos: primero EXCLUSIVE en
-- inventory_items (espera a los movimientos en curso, que bloquean la fila
-- del insumo FOR UPDATE, y no deja empezar otros) y luego SHARE en
-- inventory_movements (ningún INSERT/UPDATE/DELETE hasta el COMMIT). Las
-- lecturas siguen. El inventario es pequeño (miles de insumos por clínica);
-- aun así va por lotes de clínica dentro del DO.
--
-- Verificación en la MISMA transacción: si algún insumo no cuadra con Σ de
-- sus movimientos, la migración falla y no se aplica nada.
--
-- DX-134: con FORCE, el owner que migra no ve filas de ninguna clínica: NO
-- FORCE durante el backfill y FORCE de vuelta al final.

SET LOCAL lock_timeout = '5s';

LOCK TABLE "inventory_items" IN EXCLUSIVE MODE;
LOCK TABLE "inventory_movements" IN SHARE MODE;

ALTER TABLE "inventory_items" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "inventory_movements" NO FORCE ROW LEVEL SECURITY;

DO $$
DECLARE
  t uuid;
  mismatches bigint;
BEGIN
  FOR t IN SELECT DISTINCT "tenantId" FROM public.inventory_items LOOP
    -- Un insumo sin movimientos ya vale 0 (DEFAULT, y el trigger solo lo
    -- cambia con movimientos): basta con los que tienen.
    UPDATE public.inventory_items i
       SET "stock" = s.total
      FROM (SELECT m."itemId",
                   sum(CASE WHEN m."type" = 'OUT' THEN -m."quantity" ELSE m."quantity" END) AS total
              FROM public.inventory_movements m
             WHERE m."tenantId" = t
             GROUP BY m."itemId") s
     WHERE i."tenantId" = t
       AND i."id" = s."itemId"
       AND i."stock" <> s.total;
  END LOOP;

  SELECT count(*) INTO mismatches
    FROM public.inventory_items i
    LEFT JOIN (SELECT m."tenantId", m."itemId",
                      sum(CASE WHEN m."type" = 'OUT' THEN -m."quantity" ELSE m."quantity" END) AS total
                 FROM public.inventory_movements m
                GROUP BY m."tenantId", m."itemId") s
      ON s."tenantId" = i."tenantId" AND s."itemId" = i."id"
   WHERE i."stock" <> COALESCE(s.total, 0);
  IF mismatches > 0 THEN
    RAISE EXCEPTION 'DX-044: % insumos con stock distinto de la suma de sus movimientos', mismatches;
  END IF;
END
$$;

ALTER TABLE "inventory_movements" FORCE ROW LEVEL SECURITY;
ALTER TABLE "inventory_items" FORCE ROW LEVEL SECURITY;
