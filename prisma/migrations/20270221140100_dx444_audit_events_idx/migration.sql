-- DX-444: índice parcial de audit_events para PATIENT_PHOTO_SERIES (DX-102
-- exige uno por cada valor de "AuditResourceType"). En su PROPIA migración:
-- Postgres no deja usar un valor de enum nuevo en la transacción que lo crea.
--
-- DX-148 («Migraciones en caliente», README): plantilla ON ONLY + ATTACH (la
-- de 20270219140100_dx192_audit_events_idx). lock_timeout 5 s acota la ESPERA
-- del bloqueo; si falla: `npx prisma migrate resolve --rolled-back
-- 20270221140100_dx444_audit_events_idx` y repetir `migrate deploy`.
--
-- Aditiva e idempotente. Vuelta atrás:
--   DROP INDEX "audit_events_resource_patient_photo_series_idx".

SET LOCAL lock_timeout = '5s';

DO $$
DECLARE
  part regclass;
BEGIN
  FOR part IN
    SELECT i.inhrelid::regclass FROM pg_inherits i
      JOIN pg_class c ON c.oid = i.inhrelid
     WHERE i.inhparent = 'public.audit_events'::regclass
     ORDER BY (c.relname = 'audit_events_default'
               OR c.relname >= 'audit_events_p' || to_char(now() AT TIME ZONE 'UTC', 'YYYYMM')),
              c.relname
  LOOP
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I ON %s ("tenantId", "occurredAt" DESC, "id" DESC) WHERE "resourceType" = %L',
      replace('audit_events_resource_patient_photo_series_idx', 'audit_events', part::text),
      part, 'PATIENT_PHOTO_SERIES');
  END LOOP;
END $$;

CREATE INDEX IF NOT EXISTS "audit_events_resource_patient_photo_series_idx"
  ON ONLY "audit_events" ("tenantId", "occurredAt" DESC, "id" DESC)
  WHERE "resourceType" = 'PATIENT_PHOTO_SERIES';

DO $$
DECLARE
  part regclass;
BEGIN
  FOR part IN SELECT inhrelid::regclass FROM pg_inherits
               WHERE inhparent = 'public.audit_events'::regclass LOOP
    EXECUTE format('ALTER INDEX %I ATTACH PARTITION %I',
      'audit_events_resource_patient_photo_series_idx',
      replace('audit_events_resource_patient_photo_series_idx', 'audit_events', part::text));
  END LOOP;
END $$;
