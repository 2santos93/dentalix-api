-- DX-206: planes de la clínica para pacientes (socios).
--
--   membership_plans           lo que ofrece la clínica: cuota, periodicidad,
--                              permanencia, % general y días de gracia.
--   membership_plan_benefits   prestaciones incluidas y cantidad por año.
--   patient_memberships        el alta de un paciente, con las condiciones
--                              CONGELADAS: editar el plan no cambia lo ya
--                              contratado. Solo cambian la baja y la próxima
--                              cuota.
--   patient_membership_benefits  las prestaciones congeladas (solo inserción).
--   membership_charges         qué ítem del plan de tratamiento es cada cuota.
--                              Único por (alta, tipo, n.º): generarlas dos
--                              veces no cobra dos veces.
--   treatment_plan_items       "membershipId" y "membershipYear": con qué alta
--                              se preció y, si gastó una prestación incluida,
--                              de qué año de socio.
--   dx_membership_benefit_quota()  el cupo, con el alta bloqueada: dos
--                              presupuestos a la vez no gastan la misma.
--   dx_patient_merge_tables    la de 20270224091800 + patient_memberships.
--
-- Un paciente tiene un alta viva; lo impone la API con el paciente bloqueado y
-- no un índice: al fusionar dos socios quedan dos y no se pierde ninguna.
--
-- Sin bloqueo largo: columnas sin DEFAULT y restricciones NOT VALID (las
-- valida 20270226091200). Compatible hacia atrás: la API anterior no las usa.
--
-- Vuelta atrás: desplegar la API anterior. Con socios dados de alta, las tablas
-- se quedan (sus cuotas son ítems normales y se siguen cobrando).
SET LOCAL lock_timeout = '5s';

CREATE TYPE "MembershipInterval" AS ENUM ('MONTHLY', 'YEARLY');
CREATE TYPE "MembershipChargeKind" AS ENUM ('SIGNUP', 'FEE');

-- ---------------------------------------------------------------------------
-- Planes
-- ---------------------------------------------------------------------------
CREATE TABLE "membership_plans" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "currency" TEXT NOT NULL,
    "interval" "MembershipInterval" NOT NULL,
    "fee" DECIMAL(12,2) NOT NULL,
    "signupFee" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "minimumTermMonths" SMALLINT NOT NULL DEFAULT 0,
    "discountPercent" DECIMAL(5,2) NOT NULL DEFAULT 0,
    -- Días completos tras el vencimiento antes de contar como en mora.
    "graceDays" SMALLINT NOT NULL DEFAULT 5,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdById" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "membership_plans_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "membership_plans_tenantId_fkey"
      FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "membership_plans_currency_fkey"
      FOREIGN KEY ("currency") REFERENCES "currencies"("code") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "membership_plans_createdById_fkey"
      FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "membership_plans_values_check" CHECK (
      char_length(btrim("name")) BETWEEN 1 AND 80
      AND "fee" > 0 AND "signupFee" >= 0
      AND "minimumTermMonths" BETWEEN 0 AND 60
      AND "discountPercent" BETWEEN 0 AND 100
      AND "graceDays" BETWEEN 0 AND 90
    )
);
CREATE UNIQUE INDEX "membership_plans_tenant_id_key" ON "membership_plans"("tenantId", "id");
CREATE UNIQUE INDEX "membership_plans_tenant_name_key" ON "membership_plans"("tenantId", lower("name"));
CREATE INDEX "membership_plans_currency_idx" ON "membership_plans"("currency");
CREATE INDEX "membership_plans_created_by_idx" ON "membership_plans"("createdById");
ALTER TABLE "membership_plans" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "membership_plans"
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
ALTER TABLE "membership_plans" FORCE ROW LEVEL SECURITY;

-- Un plan se retira con "active"; no se borra.
REVOKE DELETE, TRUNCATE ON "membership_plans" FROM dentalix_app;

CREATE TABLE "membership_plan_benefits" (
    "tenantId" UUID NOT NULL,
    "planId" UUID NOT NULL,
    "catalogItemId" UUID NOT NULL,
    "quantityPerYear" SMALLINT NOT NULL,

    CONSTRAINT "membership_plan_benefits_pkey" PRIMARY KEY ("tenantId", "planId", "catalogItemId"),
    CONSTRAINT "membership_plan_benefits_tenantId_fkey"
      FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "membership_plan_benefits_plan_fkey"
      FOREIGN KEY ("tenantId", "planId") REFERENCES "membership_plans"("tenantId", "id")
      ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "membership_plan_benefits_item_fkey"
      FOREIGN KEY ("tenantId", "catalogItemId") REFERENCES "dental_catalog_items"("tenantId", "id")
      ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "membership_plan_benefits_quantity_check" CHECK ("quantityPerYear" BETWEEN 1 AND 99)
);
CREATE INDEX "membership_plan_benefits_item_idx"
  ON "membership_plan_benefits"("tenantId", "catalogItemId");
ALTER TABLE "membership_plan_benefits" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "membership_plan_benefits"
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
ALTER TABLE "membership_plan_benefits" FORCE ROW LEVEL SECURITY;

-- ---------------------------------------------------------------------------
-- Altas
-- ---------------------------------------------------------------------------
CREATE TABLE "patient_memberships" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "patientId" UUID NOT NULL,
    "planId" UUID NOT NULL,
    "locationId" UUID NOT NULL,
    -- El plan de tratamiento que lleva sus cuotas.
    "feePlanId" UUID NOT NULL,
    -- Condiciones congeladas en el alta.
    "planName" TEXT NOT NULL,
    "currency" TEXT NOT NULL,
    "interval" "MembershipInterval" NOT NULL,
    "fee" DECIMAL(12,2) NOT NULL,
    "signupFee" DECIMAL(12,2) NOT NULL,
    "minimumTermMonths" SMALLINT NOT NULL,
    "discountPercent" DECIMAL(5,2) NOT NULL,
    "graceDays" SMALLINT NOT NULL,
    -- Días civiles de la sede del alta. "endsOn" es el primer día sin plan.
    "startsOn" DATE NOT NULL,
    "endsOn" DATE,
    "endReason" TEXT,
    "earlyEnd" BOOLEAN NOT NULL DEFAULT false,
    "endedById" UUID,
    "endRequestedAt" TIMESTAMP(3),
    "nextFeeSequence" SMALLINT NOT NULL DEFAULT 0,
    "nextFeeDueOn" DATE NOT NULL,
    "createdById" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "patient_memberships_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "patient_memberships_tenantId_fkey"
      FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "patient_memberships_patient_fkey"
      FOREIGN KEY ("tenantId", "patientId") REFERENCES "patients"("tenantId", "id")
      ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "patient_memberships_plan_fkey"
      FOREIGN KEY ("tenantId", "planId") REFERENCES "membership_plans"("tenantId", "id")
      ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "patient_memberships_location_fkey"
      FOREIGN KEY ("tenantId", "locationId") REFERENCES "locations"("tenantId", "id")
      ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "patient_memberships_fee_plan_fkey"
      FOREIGN KEY ("tenantId", "feePlanId") REFERENCES "treatment_plans"("tenantId", "id")
      ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "patient_memberships_currency_fkey"
      FOREIGN KEY ("currency") REFERENCES "currencies"("code") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "patient_memberships_createdById_fkey"
      FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "patient_memberships_endedById_fkey"
      FOREIGN KEY ("endedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "patient_memberships_end_check" CHECK (
      num_nonnulls("endsOn", "endedById", "endRequestedAt") IN (0, 3)
      AND ("endsOn" IS NULL OR "endsOn" >= "startsOn")
      AND ("endReason" IS NULL OR ("endsOn" IS NOT NULL AND char_length(btrim("endReason")) BETWEEN 3 AND 500))
      AND (NOT "earlyEnd" OR "endReason" IS NOT NULL)
    ),
    CONSTRAINT "patient_memberships_next_fee_check" CHECK (
      "nextFeeSequence" >= 0 AND "nextFeeDueOn" >= "startsOn"
    )
);
CREATE UNIQUE INDEX "patient_memberships_tenant_id_key" ON "patient_memberships"("tenantId", "id");
CREATE UNIQUE INDEX "patient_memberships_fee_plan_key" ON "patient_memberships"("tenantId", "feePlanId");
CREATE INDEX "patient_memberships_patient_idx"
  ON "patient_memberships"("tenantId", "patientId", "startsOn");
CREATE INDEX "patient_memberships_plan_idx" ON "patient_memberships"("tenantId", "planId");
CREATE INDEX "patient_memberships_location_idx"
  ON "patient_memberships"("tenantId", "locationId", "startsOn");
-- El trabajo diario: las que tienen una cuota por crear.
CREATE INDEX "patient_memberships_next_fee_idx" ON "patient_memberships"("tenantId", "nextFeeDueOn");
CREATE INDEX "patient_memberships_currency_idx" ON "patient_memberships"("currency");
CREATE INDEX "patient_memberships_created_by_idx" ON "patient_memberships"("createdById");
CREATE INDEX "patient_memberships_ended_by_idx" ON "patient_memberships"("endedById");

CREATE FUNCTION public.dx_patient_memberships_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  mutable text[] := ARRAY['endsOn', 'endReason', 'earlyEnd', 'endedById',
                          'endRequestedAt', 'nextFeeSequence', 'nextFeeDueOn'];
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
    RAISE EXCEPTION 'patient_memberships: un alta no se borra; se da de baja (DX-206)'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF (pg_catalog.to_jsonb(NEW) - mutable) IS DISTINCT FROM (pg_catalog.to_jsonb(OLD) - mutable)
     OR NEW."nextFeeSequence" < OLD."nextFeeSequence"
     OR (OLD."endsOn" IS NOT NULL AND NEW."endsOn" IS NULL) THEN
    RAISE EXCEPTION 'patient_memberships: las condiciones del alta no cambian (DX-206)'
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "patient_memberships_guard"
  BEFORE UPDATE OR DELETE ON "patient_memberships"
  FOR EACH ROW EXECUTE FUNCTION public.dx_patient_memberships_guard();
CREATE TRIGGER "patient_memberships_no_truncate"
  BEFORE TRUNCATE ON "patient_memberships"
  FOR EACH STATEMENT EXECUTE FUNCTION public.dx_patient_memberships_guard();
ALTER TABLE "patient_memberships" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "patient_memberships"
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
ALTER TABLE "patient_memberships" FORCE ROW LEVEL SECURITY;
REVOKE DELETE, TRUNCATE ON "patient_memberships" FROM dentalix_app;

CREATE TABLE "patient_membership_benefits" (
    "tenantId" UUID NOT NULL,
    "membershipId" UUID NOT NULL,
    "catalogItemId" UUID NOT NULL,
    "quantityPerYear" SMALLINT NOT NULL,

    CONSTRAINT "patient_membership_benefits_pkey"
      PRIMARY KEY ("tenantId", "membershipId", "catalogItemId"),
    CONSTRAINT "patient_membership_benefits_tenantId_fkey"
      FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "patient_membership_benefits_membership_fkey"
      FOREIGN KEY ("tenantId", "membershipId") REFERENCES "patient_memberships"("tenantId", "id")
      ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "patient_membership_benefits_item_fkey"
      FOREIGN KEY ("tenantId", "catalogItemId") REFERENCES "dental_catalog_items"("tenantId", "id")
      ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "patient_membership_benefits_quantity_check" CHECK ("quantityPerYear" BETWEEN 1 AND 99)
);
CREATE INDEX "patient_membership_benefits_item_idx"
  ON "patient_membership_benefits"("tenantId", "catalogItemId");
ALTER TABLE "patient_membership_benefits" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "patient_membership_benefits"
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
ALTER TABLE "patient_membership_benefits" FORCE ROW LEVEL SECURITY;
REVOKE UPDATE, DELETE, TRUNCATE ON "patient_membership_benefits" FROM dentalix_app;

-- ---------------------------------------------------------------------------
-- Cuotas
-- ---------------------------------------------------------------------------
CREATE TABLE "membership_charges" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "membershipId" UUID NOT NULL,
    "kind" "MembershipChargeKind" NOT NULL,
    -- N.º de cuota desde el alta (0 = la primera); 0 en la de alta.
    "sequence" SMALLINT NOT NULL,
    "dueOn" DATE NOT NULL,
    "planId" UUID NOT NULL,
    "planItemId" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "voidedAt" TIMESTAMP(3),
    "voidedById" UUID,
    "voidReason" TEXT,

    CONSTRAINT "membership_charges_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "membership_charges_tenantId_fkey"
      FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "membership_charges_membership_fkey"
      FOREIGN KEY ("tenantId", "membershipId") REFERENCES "patient_memberships"("tenantId", "id")
      ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "membership_charges_item_fkey"
      FOREIGN KEY ("tenantId", "planItemId", "planId")
      REFERENCES "treatment_plan_items"("tenantId", "id", "planId")
      ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "membership_charges_voidedById_fkey"
      FOREIGN KEY ("voidedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "membership_charges_values_check" CHECK (
      "sequence" >= 0 AND ("kind" = 'FEE' OR "sequence" = 0)
      AND num_nonnulls("voidedAt", "voidedById", "voidReason") IN (0, 3)
    )
);
CREATE UNIQUE INDEX "membership_charges_sequence_key"
  ON "membership_charges"("tenantId", "membershipId", "kind", "sequence");
CREATE UNIQUE INDEX "membership_charges_item_key" ON "membership_charges"("tenantId", "planItemId");
CREATE INDEX "membership_charges_voided_by_idx" ON "membership_charges"("voidedById");
ALTER TABLE "membership_charges" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "membership_charges"
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
ALTER TABLE "membership_charges" FORCE ROW LEVEL SECURITY;
REVOKE DELETE, TRUNCATE ON "membership_charges" FROM dentalix_app;

-- ---------------------------------------------------------------------------
-- Ítems preciados con un alta
-- ---------------------------------------------------------------------------
ALTER TABLE "treatment_plan_items"
  ADD COLUMN "membershipId" UUID,
  ADD COLUMN "membershipYear" SMALLINT;
ALTER TABLE "treatment_plan_items"
  ADD CONSTRAINT "treatment_plan_items_membership_fkey"
    FOREIGN KEY ("tenantId", "membershipId") REFERENCES "patient_memberships"("tenantId", "id")
    ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID,
  ADD CONSTRAINT "treatment_plan_items_membership_check" CHECK (
    ("membershipId" IS NOT NULL) = coalesce("priceSource"
      IN ('MEMBERSHIP_BENEFIT', 'MEMBERSHIP_PERCENT', 'MEMBERSHIP_LIST_PERCENT'), false)
    AND ("membershipYear" IS NOT NULL) = coalesce("priceSource" = 'MEMBERSHIP_BENEFIT', false)
    AND ("membershipYear" IS NULL OR "membershipYear" >= 0)
  ) NOT VALID;

-- El cupo. Cuentan los ítems vivos de planes no rechazados ni cancelados. Las
-- alternativas de un mismo grupo son el MISMO tratamiento presupuestado de
-- varias formas: gasta la que más usa, no la suma.
CREATE FUNCTION public.dx_membership_benefit_quota() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_quota integer;
  v_used integer;
BEGIN
  PERFORM 1 FROM public."patient_memberships" m
    WHERE m."tenantId" = NEW."tenantId" AND m."id" = NEW."membershipId"
    FOR NO KEY UPDATE;
  SELECT b."quantityPerYear" INTO v_quota
    FROM public."patient_membership_benefits" b
   WHERE b."tenantId" = NEW."tenantId" AND b."membershipId" = NEW."membershipId"
     AND b."catalogItemId" = NEW."catalogItemId";
  SELECT coalesce(sum(g.n), 0) INTO v_used FROM (
    SELECT max(p.n) AS n FROM (
      SELECT coalesce(tp."optionGroupId", tp."id") AS grp, count(*) AS n
        FROM public."treatment_plan_items" i
        JOIN public."treatment_plans" tp
          ON tp."tenantId" = i."tenantId" AND tp."id" = i."planId"
       WHERE i."tenantId" = NEW."tenantId" AND i."membershipId" = NEW."membershipId"
         AND i."membershipYear" = NEW."membershipYear"
         AND i."catalogItemId" = NEW."catalogItemId"
         AND i."deletedAt" IS NULL AND tp."deletedAt" IS NULL
         AND tp."status" NOT IN ('REJECTED', 'CANCELLED')
       GROUP BY coalesce(tp."optionGroupId", tp."id"), tp."id"
    ) p GROUP BY p.grp
  ) g;
  IF v_used > coalesce(v_quota, 0) THEN
    RAISE EXCEPTION 'treatment_plan_items: la prestación incluida ya se gastó este año (DX-206)'
      USING ERRCODE = 'Q2060';
  END IF;
  RETURN NULL;
END;
$$;
CREATE TRIGGER "treatment_plan_items_membership_quota_insert"
  AFTER INSERT ON "treatment_plan_items"
  FOR EACH ROW WHEN (NEW."membershipYear" IS NOT NULL AND NEW."deletedAt" IS NULL)
  EXECUTE FUNCTION public.dx_membership_benefit_quota();
CREATE TRIGGER "treatment_plan_items_membership_quota_update"
  AFTER UPDATE OF "membershipId", "membershipYear", "catalogItemId", "deletedAt"
  ON "treatment_plan_items"
  FOR EACH ROW WHEN (NEW."membershipYear" IS NOT NULL AND NEW."deletedAt" IS NULL)
  EXECUTE FUNCTION public.dx_membership_benefit_quota();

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
    'patient_memberships.patientId',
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
