-- DX-557: lo que la clínica invierte cada mes en cada fuente de captación.
--
--   acquisition_spends   una fila por fuente, mes y sede ("locationId" NULL =
--                        toda la clínica). Se edita en su sitio; importe 0 = sin
--                        inversión. La aplicación no la borra.
--
-- Aditiva. Vuelta atrás: desplegar la API anterior y DROP TABLE
-- "acquisition_spends".
SET LOCAL lock_timeout = '5s';

CREATE TABLE "acquisition_spends" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenantId" UUID NOT NULL,
    "sourceId" UUID NOT NULL,
    "locationId" UUID,
    -- El primer día del mes.
    "month" DATE NOT NULL,
    "amount" DECIMAL(14,2) NOT NULL,
    "currency" TEXT NOT NULL,
    -- Punteros suaves a users, como payments."createdById".
    "createdById" UUID NOT NULL,
    "updatedById" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "acquisition_spends_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "acquisition_spends_tenantId_fkey"
      FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "acquisition_spends_source_fkey"
      FOREIGN KEY ("tenantId", "sourceId") REFERENCES "patient_sources"("tenantId", "id")
      ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "acquisition_spends_location_fkey"
      FOREIGN KEY ("tenantId", "locationId") REFERENCES "locations"("tenantId", "id")
      ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "acquisition_spends_currency_fkey"
      FOREIGN KEY ("currency") REFERENCES "currencies"("code") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "acquisition_spends_amount_check" CHECK ("amount" >= 0),
    CONSTRAINT "acquisition_spends_month_check" CHECK (extract(day FROM "month") = 1)
);

-- NULLS NOT DISTINCT: tampoco dos filas de «toda la clínica».
CREATE UNIQUE INDEX "acquisition_spends_source_month_key"
  ON "acquisition_spends"("tenantId", "sourceId", "month", "locationId") NULLS NOT DISTINCT;
CREATE INDEX "acquisition_spends_month_idx" ON "acquisition_spends"("tenantId", "month");
CREATE INDEX "acquisition_spends_location_idx" ON "acquisition_spends"("tenantId", "locationId");
CREATE INDEX "acquisition_spends_currency_idx" ON "acquisition_spends"("currency");

ALTER TABLE "acquisition_spends" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "acquisition_spends"
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
ALTER TABLE "acquisition_spends" FORCE ROW LEVEL SECURITY;

REVOKE DELETE, TRUNCATE ON "acquisition_spends" FROM dentalix_app;
