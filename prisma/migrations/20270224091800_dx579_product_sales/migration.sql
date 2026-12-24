-- DX-579: venta de productos de mostrador.
--
--   inventory_items      "sellable", "salePrice" y su moneda.
--   product_sales        la venta: sede, paciente OPCIONAL, moneda y total. Solo
--                        se anula, una vez y con motivo.
--   product_sale_lines   lo vendido, con el nombre y el precio de ese momento
--                        (solo de inserción).
--   payments             tercer destino, "productSaleId". El abono de una venta
--                        lleva SIEMPRE "patientId" NULL, aunque se vendiera a un
--                        paciente: comprar un cepillo no es abonar una deuda.
--                        El paciente está en product_sales.
--   inventory_movements  "productSaleLineId": la salida y su devolución.
--   patient_ledgers_on_payments  no refresca la cartera de un abono sin
--                        paciente (patient_ledgers_refresh fallaría).
--   dx_patient_merge_tables      la de 20270224090600 + product_sales.
--
-- Sin bloqueo largo: columnas sin DEFAULT volátil y restricciones NOT VALID
-- (las valida 20270224091900). Compatible hacia atrás: la API anterior siempre
-- escribe "patientId" y un plan o un saldo.
--
-- Vuelta atrás: desplegar la API anterior; con ventas registradas las columnas
-- nuevas se quedan (sus abonos no tienen paciente).
SET LOCAL lock_timeout = '5s';

ALTER TABLE "inventory_items"
  ADD COLUMN "sellable" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "salePrice" DECIMAL(14,2),
  ADD COLUMN "salePriceCurrency" TEXT;
ALTER TABLE "inventory_items"
  ADD CONSTRAINT "inventory_items_sale_price_check" CHECK (
    ("salePrice" IS NULL) = ("salePriceCurrency" IS NULL)
    AND ("salePrice" IS NULL OR "salePrice" > 0)
    AND (NOT "sellable" OR "salePrice" IS NOT NULL)
  ) NOT VALID,
  ADD CONSTRAINT "inventory_items_sale_currency_fkey"
    FOREIGN KEY ("salePriceCurrency") REFERENCES "currencies"("code")
    ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;

-- ---------------------------------------------------------------------------
-- product_sales
-- ---------------------------------------------------------------------------
CREATE TABLE "product_sales" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "locationId" UUID NOT NULL,
    "patientId" UUID,
    "currency" TEXT NOT NULL,
    "total" DECIMAL(14,2) NOT NULL,
    "soldById" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "voidedAt" TIMESTAMP(3),
    "voidedById" UUID,
    "voidReason" TEXT,

    CONSTRAINT "product_sales_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "product_sales_tenantId_fkey"
      FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "product_sales_location_fkey"
      FOREIGN KEY ("tenantId", "locationId") REFERENCES "locations"("tenantId", "id")
      ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "product_sales_patient_fkey"
      FOREIGN KEY ("tenantId", "patientId") REFERENCES "patients"("tenantId", "id")
      ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "product_sales_currency_fkey"
      FOREIGN KEY ("currency") REFERENCES "currencies"("code") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "product_sales_soldById_fkey"
      FOREIGN KEY ("soldById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "product_sales_voidedById_fkey"
      FOREIGN KEY ("voidedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "product_sales_total_check" CHECK ("total" > 0),
    CONSTRAINT "product_sales_void_check" CHECK (
      num_nonnulls("voidedAt", "voidedById", "voidReason") IN (0, 3)
    )
);

CREATE UNIQUE INDEX "product_sales_tenant_id_key" ON "product_sales"("tenantId", "id");
CREATE INDEX "product_sales_location_idx" ON "product_sales"("tenantId", "locationId", "createdAt");
CREATE INDEX "product_sales_patient_idx" ON "product_sales"("tenantId", "patientId", "createdAt");
CREATE INDEX "product_sales_currency_idx" ON "product_sales"("currency");
CREATE INDEX "product_sales_sold_by_idx" ON "product_sales"("soldById");
CREATE INDEX "product_sales_voided_by_idx" ON "product_sales"("voidedById");

CREATE FUNCTION public.dx_product_sales_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  mutable text[] := ARRAY['voidedAt', 'voidedById', 'voidReason'];
BEGIN
  -- DX-266: la fusión de pacientes solo reasigna el paciente.
  IF TG_OP = 'UPDATE' AND TG_LEVEL = 'ROW' AND public.dx_patient_merge_active() THEN
    IF public.dx_patient_merge_gate(TG_TABLE_NAME, pg_catalog.to_jsonb(OLD), pg_catalog.to_jsonb(NEW)) THEN
      RETURN NEW;
    END IF;
  END IF;
  IF TG_OP IN ('DELETE', 'TRUNCATE') THEN
    IF EXISTS (
      SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = current_user AND rolsuper
    ) THEN
      RETURN OLD;
    END IF;
    RAISE EXCEPTION 'product_sales: una venta no se borra; se anula (DX-579)'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF OLD."voidedAt" IS NOT NULL OR NEW."voidedAt" IS NULL
     OR (pg_catalog.to_jsonb(NEW) - mutable) IS DISTINCT FROM (pg_catalog.to_jsonb(OLD) - mutable) THEN
    RAISE EXCEPTION 'product_sales: una venta solo se anula, una vez (DX-579)'
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "product_sales_guard"
  BEFORE UPDATE OR DELETE ON "product_sales"
  FOR EACH ROW EXECUTE FUNCTION public.dx_product_sales_guard();
CREATE TRIGGER "product_sales_no_truncate"
  BEFORE TRUNCATE ON "product_sales"
  FOR EACH STATEMENT EXECUTE FUNCTION public.dx_product_sales_guard();

ALTER TABLE "product_sales" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "product_sales"
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
ALTER TABLE "product_sales" FORCE ROW LEVEL SECURITY;

REVOKE DELETE, TRUNCATE ON "product_sales" FROM dentalix_app;

-- ---------------------------------------------------------------------------
-- product_sale_lines
-- ---------------------------------------------------------------------------
CREATE TABLE "product_sale_lines" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "saleId" UUID NOT NULL,
    "position" SMALLINT NOT NULL,
    "itemId" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "unit" TEXT NOT NULL,
    "quantity" DECIMAL(14,3) NOT NULL,
    "unitPrice" DECIMAL(14,2) NOT NULL,
    "amount" DECIMAL(14,2) NOT NULL,

    CONSTRAINT "product_sale_lines_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "product_sale_lines_tenantId_fkey"
      FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "product_sale_lines_sale_fkey"
      FOREIGN KEY ("tenantId", "saleId") REFERENCES "product_sales"("tenantId", "id")
      ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "product_sale_lines_item_fkey"
      FOREIGN KEY ("tenantId", "itemId") REFERENCES "inventory_items"("tenantId", "id")
      ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "product_sale_lines_amount_check" CHECK (
      "quantity" > 0 AND "unitPrice" > 0 AND "amount" = round("quantity" * "unitPrice", 2)
    )
);

CREATE UNIQUE INDEX "product_sale_lines_tenant_id_key" ON "product_sale_lines"("tenantId", "id");
CREATE UNIQUE INDEX "product_sale_lines_position_key"
  ON "product_sale_lines"("tenantId", "saleId", "position");
-- Un artículo, una línea por venta.
CREATE UNIQUE INDEX "product_sale_lines_item_key"
  ON "product_sale_lines"("tenantId", "saleId", "itemId");
CREATE INDEX "product_sale_lines_item_idx" ON "product_sale_lines"("tenantId", "itemId");

CREATE FUNCTION public.dx_product_sale_lines_immutable() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF TG_OP IN ('DELETE', 'TRUNCATE') AND EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = current_user AND rolsuper
  ) THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'product_sale_lines: lo vendido no se modifica ni se borra (DX-579)'
    USING ERRCODE = 'insufficient_privilege';
END;
$$;

CREATE TRIGGER "product_sale_lines_immutable"
  BEFORE UPDATE OR DELETE ON "product_sale_lines"
  FOR EACH ROW EXECUTE FUNCTION public.dx_product_sale_lines_immutable();
CREATE TRIGGER "product_sale_lines_no_truncate"
  BEFORE TRUNCATE ON "product_sale_lines"
  FOR EACH STATEMENT EXECUTE FUNCTION public.dx_product_sale_lines_immutable();

ALTER TABLE "product_sale_lines" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "product_sale_lines"
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
ALTER TABLE "product_sale_lines" FORCE ROW LEVEL SECURITY;

REVOKE UPDATE, DELETE, TRUNCATE ON "product_sale_lines" FROM dentalix_app;

-- ---------------------------------------------------------------------------
-- inventory_movements y payments
-- ---------------------------------------------------------------------------
ALTER TABLE "inventory_movements" ADD COLUMN "productSaleLineId" UUID;
ALTER TABLE "inventory_movements" ADD CONSTRAINT "inventory_movements_sale_line_fkey"
  FOREIGN KEY ("tenantId", "productSaleLineId") REFERENCES "product_sale_lines"("tenantId", "id")
  ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;

ALTER TABLE "payments" ADD COLUMN "productSaleId" UUID;
ALTER TABLE "payments" ALTER COLUMN "patientId" DROP NOT NULL;
ALTER TABLE "payments" ADD CONSTRAINT "payments_product_sale_fkey"
  FOREIGN KEY ("tenantId", "productSaleId") REFERENCES "product_sales"("tenantId", "id")
  ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;

ALTER TABLE "payments" DROP CONSTRAINT "payments_target_check";
ALTER TABLE "payments" ADD CONSTRAINT "payments_target_check" CHECK (
  num_nonnulls("treatmentPlanId", "openingBalanceId", "productSaleId") = 1
  AND ("patientId" IS NULL) = ("productSaleId" IS NOT NULL)
) NOT VALID;

-- El vuelto también vale para una venta (no para un saldo migrado).
ALTER TABLE "payments" DROP CONSTRAINT "payments_tendered_check";
ALTER TABLE "payments" ADD CONSTRAINT "payments_tendered_check" CHECK (
  (
    "tenderedAmount" IS NULL AND "changeRemainder" IS NULL
  )
  OR (
    "tenderedAmount" > 0 AND "method" = 'CASH' AND "splitId" IS NULL
    AND "openingBalanceId" IS NULL
    AND ("changeRemainder" IS NULL OR "changeRemainder" > 0)
  )
) NOT VALID;

-- ---------------------------------------------------------------------------
-- Cartera: el cuerpo de 20270224091400 sin los abonos sin paciente
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.patient_ledgers_on_payments()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
DECLARE
  ts uuid[];
  ps uuid[];
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT pg_catalog.array_agg(n."tenantId"), pg_catalog.array_agg(n."patientId")
      INTO ts, ps FROM new_rows n WHERE n."patientId" IS NOT NULL;
  ELSIF TG_OP = 'DELETE' THEN
    SELECT pg_catalog.array_agg(o."tenantId"), pg_catalog.array_agg(o."patientId")
      INTO ts, ps FROM old_rows o WHERE o."patientId" IS NOT NULL;
  ELSE
    SELECT pg_catalog.array_agg(k."tenantId"), pg_catalog.array_agg(k."patientId")
      INTO ts, ps
      FROM (SELECT DISTINCT d."tenantId", d."patientId"
              FROM ((SELECT n."id", n."tenantId", n."patientId", n."treatmentPlanId", n."openingBalanceId", n."amount", n."currency", n."deletedAt", n."locationId", n."paidAt", n."exchangeRateCurrency", n."exchangeRateFrom", n."exchangeRateTo", n."exchangeRateSource", n."exchangeRateDate" FROM new_rows n
                      EXCEPT
                      SELECT o."id", o."tenantId", o."patientId", o."treatmentPlanId", o."openingBalanceId", o."amount", o."currency", o."deletedAt", o."locationId", o."paidAt", o."exchangeRateCurrency", o."exchangeRateFrom", o."exchangeRateTo", o."exchangeRateSource", o."exchangeRateDate" FROM old_rows o)
                     UNION ALL
                     (SELECT o."id", o."tenantId", o."patientId", o."treatmentPlanId", o."openingBalanceId", o."amount", o."currency", o."deletedAt", o."locationId", o."paidAt", o."exchangeRateCurrency", o."exchangeRateFrom", o."exchangeRateTo", o."exchangeRateSource", o."exchangeRateDate" FROM old_rows o
                      EXCEPT
                      SELECT n."id", n."tenantId", n."patientId", n."treatmentPlanId", n."openingBalanceId", n."amount", n."currency", n."deletedAt", n."locationId", n."paidAt", n."exchangeRateCurrency", n."exchangeRateFrom", n."exchangeRateTo", n."exchangeRateSource", n."exchangeRateDate" FROM new_rows n)) d
             WHERE d."patientId" IS NOT NULL) k;
  END IF;
  PERFORM public."patient_ledgers_refresh"(ts, ps);
  RETURN NULL;
END;
$$;

-- ---------------------------------------------------------------------------
-- Fusión de pacientes (DX-266)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.dx_patient_merge_tables()
RETURNS text[]
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT ARRAY[
    'anesthesia_administrations.patientId',
    'appointment_plan_items.patientId',
    'appointment_reserved_overrides.patientId',
    'appointment_status_reversals.patientId',
    'appointment_waitlist.patientId',
    'appointments.patientId',
    'cancellation_fees.patientId',
    'clinical_entries.patientId',
    'clinical_entry_addenda.patientId',
    'clinical_entry_diagnoses.patientId',
    'clinical_record_copies.patientId',
    'closing_queue_dismissals.patientId',
    'collection_notes.patientId',
    'data_processing_consents.patientId',
    'dental_lab_orders.patientId',
    'external_order_copy_links.patientId',
    'external_orders.patientId',
    'leads.patientId',
    'medical_history_reviews.patientId',
    'medical_history_submissions.patientId',
    'medical_history_versions.patientId',
    'online_booking_requests.patientId',
    'online_booking_verifications.patientId',
    'opening_balances.patientId',
    'ortho_cases.patientId',
    'ortho_visits.patientId',
    'patient_access_links.patientId',
    'patient_agreements.patientId',
    'patient_certificate_copy_links.patientId',
    'patient_certificates.patientId',
    'patient_consent_countersignatures.patientId',
    'patient_consents.patientId',
    'patient_coverages.patientId',
    'patient_credit_entries.patientId',
    'patient_credit_refunds.patientId',
    'patient_credit_transfers.patientId',
    'patient_dentition_events.patientId',
    'patient_documents.patientId',
    'patient_implants.patientId',
    'patient_majority_reviews.patientId',
    'patient_photo_series.patientId',
    'patient_recalls.patientId',
    'patient_responsible_parties.patientId',
    'patient_responsible_parties.responsiblePatientId',
    'patient_retention_actions.patientId',
    'payment_links.patientId',
    'payment_plans.patientId',
    'payment_promises.patientId',
    'payment_reports.patientId',
    'payments.patientId',
    'perio_exams.patientId',
    'post_op_checks.patientId',
    'post_op_instruction_deliveries.patientId',
    'prescription_copy_links.patientId',
    'prescriptions.patientId',
    'product_sales.patientId',
    'quote_follow_up_messages.patientId',
    'recall_booking_links.patientId',
    'recall_contacts.patientId',
    'recall_due_history.patientId',
    'recall_notices.patientId',
    'reminder_opt_out_links.patientId',
    'reminder_opt_out_match_warnings.patientId',
    'satisfaction_survey_dispatches.patientId',
    'satisfaction_survey_responses.patientId',
    'sedation_records.patientId',
    'signature_requests.patientId',
    'signed_consent_pdf_links.patientId',
    'signed_consent_pdfs.patientId',
    'staff_tasks.patientId',
    'sterilization_package_uses.patientId',
    'tooth_records.patientId',
    'treatment_plan_acceptances.patientId',
    'treatment_plan_items.patientId',
    'treatment_plan_repricings.patientId',
    'treatment_plans.patientId',
    'waitlist_offers.patientId'
  ]::text[]
$$;
