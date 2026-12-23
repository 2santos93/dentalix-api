-- DX-391-ter: los triggers por sentencia que miran qué filas cambiaron cruzaban
-- old_rows y new_rows por id. PL/pgSQL deja en la conexión el plan de su primer
-- uso; si vino con pocas filas, el cruce es un bucle anidado y una escritura
-- masiva posterior es cuadrática (8.000 filas: de 2 a 6 s; ver DX-391-bis).
--
-- Ahora no hay cruce: lo que cambió es lo que está en un lado y no en el otro
-- (EXCEPT, que compara nulos como IS DISTINCT FROM). Cuesta lo mismo con
-- cualquier plan. No se usa enable_nestloop = off, como en DX-391-bis, porque
-- estas funciones llaman a las de refresco y lo heredarían.
--
-- Mismos pacientes que recalcular, con un matiz en las citas: si una cita pasa a
-- otro paciente a la vez que cambia de estado, solo entra el lado COMPLETED, que
-- es el único que cuenta en lo derivado.
--
-- Solo cambia el cuerpo de las funciones: ni datos ni triggers. Vuelta atrás:
-- recrearlas con 20261017233000, 20261023130000, 20261023140000,
-- 20261116090000 y 20261212090400 (la última definición de cada una).
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION public.dx_recall_visit_location_on_appointments()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
DECLARE
  ts uuid[];
  ps uuid[];
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT pg_catalog.array_agg(k.t), pg_catalog.array_agg(k.p)
      INTO ts, ps
      FROM (SELECT DISTINCT n."tenantId" AS t, n."patientId" AS p
              FROM new_rows n
             WHERE n."status" = 'COMPLETED' AND n."deletedAt" IS NULL) k;
  ELSIF TG_OP = 'DELETE' THEN
    SELECT pg_catalog.array_agg(k.t), pg_catalog.array_agg(k.p)
      INTO ts, ps
      FROM (SELECT DISTINCT o."tenantId" AS t, o."patientId" AS p
              FROM old_rows o
             WHERE o."status" = 'COMPLETED' AND o."deletedAt" IS NULL) k;
  ELSE
    SELECT pg_catalog.array_agg(k."tenantId"), pg_catalog.array_agg(k."patientId")
      INTO ts, ps
      FROM (SELECT DISTINCT d."tenantId", d."patientId"
              FROM ((SELECT n."id", n."tenantId", n."patientId", n."start", n."locationId", n."deletedAt" FROM new_rows n
                       WHERE n."status" = 'COMPLETED'
                      EXCEPT
                      SELECT o."id", o."tenantId", o."patientId", o."start", o."locationId", o."deletedAt" FROM old_rows o
                       WHERE o."status" = 'COMPLETED')
                     UNION ALL
                     (SELECT o."id", o."tenantId", o."patientId", o."start", o."locationId", o."deletedAt" FROM old_rows o
                       WHERE o."status" = 'COMPLETED'
                      EXCEPT
                      SELECT n."id", n."tenantId", n."patientId", n."start", n."locationId", n."deletedAt" FROM new_rows n
                       WHERE n."status" = 'COMPLETED')) d) k;
  END IF;
  PERFORM public.dx_recall_visit_location_refresh(ts, ps);
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.dx_recall_visit_location_on_recalls()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
DECLARE
  ts uuid[];
  ps uuid[];
BEGIN
  IF coalesce(pg_catalog.current_setting('dentalix.recall_visit_refresh', true), '') = 'on' THEN
    RETURN NULL;
  END IF;
  IF TG_OP = 'INSERT' THEN
    SELECT pg_catalog.array_agg(k.t), pg_catalog.array_agg(k.p)
      INTO ts, ps
      FROM (SELECT DISTINCT n."tenantId" AS t, n."patientId" AS p FROM new_rows n) k;
  ELSE
    SELECT pg_catalog.array_agg(k."tenantId"), pg_catalog.array_agg(k."patientId")
      INTO ts, ps
      FROM (SELECT DISTINCT d."tenantId", d."patientId"
              FROM (SELECT n."id", n."tenantId", n."patientId" FROM new_rows n
                    EXCEPT
                    SELECT o."id", o."tenantId", o."patientId" FROM old_rows o) d) k;
  END IF;
  PERFORM public.dx_recall_visit_location_refresh(ts, ps);
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.patient_ledgers_on_appointments()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
DECLARE
  ts uuid[];
  ps uuid[];
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT pg_catalog.array_agg(n."tenantId"), pg_catalog.array_agg(n."patientId")
      INTO ts, ps FROM new_rows n WHERE n."status" = 'COMPLETED';
  ELSIF TG_OP = 'DELETE' THEN
    SELECT pg_catalog.array_agg(o."tenantId"), pg_catalog.array_agg(o."patientId")
      INTO ts, ps FROM old_rows o WHERE o."status" = 'COMPLETED';
  ELSE
    SELECT pg_catalog.array_agg(k."tenantId"), pg_catalog.array_agg(k."patientId")
      INTO ts, ps
      FROM (SELECT DISTINCT d."tenantId", d."patientId"
              FROM ((SELECT n."id", n."tenantId", n."patientId", n."start", n."locationId", n."deletedAt" FROM new_rows n
                       WHERE n."status" = 'COMPLETED'
                      EXCEPT
                      SELECT o."id", o."tenantId", o."patientId", o."start", o."locationId", o."deletedAt" FROM old_rows o
                       WHERE o."status" = 'COMPLETED')
                     UNION ALL
                     (SELECT o."id", o."tenantId", o."patientId", o."start", o."locationId", o."deletedAt" FROM old_rows o
                       WHERE o."status" = 'COMPLETED'
                      EXCEPT
                      SELECT n."id", n."tenantId", n."patientId", n."start", n."locationId", n."deletedAt" FROM new_rows n
                       WHERE n."status" = 'COMPLETED')) d) k;
  END IF;
  PERFORM public."patient_ledgers_refresh"(ts, ps);
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.patient_ledgers_on_installments()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
DECLARE
  ts uuid[];
  ps uuid[];
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT pg_catalog.array_agg(pp."tenantId"), pg_catalog.array_agg(pp."patientId")
      INTO ts, ps
      FROM (SELECT DISTINCT n."tenantId", n."paymentPlanId" FROM new_rows n) k
      JOIN public."payment_plans" pp ON pp."tenantId" = k."tenantId" AND pp."id" = k."paymentPlanId";
  ELSIF TG_OP = 'DELETE' THEN
    SELECT pg_catalog.array_agg(pp."tenantId"), pg_catalog.array_agg(pp."patientId")
      INTO ts, ps
      FROM (SELECT DISTINCT o."tenantId", o."paymentPlanId" FROM old_rows o) k
      JOIN public."payment_plans" pp ON pp."tenantId" = k."tenantId" AND pp."id" = k."paymentPlanId";
  ELSE
    SELECT pg_catalog.array_agg(pp."tenantId"), pg_catalog.array_agg(pp."patientId")
      INTO ts, ps
      FROM (SELECT DISTINCT d."tenantId", d."paymentPlanId"
              FROM ((SELECT n."id", n."tenantId", n."paymentPlanId", n."sequence", n."dueDate", n."amount" FROM new_rows n
                      EXCEPT
                      SELECT o."id", o."tenantId", o."paymentPlanId", o."sequence", o."dueDate", o."amount" FROM old_rows o)
                     UNION ALL
                     (SELECT o."id", o."tenantId", o."paymentPlanId", o."sequence", o."dueDate", o."amount" FROM old_rows o
                      EXCEPT
                      SELECT n."id", n."tenantId", n."paymentPlanId", n."sequence", n."dueDate", n."amount" FROM new_rows n)) d) k
      JOIN public."payment_plans" pp ON pp."tenantId" = k."tenantId" AND pp."id" = k."paymentPlanId";
  END IF;
  PERFORM public."patient_ledgers_refresh"(ts, ps);
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.patient_ledgers_on_opening_balances()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
DECLARE
  ts uuid[];
  ps uuid[];
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT pg_catalog.array_agg(n."tenantId"), pg_catalog.array_agg(n."patientId")
      INTO ts, ps FROM new_rows n;
  ELSIF TG_OP = 'DELETE' THEN
    SELECT pg_catalog.array_agg(o."tenantId"), pg_catalog.array_agg(o."patientId")
      INTO ts, ps FROM old_rows o;
  ELSE
    SELECT pg_catalog.array_agg(k."tenantId"), pg_catalog.array_agg(k."patientId")
      INTO ts, ps
      FROM (SELECT DISTINCT d."tenantId", d."patientId"
              FROM ((SELECT n."id", n."tenantId", n."patientId", n."locationId", n."currency", n."amount", n."asOfDate", n."asOfDateApproximate", n."createdAt", n."voidedAt" FROM new_rows n
                      EXCEPT
                      SELECT o."id", o."tenantId", o."patientId", o."locationId", o."currency", o."amount", o."asOfDate", o."asOfDateApproximate", o."createdAt", o."voidedAt" FROM old_rows o)
                     UNION ALL
                     (SELECT o."id", o."tenantId", o."patientId", o."locationId", o."currency", o."amount", o."asOfDate", o."asOfDateApproximate", o."createdAt", o."voidedAt" FROM old_rows o
                      EXCEPT
                      SELECT n."id", n."tenantId", n."patientId", n."locationId", n."currency", n."amount", n."asOfDate", n."asOfDateApproximate", n."createdAt", n."voidedAt" FROM new_rows n)) d) k;
  END IF;
  PERFORM public."patient_ledgers_refresh"(ts, ps);
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.patient_ledgers_on_patients()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
DECLARE
  ts uuid[];
  ps uuid[];
BEGIN
  SELECT pg_catalog.array_agg(d."tenantId"), pg_catalog.array_agg(d."id")
    INTO ts, ps
    FROM (SELECT n."tenantId", n."id", n."deletedAt" FROM new_rows n
          EXCEPT
          SELECT o."tenantId", o."id", o."deletedAt" FROM old_rows o) d;
  PERFORM public."patient_ledgers_refresh"(ts, ps);
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.patient_ledgers_on_payment_plans()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
DECLARE
  ts uuid[];
  ps uuid[];
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT pg_catalog.array_agg(n."tenantId"), pg_catalog.array_agg(n."patientId")
      INTO ts, ps FROM new_rows n;
  ELSIF TG_OP = 'DELETE' THEN
    SELECT pg_catalog.array_agg(o."tenantId"), pg_catalog.array_agg(o."patientId")
      INTO ts, ps FROM old_rows o;
  ELSE
    SELECT pg_catalog.array_agg(k."tenantId"), pg_catalog.array_agg(k."patientId")
      INTO ts, ps
      FROM (SELECT DISTINCT d."tenantId", d."patientId"
              FROM ((SELECT n."id", n."tenantId", n."patientId", n."treatmentPlanId", n."currency", n."status", n."downPayment", n."startDate", n."deletedAt" FROM new_rows n
                      EXCEPT
                      SELECT o."id", o."tenantId", o."patientId", o."treatmentPlanId", o."currency", o."status", o."downPayment", o."startDate", o."deletedAt" FROM old_rows o)
                     UNION ALL
                     (SELECT o."id", o."tenantId", o."patientId", o."treatmentPlanId", o."currency", o."status", o."downPayment", o."startDate", o."deletedAt" FROM old_rows o
                      EXCEPT
                      SELECT n."id", n."tenantId", n."patientId", n."treatmentPlanId", n."currency", n."status", n."downPayment", n."startDate", n."deletedAt" FROM new_rows n)) d) k;
  END IF;
  PERFORM public."patient_ledgers_refresh"(ts, ps);
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.patient_ledgers_on_payments()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
DECLARE
  ts uuid[];
  ps uuid[];
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT pg_catalog.array_agg(n."tenantId"), pg_catalog.array_agg(n."patientId")
      INTO ts, ps FROM new_rows n;
  ELSIF TG_OP = 'DELETE' THEN
    SELECT pg_catalog.array_agg(o."tenantId"), pg_catalog.array_agg(o."patientId")
      INTO ts, ps FROM old_rows o;
  ELSE
    SELECT pg_catalog.array_agg(k."tenantId"), pg_catalog.array_agg(k."patientId")
      INTO ts, ps
      FROM (SELECT DISTINCT d."tenantId", d."patientId"
              FROM ((SELECT n."id", n."tenantId", n."patientId", n."treatmentPlanId", n."openingBalanceId", n."amount", n."currency", n."deletedAt", n."locationId", n."paidAt", n."exchangeRateCurrency", n."exchangeRateFrom", n."exchangeRateTo", n."exchangeRateSource", n."exchangeRateDate" FROM new_rows n
                      EXCEPT
                      SELECT o."id", o."tenantId", o."patientId", o."treatmentPlanId", o."openingBalanceId", o."amount", o."currency", o."deletedAt", o."locationId", o."paidAt", o."exchangeRateCurrency", o."exchangeRateFrom", o."exchangeRateTo", o."exchangeRateSource", o."exchangeRateDate" FROM old_rows o)
                     UNION ALL
                     (SELECT o."id", o."tenantId", o."patientId", o."treatmentPlanId", o."openingBalanceId", o."amount", o."currency", o."deletedAt", o."locationId", o."paidAt", o."exchangeRateCurrency", o."exchangeRateFrom", o."exchangeRateTo", o."exchangeRateSource", o."exchangeRateDate" FROM old_rows o
                      EXCEPT
                      SELECT n."id", n."tenantId", n."patientId", n."treatmentPlanId", n."openingBalanceId", n."amount", n."currency", n."deletedAt", n."locationId", n."paidAt", n."exchangeRateCurrency", n."exchangeRateFrom", n."exchangeRateTo", n."exchangeRateSource", n."exchangeRateDate" FROM new_rows n)) d) k;
  END IF;
  PERFORM public."patient_ledgers_refresh"(ts, ps);
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.patient_ledgers_on_plan_items()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
DECLARE
  ts uuid[];
  ps uuid[];
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT pg_catalog.array_agg(tp."tenantId"), pg_catalog.array_agg(tp."patientId")
      INTO ts, ps
      FROM (SELECT DISTINCT n."tenantId", n."planId" FROM new_rows n) k
      JOIN public."treatment_plans" tp ON tp."tenantId" = k."tenantId" AND tp."id" = k."planId";
  ELSIF TG_OP = 'DELETE' THEN
    SELECT pg_catalog.array_agg(tp."tenantId"), pg_catalog.array_agg(tp."patientId")
      INTO ts, ps
      FROM (SELECT DISTINCT o."tenantId", o."planId" FROM old_rows o) k
      JOIN public."treatment_plans" tp ON tp."tenantId" = k."tenantId" AND tp."id" = k."planId";
  ELSE
    SELECT pg_catalog.array_agg(tp."tenantId"), pg_catalog.array_agg(tp."patientId")
      INTO ts, ps
      FROM (SELECT DISTINCT d."tenantId", d."planId"
              FROM ((SELECT n."id", n."tenantId", n."planId", n."price", n."discount", n."status", n."deletedAt" FROM new_rows n
                      EXCEPT
                      SELECT o."id", o."tenantId", o."planId", o."price", o."discount", o."status", o."deletedAt" FROM old_rows o)
                     UNION ALL
                     (SELECT o."id", o."tenantId", o."planId", o."price", o."discount", o."status", o."deletedAt" FROM old_rows o
                      EXCEPT
                      SELECT n."id", n."tenantId", n."planId", n."price", n."discount", n."status", n."deletedAt" FROM new_rows n)) d) k
      JOIN public."treatment_plans" tp ON tp."tenantId" = k."tenantId" AND tp."id" = k."planId";
  END IF;
  PERFORM public."patient_ledgers_refresh"(ts, ps);
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.patient_ledgers_on_treatment_plans()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
DECLARE
  ts uuid[];
  ps uuid[];
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT pg_catalog.array_agg(n."tenantId"), pg_catalog.array_agg(n."patientId")
      INTO ts, ps FROM new_rows n;
  ELSIF TG_OP = 'DELETE' THEN
    SELECT pg_catalog.array_agg(o."tenantId"), pg_catalog.array_agg(o."patientId")
      INTO ts, ps FROM old_rows o;
  ELSE
    SELECT pg_catalog.array_agg(k."tenantId"), pg_catalog.array_agg(k."patientId")
      INTO ts, ps
      FROM (SELECT DISTINCT d."tenantId", d."patientId"
              FROM ((SELECT n."id", n."tenantId", n."patientId", n."status", n."currency", n."createdAt", n."presentedAt", n."presentedLocationId", n."deletedAt" FROM new_rows n
                      EXCEPT
                      SELECT o."id", o."tenantId", o."patientId", o."status", o."currency", o."createdAt", o."presentedAt", o."presentedLocationId", o."deletedAt" FROM old_rows o)
                     UNION ALL
                     (SELECT o."id", o."tenantId", o."patientId", o."status", o."currency", o."createdAt", o."presentedAt", o."presentedLocationId", o."deletedAt" FROM old_rows o
                      EXCEPT
                      SELECT n."id", n."tenantId", n."patientId", n."status", n."currency", n."createdAt", n."presentedAt", n."presentedLocationId", n."deletedAt" FROM new_rows n)) d) k;
  END IF;
  PERFORM public."patient_ledgers_refresh"(ts, ps);
  RETURN NULL;
END;
$$;
