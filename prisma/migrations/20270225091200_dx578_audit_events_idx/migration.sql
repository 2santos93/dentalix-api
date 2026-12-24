-- DX-578: índices parciales de audit_events para API_KEY y WEBHOOK_ENDPOINT
-- (DX-102 exige uno por valor). Plantilla en caliente de DX-148 (ON ONLY +
-- ATTACH), como 20270221140100. Aditiva e idempotente; si falla por
-- lock_timeout: `npx prisma migrate resolve --rolled-back
-- 20270225091200_dx578_audit_events_idx` y repetir `migrate deploy`.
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
      replace('audit_events_resource_api_key_idx', 'audit_events', part::text),
      part, 'API_KEY');
  END LOOP;
END $$;

CREATE INDEX IF NOT EXISTS "audit_events_resource_api_key_idx"
  ON ONLY "audit_events" ("tenantId", "occurredAt" DESC, "id" DESC)
  WHERE "resourceType" = 'API_KEY';

DO $$
DECLARE
  part regclass;
BEGIN
  FOR part IN SELECT inhrelid::regclass FROM pg_inherits
               WHERE inhparent = 'public.audit_events'::regclass LOOP
    EXECUTE format('ALTER INDEX %I ATTACH PARTITION %I',
      'audit_events_resource_api_key_idx',
      replace('audit_events_resource_api_key_idx', 'audit_events', part::text));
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
      replace('audit_events_resource_webhook_endpoint_idx', 'audit_events', part::text),
      part, 'WEBHOOK_ENDPOINT');
  END LOOP;
END $$;

CREATE INDEX IF NOT EXISTS "audit_events_resource_webhook_endpoint_idx"
  ON ONLY "audit_events" ("tenantId", "occurredAt" DESC, "id" DESC)
  WHERE "resourceType" = 'WEBHOOK_ENDPOINT';

DO $$
DECLARE
  part regclass;
BEGIN
  FOR part IN SELECT inhrelid::regclass FROM pg_inherits
               WHERE inhparent = 'public.audit_events'::regclass LOOP
    EXECUTE format('ALTER INDEX %I ATTACH PARTITION %I',
      'audit_events_resource_webhook_endpoint_idx',
      replace('audit_events_resource_webhook_endpoint_idx', 'audit_events', part::text));
  END LOOP;
END $$;
