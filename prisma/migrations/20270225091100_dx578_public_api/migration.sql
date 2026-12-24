-- DX-578: API pública por clínica.
--
--   api_keys            clave de lectura: hash SHA-256 (nunca la clave),
--                       prefijo visible, alcances, caducidad y revocación.
--   api_key_locations   sedes de una clave que no vale para todas.
--   webhook_endpoints   destino de avisos, con su secreto CIFRADO.
--   webhook_deliveries  un aviso para un destino y su último resultado.
--   dx_webhooks_*       disparadores de appointments y payments: crean el
--                       aviso y su trabajo EN la transacción que escribe.
--
-- Por qué disparadores: las citas se escriben desde una decena de
-- repositorios; una llamada por sitio acabaría faltando en alguno. Van POR
-- SENTENCIA (tablas de transición), así que una escritura masiva cuesta una
-- consulta. Corren con la RLS de quien escribe: sin clínica en el contexto
-- (migraciones, mantenimiento) no ven destinos y no hacen nada.
--
-- Un aviso lleva SOLO ids: nada del paciente ni importes.
--
-- Aditiva. Vuelta atrás: DROP de los cuatro disparadores; las tablas pueden
-- quedarse.
SET LOCAL lock_timeout = '5s';

CREATE TABLE "api_keys" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "prefix" TEXT NOT NULL,
    "keyHash" TEXT NOT NULL,
    "scopes" TEXT[] NOT NULL,
    "allLocations" BOOLEAN NOT NULL,
    "expiresAt" TIMESTAMP(3),
    "lastUsedAt" TIMESTAMP(3),
    "createdById" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "revokedAt" TIMESTAMP(3),
    "revokedById" UUID,

    CONSTRAINT "api_keys_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "api_keys_tenantId_fkey"
      FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "api_keys_createdById_fkey"
      FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "api_keys_revokedById_fkey"
      FOREIGN KEY ("revokedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "api_keys_name_check" CHECK (length(btrim("name")) BETWEEN 1 AND 80),
    CONSTRAINT "api_keys_hash_check" CHECK ("keyHash" ~ '^[0-9a-f]{64}$'),
    CONSTRAINT "api_keys_scopes_check" CHECK (
      cardinality("scopes") > 0
      AND "scopes" <@ ARRAY['appointments:read', 'availability:read', 'patients:read', 'payments:read']
    ),
    CONSTRAINT "api_keys_revoked_check" CHECK (("revokedAt" IS NULL) = ("revokedById" IS NULL))
);
CREATE UNIQUE INDEX "api_keys_tenant_id_key" ON "api_keys"("tenantId", "id");
CREATE UNIQUE INDEX "api_keys_tenant_hash_key" ON "api_keys"("tenantId", "keyHash");
CREATE INDEX "api_keys_created_by_idx" ON "api_keys"("createdById");
CREATE INDEX "api_keys_revoked_by_idx" ON "api_keys"("revokedById");

CREATE TABLE "api_key_locations" (
    "tenantId" UUID NOT NULL,
    "apiKeyId" UUID NOT NULL,
    "locationId" UUID NOT NULL,

    CONSTRAINT "api_key_locations_pkey" PRIMARY KEY ("tenantId", "apiKeyId", "locationId"),
    CONSTRAINT "api_key_locations_tenantId_fkey"
      FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "api_key_locations_key_fkey"
      FOREIGN KEY ("tenantId", "apiKeyId") REFERENCES "api_keys"("tenantId", "id")
      ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "api_key_locations_location_fkey"
      FOREIGN KEY ("tenantId", "locationId") REFERENCES "locations"("tenantId", "id")
      ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX "api_key_locations_location_idx" ON "api_key_locations"("tenantId", "locationId");

CREATE TABLE "webhook_endpoints" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "url" TEXT NOT NULL,
    "events" TEXT[] NOT NULL,
    "secretCipher" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdById" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "deletedAt" TIMESTAMP(3),

    CONSTRAINT "webhook_endpoints_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "webhook_endpoints_tenantId_fkey"
      FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "webhook_endpoints_createdById_fkey"
      FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "webhook_endpoints_name_check" CHECK (length(btrim("name")) BETWEEN 1 AND 80),
    CONSTRAINT "webhook_endpoints_url_check" CHECK ("url" LIKE 'https://%' AND length("url") <= 500),
    CONSTRAINT "webhook_endpoints_events_check" CHECK (
      cardinality("events") > 0
      AND "events" <@ ARRAY['appointment.created', 'appointment.updated', 'appointment.cancelled',
                            'payment.created', 'payment.voided']
    )
);
CREATE UNIQUE INDEX "webhook_endpoints_tenant_id_key" ON "webhook_endpoints"("tenantId", "id");
CREATE INDEX "webhook_endpoints_created_by_idx" ON "webhook_endpoints"("createdById");

CREATE TYPE "WebhookDeliveryState" AS ENUM ('PENDING', 'DELIVERED', 'FAILED');

CREATE TABLE "webhook_deliveries" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenantId" UUID NOT NULL,
    "endpointId" UUID NOT NULL,
    "eventType" TEXT NOT NULL,
    "resourceId" UUID NOT NULL,
    "locationId" UUID NOT NULL,
    "occurredAt" TIMESTAMP(3) NOT NULL DEFAULT timezone('utc', now()),
    "state" "WebhookDeliveryState" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lastAttemptAt" TIMESTAMP(3),
    "responseStatus" SMALLINT,
    "durationMs" INTEGER,
    "errorCode" TEXT,

    CONSTRAINT "webhook_deliveries_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "webhook_deliveries_tenantId_fkey"
      FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "webhook_deliveries_endpoint_fkey"
      FOREIGN KEY ("tenantId", "endpointId") REFERENCES "webhook_endpoints"("tenantId", "id")
      ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "webhook_deliveries_location_fkey"
      FOREIGN KEY ("tenantId", "locationId") REFERENCES "locations"("tenantId", "id")
      ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "webhook_deliveries_attempts_check" CHECK ("attempts" >= 0),
    CONSTRAINT "webhook_deliveries_error_check" CHECK ("errorCode" IS NULL OR length("errorCode") <= 60)
);
CREATE INDEX "webhook_deliveries_endpoint_idx"
  ON "webhook_deliveries"("tenantId", "endpointId", "occurredAt" DESC, "id" DESC);
CREATE INDEX "webhook_deliveries_location_idx" ON "webhook_deliveries"("tenantId", "locationId");

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['api_keys', 'api_key_locations', 'webhook_endpoints', 'webhook_deliveries'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I
         USING ("tenantId" = NULLIF(current_setting(''app.current_tenant'', true), '''')::uuid)
         WITH CHECK ("tenantId" = NULLIF(current_setting(''app.current_tenant'', true), '''')::uuid)', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- Avisos
-- ---------------------------------------------------------------------------
-- Crea los avisos de unos recursos y encola su entrega (mismos nombre, clave
-- e intentos que usa la API en `webhook-jobs.ts`).
CREATE FUNCTION public.dx_webhooks_enqueue(
  tenants uuid[], events text[], resources uuid[], locations uuid[]
) RETURNS void
LANGUAGE sql
SET search_path = pg_catalog, pg_temp
AS $$
  WITH created AS (
    INSERT INTO public.webhook_deliveries ("tenantId", "endpointId", "eventType", "resourceId", "locationId")
    SELECT e."tenantId", e."id", c.event, c.resource, c.location
      FROM unnest(tenants, events, resources, locations) AS c(tenant, event, resource, location)
      JOIN public.webhook_endpoints e
        ON e."tenantId" = c.tenant AND e."active" AND e."deletedAt" IS NULL
       AND e."events" @> ARRAY[c.event]
    RETURNING "id", "tenantId"
  )
  INSERT INTO public.jobs ("name", "tenantId", "payload", "maxAttempts", "idempotencyKey")
  SELECT 'public-api.deliver-webhook', "tenantId",
         jsonb_build_object('deliveryId', "id"), 8, 'webhook:' || "id"
    FROM created;
$$;

CREATE FUNCTION public.dx_webhooks_on_appointments() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  -- Casi ninguna clínica tiene destinos: salida inmediata.
  IF NOT EXISTS (SELECT 1 FROM public.webhook_endpoints WHERE "active" AND "deletedAt" IS NULL) THEN
    RETURN NULL;
  END IF;
  IF TG_OP = 'INSERT' THEN
    -- Las citas importadas de otro sistema no son citas nuevas.
    PERFORM public.dx_webhooks_enqueue(
        array_agg(n."tenantId"), array_agg('appointment.created'::text),
        array_agg(n."id"), array_agg(n."locationId"))
      FROM new_rows n WHERE n."import_batch_id" IS NULL
      HAVING count(*) > 0;
  ELSE
    PERFORM public.dx_webhooks_enqueue(
        array_agg(c.tenant), array_agg(c.event), array_agg(c.id), array_agg(c.location))
      FROM (
        SELECT n."tenantId" AS tenant, n."id" AS id, n."locationId" AS location,
          CASE
            WHEN (n."status" = 'CANCELLED' AND o."status" <> 'CANCELLED')
              OR (n."deletedAt" IS NOT NULL AND o."deletedAt" IS NULL)
              THEN 'appointment.cancelled'
            WHEN n."deletedAt" IS NULL
             AND (n."start", n."end", n."providerId", n."locationId", n."chairId", n."appointmentTypeId", n."status")
                 IS DISTINCT FROM
                 (o."start", o."end", o."providerId", o."locationId", o."chairId", o."appointmentTypeId", o."status")
              THEN 'appointment.updated'
          END AS event
          FROM new_rows n JOIN old_rows o ON o."id" = n."id"
      ) c
      WHERE c.event IS NOT NULL
      HAVING count(*) > 0;
  END IF;
  RETURN NULL;
END;
$$;

CREATE FUNCTION public.dx_webhooks_on_payments() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.webhook_endpoints WHERE "active" AND "deletedAt" IS NULL) THEN
    RETURN NULL;
  END IF;
  IF TG_OP = 'INSERT' THEN
    PERFORM public.dx_webhooks_enqueue(
        array_agg(n."tenantId"), array_agg('payment.created'::text),
        array_agg(n."id"), array_agg(n."locationId"))
      FROM new_rows n
      HAVING count(*) > 0;
  ELSE
    PERFORM public.dx_webhooks_enqueue(
        array_agg(n."tenantId"), array_agg('payment.voided'::text),
        array_agg(n."id"), array_agg(n."locationId"))
      FROM new_rows n JOIN old_rows o ON o."id" = n."id"
      WHERE n."deletedAt" IS NOT NULL AND o."deletedAt" IS NULL
      HAVING count(*) > 0;
  END IF;
  RETURN NULL;
END;
$$;

CREATE TRIGGER "appointments_webhooks_insert"
  AFTER INSERT ON "appointments" REFERENCING NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION public.dx_webhooks_on_appointments();
CREATE TRIGGER "appointments_webhooks_update"
  AFTER UPDATE ON "appointments" REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION public.dx_webhooks_on_appointments();
CREATE TRIGGER "payments_webhooks_insert"
  AFTER INSERT ON "payments" REFERENCING NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION public.dx_webhooks_on_payments();
CREATE TRIGGER "payments_webhooks_update"
  AFTER UPDATE ON "payments" REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION public.dx_webhooks_on_payments();
