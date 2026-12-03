-- DX-351 (GLOBAL-G1 fase 2, spec §11; G1-B §12): cierre de los datos
-- regionales de la sede antes del NOT NULL. Solo datos, sin DDL: el NOT NULL
-- va en 20270214140100 (CHECK NOT VALID) y 20270214140200 (VALIDATE y SET NOT
-- NULL); la retirada de lo legado, en 20270214140300.
--
-- Precondición del runbook (README, «Despliegue GLOBAL-G1», Fase 2): ninguna
-- réplica anterior a la fase 1 y `npm run g1:backfill-locations -- --check`
-- en 0 (comprobado en la única instalación desplegada el 2026-12-03). Aun así
-- esta migración no se fía:
--   1. Pasada final del barrido de fase 1, clínica por clínica con su tenant
--      fijado (el owner no es superusuario ni BYPASSRLS en producción y
--      `locations` tiene FORCE RLS: sin tenant vería 0 sedes, DX-134):
--      `dx_g1_backfill_location_regional` y
--      `dx_g1b_backfill_location_hour_cycle`, lo mismo que hacía el job
--      `locations.regional-backfill`. Idempotentes; sin NULL no escriben nada.
--   2. Si queda alguna sede con moneda, zona, formato o reloj NULL (un país
--      con varias zonas, sin propuesta), la migración FALLA: no se inventa un
--      valor. El ADMIN lo completa en Ajustes › Sedes con la API anterior y se
--      repite el deploy (`prisma migrate resolve --rolled-back` de esta).
--   3. `pending_registrations` (sin RLS): se borran los pendientes CADUCADOS
--      sin los datos de su sede (forma legada o web anterior a G1-B: ya no
--      sirven para nada) y, si queda alguno VIGENTE así, falla igual.
--   4. Sin el job de barrido (el código de DX-351 lo retira): su tarea
--      programada y sus pasadas aún pendientes se borran para que no queden
--      huérfanas (el worker solo reclama nombres registrados y una pendiente
--      vencida inflaría `oldestDueRunAt` para siempre). Las terminadas se
--      quedan para la purga normal.
--
-- Vuelta atrás: inocua. Solo rellena NULL (nunca pisa un valor) y borra
-- filas sin uso; la API anterior vuelve a registrar su tarea al arrancar.

SET LOCAL lock_timeout = '5s';

DO $$
DECLARE
  t uuid;
  missing bigint := 0;
  n bigint;
BEGIN
  FOR t IN SELECT "id" FROM public."tenants" ORDER BY "id" LOOP
    PERFORM pg_catalog.set_config('app.current_tenant', t::text, true);
    PERFORM public.dx_g1_backfill_location_regional(t);
    PERFORM public.dx_g1b_backfill_location_hour_cycle(t);
    SELECT count(*) INTO n
      FROM public."locations" AS l
     WHERE l."tenantId" = t
       AND (l."currency" IS NULL OR l."timeZone" IS NULL
            OR l."locale" IS NULL OR l."hourCycle" IS NULL);
    missing := missing + n;
  END LOOP;
  PERFORM pg_catalog.set_config('app.current_tenant', '', true);
  IF missing > 0 THEN
    RAISE EXCEPTION 'DX-351: % sede(s) sin moneda, zona, formato o reloj; complétalas en Ajustes › Sedes antes del NOT NULL (no se inventa un valor)', missing;
  END IF;
END
$$;

DELETE FROM "pending_registrations"
 WHERE "expiresAt" <= pg_catalog.now()
   AND ("locationCountryCode" IS NULL OR "locationCurrency" IS NULL
        OR "locationTimeZone" IS NULL OR "locationLocale" IS NULL
        OR "locationHourCycle" IS NULL);

DO $$
DECLARE
  live bigint;
BEGIN
  SELECT count(*) INTO live
    FROM public."pending_registrations"
   WHERE "locationCountryCode" IS NULL OR "locationCurrency" IS NULL
      OR "locationTimeZone" IS NULL OR "locationLocale" IS NULL
      OR "locationHourCycle" IS NULL;
  IF live > 0 THEN
    RAISE EXCEPTION 'DX-351: % registro(s) pendiente(s) vigente(s) sin los datos de su sede; espera a que caduquen antes del NOT NULL', live;
  END IF;
END
$$;

DELETE FROM "job_schedules"
 WHERE "name" = 'locations.regional-backfill.every-5-min';

DELETE FROM "jobs"
 WHERE "name" = 'locations.regional-backfill'
   AND "state" = 'PENDING';
