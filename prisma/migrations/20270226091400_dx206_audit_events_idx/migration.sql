-- DX-206: índices parciales de audit_events para MEMBERSHIP_PLAN y PATIENT_MEMBERSHIP
-- (DX-102 exige uno por valor). Plantilla en caliente de DX-148 (ON ONLY +
-- ATTACH), como 20270221140100. Aditiva e idempotente; si falla por
-- lock_timeout: `npx prisma migrate resolve --rolled-back
-- 20270226091400_dx206_audit_events_idx` y repetir `migrate deploy`.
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
      replace('audit_events_resource_membership_plan_idx', 'audit_events', part::text),
      part, 'MEMBERSHIP_PLAN');
  END LOOP;
END $$;

CREATE INDEX IF NOT EXISTS "audit_events_resource_membership_plan_idx"
  ON ONLY "audit_events" ("tenantId", "occurredAt" DESC, "id" DESC)
  WHERE "resourceType" = 'MEMBERSHIP_PLAN';

DO $$
DECLARE
  part regclass;
BEGIN
  FOR part IN SELECT inhrelid::regclass FROM pg_inherits
               WHERE inhparent = 'public.audit_events'::regclass LOOP
    EXECUTE format('ALTER INDEX %I ATTACH PARTITION %I',
      'audit_events_resource_membership_plan_idx',
      replace('audit_events_resource_membership_plan_idx', 'audit_events', part::text));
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
      replace('audit_events_resource_patient_membership_idx', 'audit_events', part::text),
      part, 'PATIENT_MEMBERSHIP');
  END LOOP;
END $$;

CREATE INDEX IF NOT EXISTS "audit_events_resource_patient_membership_idx"
  ON ONLY "audit_events" ("tenantId", "occurredAt" DESC, "id" DESC)
  WHERE "resourceType" = 'PATIENT_MEMBERSHIP';

DO $$
DECLARE
  part regclass;
BEGIN
  FOR part IN SELECT inhrelid::regclass FROM pg_inherits
               WHERE inhparent = 'public.audit_events'::regclass LOOP
    EXECUTE format('ALTER INDEX %I ATTACH PARTITION %I',
      'audit_events_resource_patient_membership_idx',
      replace('audit_events_resource_patient_membership_idx', 'audit_events', part::text));
  END LOOP;
END $$;
