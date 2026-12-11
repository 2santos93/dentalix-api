-- DX-373 (fase 2 de DX-312 «fuera ClinicCountry», absorbe DX-364 = fase 2 de
-- DX-324): fuera el último resto del país anterior a DX-312 en el esquema.
--
--   - Triggers `locations_country_code` y
--     `pending_registrations_location_country_code`, y sus funciones
--     `dx_location_country_code_sync()` y
--     `dx_pending_registration_country_code_sync()`: mantenían las columnas
--     enum para las réplicas anteriores a DX-312, que ya no existen. Con ellas
--     se va `dx_legacy_clinic_country(text)`, la proyección ISO → CO/ES que
--     solo usaban esos triggers (y la receta única, que ya no la escribe).
--     Sus grants se van con ellas.
--   - Columnas `locations.country`, `pending_registrations."locationCountry"`
--     y `payers.country` (enum, @ignore en el cliente): ningún índice, CHECK,
--     vista ni función las nombra tras los DROP de arriba. El país de la sede
--     y del registro es solo "countryCode" / "locationCountryCode" (FK a
--     `countries`); el pagador no tiene país desde DX-326.
--   - `ALTER TYPE "ClinicCountry" RENAME TO "LegacyPrescriptionCountry"`: solo
--     cambia el catálogo (sin reescribir `prescriptions`). Lo sigue usando
--     `prescriptions.country`, la plantilla de las recetas legadas, que entra
--     en su hash v1/v2; los CHECK prescriptions_legacy_country_present_check y
--     prescriptions_legacy_country_fields_check siguen igual.
--   - `prescription_items."quantityInWords"` admite NULL: la receta única solo
--     guarda las letras si las imprime (su `printQuantityInWords`). El hash v3
--     ya sellaba `null` con el ajuste apagado, así que ningún hash cambia. Las
--     legadas las tienen todas (las escribió siempre la API anterior).
--
-- Condiciones previas: 0 réplicas ni workers anteriores a DX-312, DX-324 y
-- DX-326 (sus clientes Prisma leen `country` / `quantityInWords` no nulos y
-- escriben las columnas enum); DX-351 publicado (borra
-- dx_g1_backfill_location_regional, que leía `locations.country`), y 0
-- registros pendientes vivos sin "locationCountryCode".
--
-- Bloqueos: DROP TRIGGER / DROP COLUMN / DROP NOT NULL son de catálogo, con
-- ACCESS EXCLUSIVE un instante en `locations`, `pending_registrations`,
-- `payers` y `prescription_items`; lock_timeout para fallar limpio y repetir
-- el deploy. Todo en una transacción (a mano: psql -1).
--
-- Vuelta atrás: no hay. Las columnas solo servían a réplicas que ya no
-- existen y su valor se deduce de "countryCode" (CO/ES o NULL). Rehacerlas
-- exigiría volver a crear el enum, las columnas y los triggers de
-- 20261031120000_dx312_location_country_code. No se vuelve a una API
-- anterior a DX-373 sobre esta base: su cliente Prisma declara `ClinicCountry`
-- y las columnas borradas.

SET LOCAL lock_timeout = '5s';

DROP TRIGGER "locations_country_code" ON "locations";
DROP TRIGGER "pending_registrations_location_country_code" ON "pending_registrations";

DROP FUNCTION public.dx_location_country_code_sync();
DROP FUNCTION public.dx_pending_registration_country_code_sync();
DROP FUNCTION public.dx_legacy_clinic_country(text);

ALTER TABLE "locations" DROP COLUMN "country";
ALTER TABLE "pending_registrations" DROP COLUMN "locationCountry";
ALTER TABLE "payers" DROP COLUMN "country";

ALTER TYPE "ClinicCountry" RENAME TO "LegacyPrescriptionCountry";

ALTER TABLE "prescription_items" ALTER COLUMN "quantityInWords" DROP NOT NULL;
