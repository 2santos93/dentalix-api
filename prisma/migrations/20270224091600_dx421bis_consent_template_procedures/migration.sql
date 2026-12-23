-- DX-421-bis: procedimientos del catálogo que espera una plantilla de
-- consentimiento, para avisar (sin bloquear) si el plan elegido no trae
-- ninguno. Una plantilla sin filas no espera nada: no se avisa.
--
-- Aditiva. Vuelta atrás: desplegar la API anterior y DROP TABLE
-- "consent_template_procedures".
SET LOCAL lock_timeout = '5s';

CREATE TABLE "consent_template_procedures" (
    "tenantId" UUID NOT NULL,
    "templateId" UUID NOT NULL,
    "catalogItemId" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "consent_template_procedures_pkey" PRIMARY KEY ("tenantId", "templateId", "catalogItemId"),
    CONSTRAINT "consent_template_procedures_tenantId_fkey"
      FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "consent_template_procedures_template_fkey"
      FOREIGN KEY ("tenantId", "templateId") REFERENCES "consent_templates"("tenantId", "id")
      ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "consent_template_procedures_catalog_item_fkey"
      FOREIGN KEY ("tenantId", "catalogItemId") REFERENCES "dental_catalog_items"("tenantId", "id")
      ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "consent_template_procedures_catalog_item_idx"
  ON "consent_template_procedures"("tenantId", "catalogItemId");

ALTER TABLE "consent_template_procedures" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "consent_template_procedures"
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
ALTER TABLE "consent_template_procedures" FORCE ROW LEVEL SECURITY;
