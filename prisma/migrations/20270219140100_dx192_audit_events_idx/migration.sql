-- DX-192: índices parciales de audit_events para STERILIZER y
-- STERILIZATION_LOAD.
--
-- DX-102 (audit_events particionada) exige un índice parcial
-- "audit_events_resource_<valor>_idx" por cada valor de "AuditResourceType".
-- Va en su PROPIA migración: los valores se añadieron en
-- 20270219140000_dx192_audit_enum y Postgres no deja usar un valor de enum
-- nuevo en la misma transacción que lo crea.
--
-- DX-148 («Migraciones en caliente», README): CREATE INDEX CONCURRENTLY no
-- se admite en una tabla particionada y el índice recursivo sobre el padre
-- bloquea todos los INSERT de auditoría. Plantilla ON ONLY + ATTACH (la de
-- 20270218090100_dx201_audit_events_idx): primero el índice de cada
-- partición (la del mes en curso y la DEFAULT, las que reciben INSERT, al
-- final), luego el del padre ON ONLY y el ATTACH de cada partición; el padre
-- queda válido al adjuntar la última. Las particiones que se creen después
-- heredan el índice.
--
-- lock_timeout 5 s: acota la ESPERA del bloqueo. Si falla: `npx prisma migrate
-- resolve --rolled-back 20270219140100_dx192_audit_events_idx` y repetir
-- `migrate deploy`.
--
-- Aditiva. IF NOT EXISTS: idempotente.
-- Vuelta atrás: DROP INDEX "audit_events_resource_sterilizer_idx";
--   DROP INDEX "audit_events_resource_sterilization_load_idx".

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
      replace('audit_events_resource_sterilizer_idx', 'audit_events', part::text),
      part, 'STERILIZER');
  END LOOP;
END $$;

CREATE INDEX IF NOT EXISTS "audit_events_resource_sterilizer_idx"
  ON ONLY "audit_events" ("tenantId", "occurredAt" DESC, "id" DESC)
  WHERE "resourceType" = 'STERILIZER';

DO $$
DECLARE
  part regclass;
BEGIN
  FOR part IN SELECT inhrelid::regclass FROM pg_inherits
               WHERE inhparent = 'public.audit_events'::regclass LOOP
    EXECUTE format('ALTER INDEX %I ATTACH PARTITION %I',
      'audit_events_resource_sterilizer_idx',
      replace('audit_events_resource_sterilizer_idx', 'audit_events', part::text));
  END LOOP;
END $$;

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
      replace('audit_events_resource_sterilization_load_idx', 'audit_events', part::text),
      part, 'STERILIZATION_LOAD');
  END LOOP;
END $$;

CREATE INDEX IF NOT EXISTS "audit_events_resource_sterilization_load_idx"
  ON ONLY "audit_events" ("tenantId", "occurredAt" DESC, "id" DESC)
  WHERE "resourceType" = 'STERILIZATION_LOAD';

DO $$
DECLARE
  part regclass;
BEGIN
  FOR part IN SELECT inhrelid::regclass FROM pg_inherits
               WHERE inhparent = 'public.audit_events'::regclass LOOP
    EXECUTE format('ALTER INDEX %I ATTACH PARTITION %I',
      'audit_events_resource_sterilization_load_idx',
      replace('audit_events_resource_sterilization_load_idx', 'audit_events', part::text));
  END LOOP;
END $$;
