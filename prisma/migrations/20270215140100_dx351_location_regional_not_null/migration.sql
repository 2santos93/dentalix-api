-- DX-351 (GLOBAL-G1 fase 2): primer paso del NOT NULL de los datos regionales
-- de la sede y de la primera sede de un registro pendiente.
--
-- Un CHECK (col IS NOT NULL) NOT VALID por columna: solo catálogo, sin
-- recorrer la tabla, y desde ya rechaza un INSERT o UPDATE con NULL. El
-- VALIDATE (SHARE UPDATE EXCLUSIVE, sin bloquear lecturas ni escrituras), el
-- SET NOT NULL (que con el CHECK validado no recorre la tabla) y el DROP de
-- los CHECK van en 20270215140200, en otra transacción (regla
-- validate-same-file). Un CHECK ve todas las filas aunque el owner esté
-- sujeto a la RLS (DX-134).
--
-- `locations`: moneda, zona, formato (G1) y reloj (G1-B).
-- `pending_registrations`: país (ISO, "locationCountryCode"), moneda, zona,
-- formato y reloj. NO la columna legada "locationCountry" (enum
-- `ClinicCountry`): la retira la fase 2 de DX-312 (DX-373).
--
-- Vuelta atrás: `ALTER TABLE … DROP CONSTRAINT` de los nueve CHECK.

SET LOCAL lock_timeout = '5s';

ALTER TABLE "locations"
  ADD CONSTRAINT "locations_currency_not_null" CHECK ("currency" IS NOT NULL) NOT VALID,
  ADD CONSTRAINT "locations_time_zone_not_null" CHECK ("timeZone" IS NOT NULL) NOT VALID,
  ADD CONSTRAINT "locations_locale_not_null" CHECK ("locale" IS NOT NULL) NOT VALID,
  ADD CONSTRAINT "locations_hour_cycle_not_null" CHECK ("hourCycle" IS NOT NULL) NOT VALID;

ALTER TABLE "pending_registrations"
  ADD CONSTRAINT "pending_registrations_location_country_code_not_null"
    CHECK ("locationCountryCode" IS NOT NULL) NOT VALID,
  ADD CONSTRAINT "pending_registrations_location_currency_not_null"
    CHECK ("locationCurrency" IS NOT NULL) NOT VALID,
  ADD CONSTRAINT "pending_registrations_location_time_zone_not_null"
    CHECK ("locationTimeZone" IS NOT NULL) NOT VALID,
  ADD CONSTRAINT "pending_registrations_location_locale_not_null"
    CHECK ("locationLocale" IS NOT NULL) NOT VALID,
  ADD CONSTRAINT "pending_registrations_location_hour_cycle_not_null"
    CHECK ("locationHourCycle" IS NOT NULL) NOT VALID;
