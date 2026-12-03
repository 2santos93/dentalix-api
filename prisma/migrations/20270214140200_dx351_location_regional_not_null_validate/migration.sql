-- DX-351 (GLOBAL-G1 fase 2): cierra el NOT NULL empezado en
-- 20270214140100_dx351_location_regional_not_null.
--
-- VALIDATE de cada CHECK: SHARE UPDATE EXCLUSIVE, sin bloquear lecturas ni
-- escrituras, y ve todas las filas aunque el owner esté sujeto a la RLS
-- (DX-134). Si alguna fila tiene NULL, falla de forma ruidosa (no debería:
-- 20270214140000 ya lo comprobó). Con el CHECK validado, SET NOT NULL no
-- recorre la tabla (solo un instante de ACCESS EXCLUSIVE) y después el CHECK
-- sobra: se borra. Ninguna de las columnas tiene default (G1 y G1-B las
-- crearon sin él) y siguen sin tenerlo.
--
-- Vuelta atrás: `ALTER COLUMN … DROP NOT NULL` (la API anterior escribe
-- siempre los cinco valores; solo el registro de una web anterior a G1-B
-- dejaba el reloj NULL, y esa web ya no existe).

SET LOCAL lock_timeout = '5s';

ALTER TABLE "locations" VALIDATE CONSTRAINT "locations_currency_not_null";
ALTER TABLE "locations" VALIDATE CONSTRAINT "locations_time_zone_not_null";
ALTER TABLE "locations" VALIDATE CONSTRAINT "locations_locale_not_null";
ALTER TABLE "locations" VALIDATE CONSTRAINT "locations_hour_cycle_not_null";

ALTER TABLE "pending_registrations" VALIDATE CONSTRAINT "pending_registrations_location_country_code_not_null";
ALTER TABLE "pending_registrations" VALIDATE CONSTRAINT "pending_registrations_location_currency_not_null";
ALTER TABLE "pending_registrations" VALIDATE CONSTRAINT "pending_registrations_location_time_zone_not_null";
ALTER TABLE "pending_registrations" VALIDATE CONSTRAINT "pending_registrations_location_locale_not_null";
ALTER TABLE "pending_registrations" VALIDATE CONSTRAINT "pending_registrations_location_hour_cycle_not_null";

ALTER TABLE "locations"
  ALTER COLUMN "currency" SET NOT NULL,
  ALTER COLUMN "timeZone" SET NOT NULL,
  ALTER COLUMN "locale" SET NOT NULL,
  ALTER COLUMN "hourCycle" SET NOT NULL;

ALTER TABLE "pending_registrations"
  ALTER COLUMN "locationCountryCode" SET NOT NULL,
  ALTER COLUMN "locationCurrency" SET NOT NULL,
  ALTER COLUMN "locationTimeZone" SET NOT NULL,
  ALTER COLUMN "locationLocale" SET NOT NULL,
  ALTER COLUMN "locationHourCycle" SET NOT NULL;

ALTER TABLE "locations"
  DROP CONSTRAINT "locations_currency_not_null",
  DROP CONSTRAINT "locations_time_zone_not_null",
  DROP CONSTRAINT "locations_locale_not_null",
  DROP CONSTRAINT "locations_hour_cycle_not_null";

ALTER TABLE "pending_registrations"
  DROP CONSTRAINT "pending_registrations_location_country_code_not_null",
  DROP CONSTRAINT "pending_registrations_location_currency_not_null",
  DROP CONSTRAINT "pending_registrations_location_time_zone_not_null",
  DROP CONSTRAINT "pending_registrations_location_locale_not_null",
  DROP CONSTRAINT "pending_registrations_location_hour_cycle_not_null";
