import { REDO_ORIGINAL_LOCKED_MESSAGE } from '../../domain/plan-item-redo';
import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  ClinicRole,
  ExchangeRateSource,
  Prisma,
  TreatmentPlanItemStatus,
} from '@prisma/client';
import { PrismaService } from '../../../../shared/prisma/prisma.service';
import { resolveLocationTimeZones } from '../../../../shared/locations/location-time-zone';
import { validityOnPresentation } from '../../domain/quote-validity';
import { civilDayOf } from './prisma-plan-quote.repository';
import { TenantContextService } from '../../../../shared/tenancy/tenant-context.service';
import {
  DecideBulkDiscount,
  DecideItemChange,
  DecideNewItem,
  DecidePlanChange,
  DecideTemplateItems,
  TemplateApplicationAudit,
  DiscountStamp,
  CreateTreatmentPlanRepoInput,
  PlanFacts,
  TreatmentPlanRepository,
} from '../../domain/ports/treatment-plan-repository.port';
import {
  acceptPlanInTx,
  cancelActivePaymentPlans,
  lockPlanGroup,
} from './plan-option-group';
import {
  TreatmentPlan,
  TreatmentPlanAcceptanceSummary,
  TreatmentPlanWithItems,
} from '../../domain/entities/treatment-plan.entity';
import {
  TreatmentPlanItem,
  TreatmentPlanItemUpdate,
} from '../../domain/entities/treatment-plan-item.entity';
import {
  ItemAttributionChange,
  PERFORMER_NOT_AT_LOCATION_MESSAGE,
  PERFORMER_NOT_ATTENDING_MESSAGE,
  DONE_APPOINTMENT_NOT_LINKED_MESSAGE,
  PERFORMED_LOCATION_NOT_FOUND_MESSAGE,
  PERFORMER_NOT_FOUND_MESSAGE,
  isAttendingRole,
} from '../../domain/plan-item-attribution';
import type { AuditRequestContext } from '../../../audit/domain/audit-request-context';
import {
  itemRates,
  type ReferenceSnapshot,
} from '../../../discounts/domain/reference-in-plan';
import type { AuditAttributionSide } from '../../../audit/domain/audit-metadata';
import { writeAuditEvent } from '../../../audit';
import { mirrorPlanItemIntoOdontogram } from '../../../odontogram/infrastructure/plan-item-mirror';
import {
  NO_PROCEDURE_RECALLS,
  procedureRecallUpdates,
  type ProcedureRecallOutcome,
  recallsFromProcedure,
} from '../../../recall/infrastructure/recall-from-procedure';
import { auditExclusions } from '../../../recall/infrastructure/recall-exclusion';
import {
  cancelPendingPostOpCheck,
  postOpCheckFromProcedure,
  reschedulePendingPostOpCheck,
} from '../../../post-op-checks/infrastructure/post-op-check-from-procedure';
import type {
  IdempotencyRequest,
  IdempotentRecord,
} from '../../../../shared/validation/idempotent-create';
import {
  membershipNameSelect,
  membershipDisplayName,
} from '../../../../shared/staff/staff-display-name';

type PrismaTreatmentPlan = Prisma.TreatmentPlanGetPayload<
  Record<string, never>
>;
type PrismaTreatmentPlanItem = Prisma.TreatmentPlanItemGetPayload<
  Record<string, never>
>;
export const ACCEPTANCE_SUMMARY = {
  select: {
    signerName: true,
    acceptedAt: true,
    ipAddress: true,
    signatureRequestId: true,
    remoteDestinationMasked: true,
    remoteSentAt: true,
    remoteOpenedAt: true,
    remoteVerifiedAt: true,
    // DX-101-bis: aceptada desde el portal del paciente.
    patientAccessLinkId: true,
    // DX-417: el pendiente de una aceptación parcial.
    pendingPlanId: true,
  },
} satisfies Prisma.TreatmentPlanAcceptanceDefaultArgs;

/** El resumen de la aceptación (DX-012) con sus evidencias a distancia (DX-415). */
export function toAcceptanceSummary(
  acceptance: Prisma.TreatmentPlanAcceptanceGetPayload<
    typeof ACCEPTANCE_SUMMARY
  >,
): TreatmentPlanAcceptanceSummary {
  const {
    signatureRequestId,
    remoteDestinationMasked,
    remoteSentAt,
    remoteOpenedAt,
    remoteVerifiedAt,
  } = acceptance;
  return {
    signerName: acceptance.signerName,
    acceptedAt: acceptance.acceptedAt,
    // Todas o ninguna (CHECK treatment_plan_acceptances_remote_check).
    remote:
      signatureRequestId &&
      remoteDestinationMasked &&
      remoteSentAt &&
      remoteOpenedAt &&
      remoteVerifiedAt
        ? {
            destinationMasked: remoteDestinationMasked,
            sentAt: remoteSentAt,
            openedAt: remoteOpenedAt,
            verifiedAt: remoteVerifiedAt,
            ipAddress: acceptance.ipAddress,
          }
        : null,
    portal: acceptance.patientAccessLinkId
      ? { ipAddress: acceptance.ipAddress }
      : null,
  };
}

/**
 * SEC-050: el cargo VIGENTE (generado y sin anular) del que es ítem, si lo
 * es. Va en toda lectura de ítems: el plan lo dice a la web y la edición lo
 * comprueba con el ítem bloqueado.
 */
export const LIVE_FEE_INCLUDE = {
  cancellationFees: {
    where: { status: 'CHARGED', voidedAt: null },
    select: { appointmentId: true },
  },
  // DX-206: ¿es una cuota (sin anular) de un plan de socio?
  membershipCharges: { where: { voidedAt: null }, select: { id: true } },
} satisfies Prisma.TreatmentPlanItemInclude;

/** DX-206: el plan de socio cuyas cuotas lleva este plan (a lo sumo uno). */
const MEMBERSHIP_FEES_OF = {
  select: { planName: true },
  take: 1,
} satisfies Prisma.TreatmentPlan$membershipFeesArgs;

/**
 * DX-050: nombre de quien realizó el ítem y de la sede, para «Realizado por
 * Dra. X · fecha · sede». Por la membresía (también la de un miembro ya
 * desactivado: su producción sigue siendo suya).
 */
export const ITEM_ATTRIBUTION_INCLUDE = {
  performedByMembership: { select: membershipNameSelect },
  performedLocation: { select: { name: true } },
  // DX-206: el plan de socio con el que se preció.
  membership: { select: { planName: true } },
  ...LIVE_FEE_INCLUDE,
} satisfies Prisma.TreatmentPlanItemInclude;

type PrismaItemWithAttribution = PrismaTreatmentPlanItem &
  Partial<
    Prisma.TreatmentPlanItemGetPayload<{
      include: typeof ITEM_ATTRIBUTION_INCLUDE;
    }>
  >;

export const ITEMS_WITH_ATTRIBUTION = {
  where: { deletedAt: null },
  include: ITEM_ATTRIBUTION_INCLUDE,
} satisfies Prisma.TreatmentPlan$itemsArgs;

type PrismaTreatmentPlanWithItems = PrismaTreatmentPlan & {
  items: PrismaItemWithAttribution[];
  acceptance: Prisma.TreatmentPlanAcceptanceGetPayload<
    typeof ACCEPTANCE_SUMMARY
  > | null;
};

export function mapToEntity(plan: PrismaTreatmentPlan): TreatmentPlan {
  return {
    visitIntervals: plan.visitIntervals as Record<string, number>,
    acceptedAt: plan.acceptedAt,
    acceptedLocationId: plan.acceptedLocationId,
    id: plan.id,
    tenantId: plan.tenantId,
    patientId: plan.patientId,
    status: plan.status,
    currency: plan.currency,
    notes: plan.notes,
    createdById: plan.createdById,
    optionGroupId: plan.optionGroupId,
    optionLabel: plan.optionLabel,
    splitFromPlanId: plan.splitFromPlanId,
    presentedAt: plan.presentedAt,
    presentedLocationId: plan.presentedLocationId,
    quoteIssuedOn: civilDayOf(plan.quoteIssuedOn),
    quoteValidUntil: civilDayOf(plan.quoteValidUntil),
    rejectedAt: plan.rejectedAt,
    rejectionReason: plan.rejectionReason,
    rejectionNote: plan.rejectionNote,
    createdAt: plan.createdAt,
    updatedAt: plan.updatedAt,
  };
}

// `price` is a Prisma `Decimal` at the DB layer; the API-facing entity
// exposes it as a plain `number` — same convention as
// `PrismaDentalCatalogRepository.mapToEntity` for `defaultPrice`.
export function mapItemToEntity(
  item: PrismaItemWithAttribution,
): TreatmentPlanItem {
  const reference = referenceFromRow(item);
  return {
    visit: item.visit,
    visitLabel: item.visitLabel,
    id: item.id,
    tenantId: item.tenantId,
    planId: item.planId,
    toothNumber: item.toothNumber,
    surfaces: item.surfaces.map((surface) => surface),
    catalogItemId: item.catalogItemId,
    catalogPrice: item.catalogPrice?.toNumber() ?? null,
    basePrice: item.basePrice?.toNumber() ?? null,
    catalogCurrency: item.catalogCurrency,
    priceSource: item.priceSource,
    ...reference,
    // DX-513-ter: la tasa de la foto, en `referenceRate` o en `baseRate`.
    ...itemRates(item.priceSource, reference.referenceRate),
    agreementId: item.agreementId,
    agreementName: item.agreementName,
    membershipId: item.membershipId,
    membershipName: item.membership?.planName ?? null,
    membershipYear: item.membershipYear,
    membershipFee: (item.membershipCharges?.length ?? 0) > 0,
    pricingLocationId: item.pricingLocationId,
    price: item.price.toNumber(),
    discount: item.discount.toNumber(),
    discountReason: item.discountReason,
    discountReasonNote: item.discountReasonNote,
    discountById: item.discountById,
    discountAt: item.discountAt,
    discountLocationId: item.discountLocationId,
    status: item.status,
    performedById: item.performedById,
    performedByName: membershipDisplayName(item.performedByMembership),
    performedLocationId: item.performedLocationId,
    performedLocationName: item.performedLocation?.name ?? null,
    completedAt: item.completedAt,
    cancellationFeeAppointmentId:
      item.cancellationFees?.[0]?.appointmentId ?? null,
    redoOfItemId: item.redoOfItemId,
    redoWaivedAmount: item.redoWaivedAmount?.toNumber() ?? null,
    notes: item.notes,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  };
}

/**
 * DX-513-bis: la foto de la referencia tal como la guarda la fila. La tasa
 * solo si se convirtió (el CHECK exige las cuatro columnas juntas).
 */
export function referenceFromRow(item: {
  referenceCurrency: string | null;
  referencePriceInPlan: Prisma.Decimal | null;
  basePriceInPlan: Prisma.Decimal | null;
  referenceRateFrom: Prisma.Decimal | null;
  referenceRateTo: Prisma.Decimal | null;
  referenceRateSource: ExchangeRateSource | null;
  referenceRateDate: Date | null;
}): ReferenceSnapshot {
  return {
    referenceCurrency: item.referenceCurrency,
    referencePriceInPlan: item.referencePriceInPlan?.toNumber() ?? null,
    basePriceInPlan: item.basePriceInPlan?.toNumber() ?? null,
    referenceRate:
      item.referenceRateFrom &&
      item.referenceRateTo &&
      item.referenceRateSource &&
      item.referenceRateDate
        ? {
            fromPerBase: item.referenceRateFrom.toNumber(),
            toPerBase: item.referenceRateTo.toNumber(),
            source: item.referenceRateSource,
            rateDate: item.referenceRateDate.toISOString().slice(0, 10),
          }
        : null,
  };
}

/** DX-513-bis: las columnas de la foto de la referencia. */
export function referenceColumns(snapshot: ReferenceSnapshot): {
  referenceCurrency: string | null;
  referencePriceInPlan: number | null;
  basePriceInPlan: number | null;
  referenceRateFrom: number | null;
  referenceRateTo: number | null;
  referenceRateSource: ExchangeRateSource | null;
  referenceRateDate: Date | null;
} {
  const rate = snapshot.referenceRate;
  return {
    referenceCurrency: snapshot.referenceCurrency,
    referencePriceInPlan: snapshot.referencePriceInPlan,
    basePriceInPlan: snapshot.basePriceInPlan,
    referenceRateFrom: rate?.fromPerBase ?? null,
    referenceRateTo: rate?.toPerBase ?? null,
    referenceRateSource: rate?.source ?? null,
    referenceRateDate: rate ? new Date(`${rate.rateDate}T00:00:00.000Z`) : null,
  };
}

/**
 * Columnas de autor, hora y sede del descuento (DX-204). `undefined` = no se
 * tocan; `null` = el ítem se queda sin descuento.
 */
async function discountStampData(
  tx: Prisma.TransactionClient,
  stamp: DiscountStamp | null | undefined,
  tenantContext: TenantContextService,
): Promise<{
  discountById?: string | null;
  discountAt?: Date | null;
  discountLocationId?: string | null;
}> {
  if (stamp === undefined) return {};
  if (stamp === null) {
    return { discountById: null, discountAt: null, discountLocationId: null };
  }
  return {
    discountById: stamp.byId,
    discountAt: stamp.at,
    // DX-089: la sede del request o la de escritura de la sesión.
    discountLocationId: await tenantContext.writeLocationId(tx),
  };
}

export function mapToEntityWithItems(
  plan: PrismaTreatmentPlanWithItems,
): TreatmentPlanWithItems {
  return {
    ...mapToEntity(plan),
    partialPendingPlanId: plan.acceptance?.pendingPlanId ?? null,
    items: plan.items.map(mapItemToEntity),
    acceptance: plan.acceptance ? toAcceptanceSummary(plan.acceptance) : null,
  };
}

/**
 * Lo que el plan no lleva en su detalle (abonos vivos, plan de cuotas activo,
 * asientos de saldo a favor), leído en la transacción del llamador. DX-438:
 * con el plan bloqueado (FOR UPDATE), un traspaso en curso (FOR NO KEY UPDATE
 * del plan) ya confirmó su asiento o espera.
 */
export async function readPlanFacts(
  tx: Prisma.TransactionClient,
  tenantId: string,
  planId: string,
): Promise<PlanFacts> {
  const [livePayment, activePaymentPlan, creditEntry] = await Promise.all([
    tx.payment.findFirst({
      where: { treatmentPlanId: planId, deletedAt: null, voidedAt: null },
      select: { id: true },
    }),
    tx.paymentPlan.findFirst({
      where: { treatmentPlanId: planId, status: 'ACTIVE', deletedAt: null },
      select: { id: true },
    }),
    tx.patientCreditEntry.findFirst({
      where: { tenantId, treatmentPlanId: planId },
      select: { id: true },
    }),
  ]);
  return {
    hasLivePayments: livePayment !== null,
    hasActivePaymentPlan: activePaymentPlan !== null,
    hasCreditEntries: creditEntry !== null,
  };
}

@Injectable()
export class PrismaTreatmentPlanRepository implements TreatmentPlanRepository {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tenantContext: TenantContextService,
  ) {}

  async createPlan(
    input: CreateTreatmentPlanRepoInput,
    idempotency?: IdempotencyRequest,
  ): Promise<TreatmentPlan> {
    const tenantId = this.tenantContext.requireTenantId();
    const plan = await this.prisma.runWithTenant(async (tx) => {
      return tx.treatmentPlan.create({
        data: {
          tenantId,
          patientId: input.patientId,
          currency: input.currency,
          notes: input.notes,
          createdById: input.createdById,
          idempotencyKey: idempotency?.key ?? null,
          idempotencyFingerprint: idempotency?.fingerprint ?? null,
        },
      });
    });
    return mapToEntity(plan);
  }

  async findPlanByIdempotencyKey(
    key: string,
  ): Promise<IdempotentRecord<TreatmentPlan> | null> {
    const tenantId = this.tenantContext.requireTenantId();
    const plan = await this.prisma.runWithTenant((tx) =>
      tx.treatmentPlan.findFirst({ where: { tenantId, idempotencyKey: key } }),
    );
    return plan
      ? { fingerprint: plan.idempotencyFingerprint, value: mapToEntity(plan) }
      : null;
  }

  async findItemByIdempotencyKey(
    key: string,
  ): Promise<IdempotentRecord<TreatmentPlanItem> | null> {
    const tenantId = this.tenantContext.requireTenantId();
    const item = await this.prisma.runWithTenant((tx) =>
      tx.treatmentPlanItem.findFirst({
        where: { tenantId, idempotencyKey: key },
        include: ITEM_ATTRIBUTION_INCLUDE,
      }),
    );
    return item
      ? {
          fingerprint: item.idempotencyFingerprint,
          value: mapItemToEntity(item),
        }
      : null;
  }

  async findPlanById(id: string): Promise<TreatmentPlanWithItems | null> {
    const plan = await this.prisma.runWithTenant(async (tx) => {
      return tx.treatmentPlan.findFirst({
        where: { id, deletedAt: null },
        include: {
          items: ITEMS_WITH_ATTRIBUTION,
          acceptance: ACCEPTANCE_SUMMARY,
          membershipFees: MEMBERSHIP_FEES_OF,
        },
      });
    });
    return plan
      ? {
          ...mapToEntityWithItems(plan),
          membershipFeesOf: plan.membershipFees[0]?.planName ?? null,
        }
      : null;
  }

  async listPlansByPatient(patientId: string): Promise<TreatmentPlan[]> {
    return this.prisma.runWithTenant(async (tx) => {
      const plans = await tx.treatmentPlan.findMany({
        where: { patientId, deletedAt: null },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        // DX-417: para enlazar el aceptado en parte con su pendiente.
        include: {
          acceptance: { select: { pendingPlanId: true } },
          membershipFees: MEMBERSHIP_FEES_OF,
        },
      });
      return plans.map(({ acceptance, membershipFees, ...plan }) => ({
        ...mapToEntity(plan),
        partialPendingPlanId: acceptance?.pendingPlanId ?? null,
        membershipFeesOf: membershipFees[0]?.planName ?? null,
      }));
    });
  }

  async updatePlan(
    id: string,
    decide: DecidePlanChange,
  ): Promise<TreatmentPlan> {
    return this.prisma.runWithTenant(async (tx) => {
      const locked = await lockPlanGroup(tx, id);
      const current = locked
        ? await tx.treatmentPlan.findFirst({
            where: { id, deletedAt: null },
            include: {
              items: { where: { deletedAt: null }, include: LIVE_FEE_INCLUDE },
              acceptance: ACCEPTANCE_SUMMARY,
            },
          })
        : null;
      if (!locked || !current) {
        throw new NotFoundException('Plan de tratamiento no encontrado');
      }

      const change = decide(
        mapToEntityWithItems(current),
        await readPlanFacts(tx, current.tenantId, id),
      );
      const data: Prisma.TreatmentPlanUncheckedUpdateInput = {
        status: change.status,
        currency: change.currency,
        notes: change.notes,
        optionLabel: change.optionLabel,
      };
      if (change.presentation) {
        // La sede del request o, en la vista consolidada, la de escritura de
        // la sesión (la principal, o la primera permitida — DX-089): la lista
        // de presupuestos por seguir filtra por ella.
        const locationId = await this.tenantContext.writeLocationId(tx);
        data.presentedAt = change.presentation.at;
        data.presentedLocationId = locationId;
        // DX-379 (D-3): presentar fija SIEMPRE la validez del presupuesto
        // (también sobre la de un borrador ya impreso): emitido hoy en la
        // zona de la sede de la presentación, con los días del ajuste de hoy.
        const [zones, tenant] = await Promise.all([
          resolveLocationTimeZones(tx, current.tenantId, [locationId]),
          tx.tenant.findUniqueOrThrow({
            where: { id: current.tenantId },
            select: { quoteValidityDays: true },
          }),
        ]);
        const validity = validityOnPresentation(
          change.presentation.at,
          zones(locationId),
          tenant.quoteValidityDays,
        );
        data.quoteIssuedOn = new Date(`${validity.issuedOn}T00:00:00.000Z`);
        data.quoteValidUntil = new Date(`${validity.validUntil}T00:00:00.000Z`);
      }
      if (change.rejection) {
        data.rejectedAt = change.rejection.at;
        data.rejectionReason = change.rejection.reason;
        data.rejectionNote = change.rejection.note;
      }
      if (change.acceptedAt) {
        // La misma aceptación que la firmada (DX-109): hermanas, estado e
        // ítems PROPOSED → ACCEPTED.
        await acceptPlanInTx(
          tx,
          locked,
          change.acceptedAt,
          change.acceptedById ?? null,
          await this.tenantContext.writeLocationId(tx),
        );
      }
      if (change.cancellation) {
        // Un plan cancelado o rechazado no se cobra: su plan de cuotas ACTIVO
        // se cancela con él, en esta transacción (DX-109), con hora, autor y
        // motivo.
        await cancelActivePaymentPlans(tx, [id], change.cancellation);
      }

      const plan = await tx.treatmentPlan.update({ where: { id }, data });
      return mapToEntity(plan);
    });
  }

  async addItem(
    planId: string,
    decide: DecideNewItem,
    idempotency?: IdempotencyRequest,
  ): Promise<TreatmentPlanItem> {
    const tenantId = this.tenantContext.requireTenantId();
    const item = await this.prisma.runWithTenant(async (tx) => {
      const plan = await lockedPlan(tx, planId);
      if (!plan) {
        throw new NotFoundException('Plan de tratamiento no encontrado');
      }
      const input = decide(plan);
      return tx.treatmentPlanItem.create({
        data: {
          tenantId,
          planId,
          toothNumber: input.toothNumber,
          surfaces: input.surfaces ?? [],
          catalogItemId: input.catalogItemId,
          catalogPrice: input.catalogPrice,
          // DX-105: foto del precio, resuelta por el caso de uso.
          basePrice: input.pricing.basePrice,
          // DX-502: la moneda del catálogo, congelada con su precio.
          catalogCurrency: input.pricing.catalogCurrency,
          priceSource: input.pricing.priceSource,
          // DX-513-bis: la referencia en la moneda del plan y su tasa.
          ...referenceColumns(input.pricing.reference),
          agreementId: input.pricing.agreementId,
          agreementName: input.pricing.agreementName,
          membershipId: input.pricing.membershipId,
          membershipYear: input.pricing.membershipYear,
          pricingLocationId: input.pricing.pricingLocationId,
          // SEC-047: autor del alta, para el informe de descuentos.
          createdById: input.createdById,
          price: input.price,
          discount: input.discount ?? 0,
          notes: input.notes,
          discountReason: input.discountReason ?? null,
          discountReasonNote: input.discountReasonNote ?? null,
          ...(await discountStampData(
            tx,
            input.discountStamp ?? undefined,
            this.tenantContext,
          )),
          idempotencyKey: idempotency?.key ?? null,
          idempotencyFingerprint: idempotency?.fingerprint ?? null,
        },
        include: ITEM_ATTRIBUTION_INCLUDE,
      });
    });
    return mapItemToEntity(item);
  }

  async addTemplateItems(
    planId: string,
    decide: DecideTemplateItems,
    audit?: TemplateApplicationAudit,
  ): Promise<TreatmentPlanItem[]> {
    const tenantId = this.tenantContext.requireTenantId();
    const rows = await this.prisma.runWithTenant(async (tx) => {
      // FOR UPDATE (no FOR SHARE como el alta de un ítem): esta transacción
      // también escribe la fila del plan (`visitIntervals`), y así espera a
      // una aceptación en curso y ve su resultado (D7, D8).
      const locked = await tx.$queryRaw<{ id: string }[]>`
        SELECT "id" FROM "treatment_plans"
         WHERE "id" = ${planId}::uuid AND "deletedAt" IS NULL
         FOR UPDATE`;
      const plan = locked.length > 0 ? await lockedPlan(tx, planId) : null;
      if (!plan) {
        throw new NotFoundException('Plan de tratamiento no encontrado');
      }
      const decision = decide(plan);
      // Ids fijados aquí para devolver los ítems en el orden de la plantilla
      // sin fiarse del orden de RETURNING.
      const ids = decision.items.map(() => randomUUID());
      const inserted = await tx.treatmentPlanItem.createManyAndReturn({
        data: decision.items.map((input, i) => ({
          id: ids[i],
          tenantId,
          planId,
          toothNumber: input.toothNumber,
          surfaces: input.surfaces ?? [],
          catalogItemId: input.catalogItemId,
          catalogPrice: input.catalogPrice,
          basePrice: input.pricing.basePrice,
          catalogCurrency: input.pricing.catalogCurrency,
          priceSource: input.pricing.priceSource,
          ...referenceColumns(input.pricing.reference),
          agreementId: input.pricing.agreementId,
          agreementName: input.pricing.agreementName,
          membershipId: input.pricing.membershipId,
          membershipYear: input.pricing.membershipYear,
          pricingLocationId: input.pricing.pricingLocationId,
          createdById: input.createdById,
          price: input.price,
          discount: input.discount ?? 0,
          notes: input.notes,
          visit: input.visit,
          visitLabel: input.visitLabel,
        })),
      });
      const byId = new Map(inserted.map((row) => [row.id, row]));
      const created = ids.map((id) => byId.get(id)!);
      if (decision.visitIntervals) {
        await tx.treatmentPlan.update({
          where: { id: planId },
          data: { visitIntervals: decision.visitIntervals },
        });
      }
      if (audit) {
        const ctx = audit.context;
        await writeAuditEvent(tx, {
          tenantId: ctx.tenantId,
          locationId: ctx.locationId,
          actor: {
            kind: 'user',
            userId: ctx.actor.userId,
            role: ctx.actor.role,
          },
          action: 'UPDATE',
          resourceType: 'TREATMENT_PLAN',
          resourceId: planId,
          patient: { kind: 'patient', id: plan.patientId },
          requestId: ctx.requestId,
          ip: ctx.ip,
          userAgent: ctx.userAgent,
          metadata: {
            reason: 'PLAN_TEMPLATE_APPLIED',
            params: {
              templateId: audit.templateId,
              itemsCreated: String(created.length),
            },
          },
        });
      }
      return created;
    });
    return rows.map(mapItemToEntity);
  }

  async findItemById(id: string): Promise<TreatmentPlanItem | null> {
    const item = await this.prisma.runWithTenant(async (tx) => {
      return tx.treatmentPlanItem.findFirst({
        where: { id, deletedAt: null },
        include: ITEM_ATTRIBUTION_INCLUDE,
      });
    });
    return item ? mapItemToEntity(item) : null;
  }

  async updateItem(
    id: string,
    decide: DecideItemChange,
    audit?: AuditRequestContext,
  ): Promise<TreatmentPlanItemUpdate> {
    const tenantId = this.tenantContext.requireTenantId();
    return this.prisma.runWithTenant(async (tx) => {
      const planId = await lockPlanOfItem(tx, id);
      // FOR UPDATE: un segundo PATCH concurrente sobre el mismo ítem espera
      // aquí al COMMIT del primero y lee el estado ya cambiado (DB-013).
      const [locked] = await tx.$queryRaw<{ id: string }[]>`
        SELECT "id" FROM "treatment_plan_items"
         WHERE "id" = ${id}::uuid AND "deletedAt" IS NULL
         FOR UPDATE`;
      // BE-036: plan e ítem releídos con sus filas bloqueadas; lo que decide
      // `decide` es lo que hay al escribir (una aceptación que entró antes
      // ya está aquí; una posterior espera a este COMMIT).
      const plan = planId ? await lockedPlan(tx, planId) : null;
      const previous = locked
        ? await tx.treatmentPlanItem.findUniqueOrThrow({
            where: { id },
            include: LIVE_FEE_INCLUDE,
          })
        : null;
      if (!plan || !previous) {
        throw new NotFoundException(
          'Ítem del plan de tratamiento no encontrado',
        );
      }

      const { patch, mirror, attribution } = decide({
        plan,
        item: mapItemToEntity(previous),
      });
      const { discountStamp, reference, ...fields } = patch;
      if (attribution?.kind === 'CLEAR') await assertNoLiveRedo(tx, id);
      const item = await tx.treatmentPlanItem.update({
        where: { id },
        data: {
          ...fields,
          ...(reference ? referenceColumns(reference) : {}),
          ...(await discountStampData(tx, discountStamp, this.tenantContext)),
          ...(attribution
            ? await this.attributionData(tx, attribution, previous)
            : {}),
        },
        include: ITEM_ATTRIBUTION_INCLUDE,
      });
      if (attribution && attribution.kind !== 'SET' && audit) {
        await writeAuditEvent(tx, {
          tenantId,
          locationId: audit.locationId,
          actor: {
            kind: 'user',
            userId: audit.actor.userId,
            role: audit.actor.role,
          },
          action: 'UPDATE',
          resourceType: 'TREATMENT_PLAN_ITEM',
          resourceId: id,
          patient: { kind: 'patient', id: plan.patientId },
          requestId: audit.requestId,
          ip: audit.ip,
          userAgent: audit.userAgent,
          metadata: {
            reason:
              attribution.kind === 'CORRECT'
                ? 'PLAN_ITEM_ATTRIBUTION_CORRECTED'
                : 'PLAN_ITEM_DONE_REVERTED',
            attribution: {
              before: attributionSide(previous),
              after: attributionSide(item),
            },
          },
        });
      }

      const becameDone =
        previous.status !== TreatmentPlanItemStatus.DONE &&
        item.status === TreatmentPlanItemStatus.DONE;
      if (mirror && becameDone) {
        // Pieza B / DX-132: copia (o re-copia, si la anterior se anuló) en el
        // odontograma con la regla posición/dentición del alta manual (422).
        const mirrored = await mirrorPlanItemIntoOdontogram(tx, {
          tenantId,
          patientId: mirror.patientId,
          planItemId: item.id,
          toothNumber: item.toothNumber,
          surfaces: item.surfaces,
          kind: mirror.kind,
          catalogItemId: item.catalogItemId,
          performedById: mirror.performedById,
          locationId: this.tenantContext.getLocationId() ?? null,
          now: new Date(),
        });
        // DX-132: la re-copia es un registro clínico nuevo: su propio evento
        // (el PATCH del ítem ya queda auditado por el interceptor).
        if (
          mirrored.kind === 'CREATED' &&
          mirrored.replacesRecordId !== null &&
          audit
        ) {
          await writeAuditEvent(tx, {
            tenantId,
            locationId: audit.locationId,
            actor: {
              kind: 'user',
              userId: audit.actor.userId,
              role: audit.actor.role,
            },
            action: 'CREATE',
            resourceType: 'ODONTOGRAM',
            resourceId: mirrored.recordId,
            patient: { kind: 'patient', id: mirror.patientId },
            requestId: audit.requestId,
            ip: audit.ip,
            userAgent: audit.userAgent,
            metadata: { reason: 'PLAN_ITEM_MIRROR_RECOPIED' },
          });
        }
      }

      // DX-015-bis: el reloj del recall lo mueve el procedimiento, en esta
      // misma transacción (si falla, falla todo).
      const leftDone =
        previous.status === TreatmentPlanItemStatus.DONE &&
        item.status !== TreatmentPlanItemStatus.DONE;
      const corrected =
        attribution?.kind === 'CORRECT' &&
        item.status === TreatmentPlanItemStatus.DONE;
      const recalls =
        becameDone || leftDone || corrected
          ? await recallsFromProcedure(tx, {
              tenantId,
              patientId: item.patientId,
              itemId: item.id,
              catalogItemId: item.catalogItemId,
              createMissing: becameDone,
              actorId: audit?.actor.userId ?? item.performedById,
            })
          : NO_PROCEDURE_RECALLS;
      await auditRecallsFromProcedure(
        tx,
        recalls,
        item.id,
        plan.patientId,
        audit,
      );

      // DX-566: el control postoperatorio, en esta misma transacción. Al
      // pasar a DONE se crea (si el procedimiento lo pide); al salir de DONE
      // se anula el pendiente; al corregir fecha o sede se recalcula.
      if (becameDone) {
        await postOpCheckFromProcedure(tx, {
          tenantId,
          item,
          appointmentId:
            attribution?.kind === 'SET' ? attribution.appointmentId : null,
          audit,
        });
      } else if (leftDone) {
        await cancelPendingPostOpCheck(tx, {
          tenantId,
          itemId: item.id,
          reason: 'PROCEDURE_REVERTED',
          actorId: audit?.actor.userId ?? previous.performedById,
          audit,
        });
      } else if (corrected) {
        await reschedulePendingPostOpCheck(tx, { tenantId, item, audit });
      }
      return {
        ...mapItemToEntity(item),
        recallUpdates: procedureRecallUpdates(recalls),
      };
    });
  }

  /**
   * DX-439: la cita atendida desde la que se marca el ítem como realizado:
   * viva, COMPLETED y con un vínculo vivo al ítem, FOR SHARE para que no
   * cambie a mitad (bajo RLS la de otra clínica no existe). Su sede tiene que
   * ser de las permitidas al usuario (DX-089, 403). Si no, 409.
   */
  private async doneAppointment(
    tx: Prisma.TransactionClient,
    appointmentId: string,
    itemId: string,
  ): Promise<{ locationId: string; start: Date }> {
    const [appointment] = await tx.$queryRaw<
      { locationId: string; start: Date }[]
    >`
      SELECT a."locationId", a."start"
        FROM "appointments" a
        JOIN "appointment_plan_items" ap
          ON ap."tenantId" = a."tenantId" AND ap."appointmentId" = a."id"
         AND ap."planItemId" = ${itemId}::uuid AND ap."deletedAt" IS NULL
       WHERE a."tenantId" = ${this.tenantContext.requireTenantId()}::uuid
         AND a."id" = ${appointmentId}::uuid
         AND a."deletedAt" IS NULL
         AND a."status" = 'COMPLETED'
         FOR SHARE OF a`;
    if (!appointment) {
      throw new ConflictException(DONE_APPOINTMENT_NOT_LINKED_MESSAGE);
    }
    this.tenantContext.assertLocationAllowed(appointment.locationId);
    return appointment;
  }

  /**
   * DX-050: columnas de la atribución. SET y CORRECT con profesional resuelven
   * su membresía viva en ESTA clínica (bajo RLS: la de otra clínica no
   * existe), FOR SHARE para que no se desactive a mitad; la FK compuesta
   * (tenantId, membresía, usuario) es la red de la BD.
   */
  private async attributionData(
    tx: Prisma.TransactionClient,
    change: ItemAttributionChange,
    previous: PrismaTreatmentPlanItem,
  ): Promise<Prisma.TreatmentPlanItemUncheckedUpdateInput> {
    if (change.kind === 'CLEAR') {
      return {
        performedById: null,
        performedByMembershipId: null,
        performedLocationId: null,
        completedAt: null,
        // DX-217: volver a marcarlo no estrena garantía.
        warrantyFrom: previous.warrantyFrom ?? previous.completedAt,
      };
    }
    if (change.kind === 'SET') {
      // DX-439: desde su cita atendida, la sede y la hora de la cita; si no,
      // DX-089: la sede del request (ya validada contra las permitidas) o la
      // de escritura de la sesión, y la hora del servidor.
      const fromAppointment =
        change.appointmentId !== undefined
          ? await this.doneAppointment(tx, change.appointmentId, previous.id)
          : null;
      const locationId =
        fromAppointment?.locationId ??
        (await this.tenantContext.writeLocationId(tx));
      const membershipId = await resolvePerformer(
        tx,
        this.tenantContext.requireTenantId(),
        change.performedById,
        locationId,
      );
      return {
        performedById: change.performedById,
        performedByMembershipId: membershipId,
        performedLocationId: locationId,
        completedAt: fromAppointment?.start ?? change.completedAt,
      };
    }
    const data: Prisma.TreatmentPlanItemUncheckedUpdateInput = {};
    if (change.performedLocationId !== undefined) {
      // DX-305: la sede corregida, de las permitidas al usuario (DX-089; 403)
      // y viva en ESTA clínica (bajo RLS la de otra no existe; 400). FOR
      // SHARE para que no se retire a mitad; la FK compuesta es la red.
      this.tenantContext.assertLocationAllowed(change.performedLocationId);
      const [location] = await tx.$queryRaw<{ id: string }[]>`
        SELECT l."id" FROM "locations" l
         WHERE l."tenantId" = ${this.tenantContext.requireTenantId()}::uuid
           AND l."id" = ${change.performedLocationId}::uuid
           AND l."deletedAt" IS NULL
           FOR SHARE`;
      if (!location) {
        throw new BadRequestException(PERFORMED_LOCATION_NOT_FOUND_MESSAGE);
      }
      data.performedLocationId = change.performedLocationId;
    }
    const locationId =
      change.performedLocationId ?? previous.performedLocationId;
    const performerId = change.performedById ?? previous.performedById;
    if (
      performerId !== null &&
      (change.performedById !== undefined ||
        change.performedLocationId !== undefined)
    ) {
      // Quien lo realizó (el nuevo, o el de antes si cambia la sede) tiene
      // que atender en la sede que queda registrada.
      data.performedById = performerId;
      data.performedByMembershipId = await resolvePerformer(
        tx,
        this.tenantContext.requireTenantId(),
        performerId,
        locationId,
      );
    }
    if (change.completedAt !== undefined) {
      data.completedAt = change.completedAt;
      data.warrantyFrom = null;
    }
    return data;
  }

  async softDeleteItem(
    id: string,
    audit?: AuditRequestContext,
    guard?: (plan: TreatmentPlanWithItems) => void,
  ): Promise<void> {
    const tenantId = this.tenantContext.requireTenantId();
    await this.prisma.runWithTenant(async (tx) => {
      const planId = await lockPlanOfItem(tx, id);
      // DX-123: el estado del plan, releído con su fila bloqueada: un cierre
      // que confirmó mientras tanto ya está aquí (409 con su mensaje); uno
      // posterior espera a este COMMIT.
      if (guard && planId) {
        const plan = await lockedPlan(tx, planId);
        if (plan) guard(plan);
      }
      // DX-217: el alta de un retratamiento bloquea la fila del original.
      await tx.$queryRaw`
        SELECT "id" FROM "treatment_plan_items"
         WHERE "id" = ${id}::uuid FOR UPDATE`;
      await assertNoLiveRedo(tx, id);
      const existing = await tx.treatmentPlanItem.findFirst({
        where: { id, deletedAt: null },
        select: {
          id: true,
          status: true,
          catalogItemId: true,
          patientId: true,
          performedById: true,
        },
      });
      if (!existing) {
        throw new NotFoundException(
          'Ítem del plan de tratamiento no encontrado',
        );
      }

      await tx.treatmentPlanItem.update({
        where: { id },
        data: { deletedAt: new Date() },
      });
      // DX-015-bis: un DONE borrado ya no da la base de su recall: se
      // recalcula en esta misma transacción (como al sacarlo de DONE).
      if (existing.status === TreatmentPlanItemStatus.DONE) {
        const recalls = await recallsFromProcedure(tx, {
          tenantId,
          patientId: existing.patientId,
          itemId: id,
          catalogItemId: existing.catalogItemId,
          createMissing: false,
          actorId: null,
        });
        await auditRecallsFromProcedure(
          tx,
          recalls,
          id,
          existing.patientId,
          audit,
        );
      }
      // DX-566: el control pendiente de un ítem borrado se anula.
      await cancelPendingPostOpCheck(tx, {
        tenantId,
        itemId: id,
        reason: 'ITEM_DELETED',
        actorId: audit?.actor.userId ?? existing.performedById,
        audit,
      });
    });
  }

  async applyBulkDiscount(
    planId: string,
    itemIds: string[],
    decide: DecideBulkDiscount,
  ): Promise<TreatmentPlanItem[]> {
    const ids = [...new Set(itemIds)];
    return this.prisma.runWithTenant(async (tx) => {
      const plan = await lockedPlan(tx, planId);
      if (!plan) {
        throw new NotFoundException('Plan de tratamiento no encontrado');
      }
      const locked = await tx.$queryRaw<{ id: string }[]>`
        SELECT "id" FROM "treatment_plan_items"
         WHERE "id" = ANY(${ids}::uuid[])
           AND "planId" = ${planId}::uuid
           AND "deletedAt" IS NULL
         ORDER BY "id"
           FOR UPDATE`;
      if (locked.length !== ids.length) {
        throw new NotFoundException(
          'Algún ítem no existe o no es de este plan de tratamiento.',
        );
      }
      const current = await tx.treatmentPlanItem.findMany({
        where: { id: { in: ids } },
        orderBy: { id: 'asc' },
      });
      const changes = decide({ plan, items: current.map(mapItemToEntity) });
      const updated: TreatmentPlanItem[] = [];
      for (const change of changes) {
        const item = await tx.treatmentPlanItem.update({
          where: { id: change.itemId },
          data: {
            discount: change.discount,
            discountReason: change.discountReason,
            discountReasonNote: change.discountReasonNote,
            ...(change.reference ? referenceColumns(change.reference) : {}),
            ...(await discountStampData(
              tx,
              change.discountStamp,
              this.tenantContext,
            )),
          },
          include: ITEM_ATTRIBUTION_INCLUDE,
        });
        updated.push(mapItemToEntity(item));
      }
      return updated;
    });
  }
}

/**
 * Orden de bloqueos plan → ítem (DX-012). La aceptación firmada bloquea el plan
 * FOR UPDATE y después sus ítems; toda escritura de ítems bloquea antes el plan
 * (FOR SHARE: varias ediciones a la vez no se estorban) y solo después el ítem.
 * Con el orden contrario (el ítem y luego, en el trigger
 * `treatment_plan_items_locked_when_accepted`, el plan) una edición y una firma
 * simultáneas se esperaban en cruz: deadlock (40P01).
 */
async function lockPlan(
  tx: Prisma.TransactionClient,
  planId: string,
): Promise<void> {
  await tx.$queryRaw`
    SELECT "id" FROM "treatment_plans" WHERE "id" = ${planId}::uuid FOR SHARE`;
}

/**
 * Igual que `lockPlan`, para el plan del ítem `itemId`. Devuelve su id (o
 * undefined si el ítem no existe).
 */
async function lockPlanOfItem(
  tx: Prisma.TransactionClient,
  itemId: string,
): Promise<string | undefined> {
  const [plan] = await tx.$queryRaw<{ id: string }[]>`
    SELECT p."id" FROM "treatment_plans" p
      JOIN "treatment_plan_items" i ON i."planId" = p."id"
     WHERE i."id" = ${itemId}::uuid
       FOR SHARE OF p`;
  return plan?.id;
}

/**
 * BE-036: bloquea el plan (`lockPlan`) y lo RELEE en la misma transacción,
 * con sus ítems vivos y su aceptación firmada: en READ COMMITTED la lectura
 * posterior al bloqueo ve lo que confirmó quien lo tenía (p. ej. una
 * aceptación). null si no existe, está retirado o es de otra clínica.
 */
export async function lockedPlan(
  tx: Prisma.TransactionClient,
  planId: string,
): Promise<TreatmentPlanWithItems | null> {
  await lockPlan(tx, planId);
  const plan = await tx.treatmentPlan.findFirst({
    where: { id: planId, deletedAt: null },
    include: {
      items: ITEMS_WITH_ATTRIBUTION,
      acceptance: ACCEPTANCE_SUMMARY,
    },
  });
  return plan ? mapToEntityWithItems(plan) : null;
}

/** DX-217: un retratamiento cuenta mientras él y su plan sigan vivos. */
export const LIVE_REDO = {
  deletedAt: null,
  plan: { deletedAt: null, status: { notIn: ['CANCELLED', 'REJECTED'] } },
} satisfies Prisma.TreatmentPlanItemWhereInput;

/**
 * DX-217: un realizado con un retratamiento vivo no deja de estarlo ni se quita
 * (409): el retratamiento se quedaría sin cobro y sin nada que lo justifique.
 * Con la fila del original bloqueada (el alta del retratamiento la bloquea).
 */
async function assertNoLiveRedo(
  tx: Prisma.TransactionClient,
  itemId: string,
): Promise<void> {
  const redo = await tx.treatmentPlanItem.findFirst({
    where: { redoOfItemId: itemId, ...LIVE_REDO },
    select: { id: true },
  });
  if (redo) throw new ConflictException(REDO_ORIGINAL_LOCKED_MESSAGE);
}

/**
 * DX-015-bis: un `audit_event` PATIENT_RECALL por cada recall que el cambio
 * del ítem creó, movió o reactivó (no por los que el recálculo dejó igual) y
 * otro (`reason: 'EXCLUSION'`) por cada uno que la exclusión desactivó, en la
 * transacción del cambio. Sin contexto de la petición (seed), sin evento.
 */
async function auditRecallsFromProcedure(
  tx: Prisma.TransactionClient,
  outcome: ProcedureRecallOutcome,
  itemId: string,
  patientId: string,
  audit: AuditRequestContext | undefined,
): Promise<void> {
  if (!audit) return;
  await auditExclusions(tx, outcome.excluded, patientId, audit);
  for (const recall of outcome.recalls.filter((r) => r.changed)) {
    await writeAuditEvent(tx, {
      tenantId: audit.tenantId,
      locationId: audit.locationId,
      actor: {
        kind: 'user',
        userId: audit.actor.userId,
        role: audit.actor.role,
      },
      action: 'UPDATE',
      resourceType: 'PATIENT_RECALL',
      resourceId: recall.recallId,
      patient: { kind: 'patient', id: patientId },
      requestId: audit.requestId,
      ip: audit.ip,
      userAgent: audit.userAgent,
      metadata: {
        reason: 'RECALL_FROM_PROCEDURE',
        params: { itemId, recallTypeId: recall.recallTypeId },
      },
    });
  }
}

/**
 * DX-050: membresía VIVA de `userId` en esta clínica, bloqueada FOR SHARE.
 * 404 si no la hay (otra clínica, o desactivado), 400 si no atiende (solo
 * DENTIST y ADMIN) o si está restringido a sedes (DX-089) y `locationId` no es
 * una de ellas. Filtra por `tenantId` en la propia consulta (no solo por la
 * RLS), como el resto del SQL a mano.
 */
export async function resolvePerformer(
  tx: Prisma.TransactionClient,
  tenantId: string,
  userId: string,
  locationId: string | null,
): Promise<string> {
  const [member] = await tx.$queryRaw<
    { id: string; role: ClinicRole; restricted: boolean; here: boolean }[]
  >`
    SELECT m."id", m."role",
           EXISTS (SELECT 1 FROM "membership_locations" ml
                    WHERE ml."membershipId" = m."id") AS "restricted",
           EXISTS (SELECT 1 FROM "membership_locations" ml
                    WHERE ml."membershipId" = m."id"
                      AND ml."locationId" = ${locationId}::uuid) AS "here"
      FROM "clinic_memberships" m
     WHERE m."tenantId" = ${tenantId}::uuid
       AND m."userId" = ${userId}::uuid AND m."deletedAt" IS NULL
       FOR SHARE OF m`;
  if (!member) throw new NotFoundException(PERFORMER_NOT_FOUND_MESSAGE);
  if (!isAttendingRole(member.role)) {
    throw new BadRequestException(PERFORMER_NOT_ATTENDING_MESSAGE);
  }
  if (locationId !== null && member.restricted && !member.here) {
    throw new BadRequestException(PERFORMER_NOT_AT_LOCATION_MESSAGE);
  }
  return member.id;
}

/** Un lado de la atribución en la auditoría: solo ids e instante. */
function attributionSide(item: PrismaTreatmentPlanItem): AuditAttributionSide {
  return {
    performedById: item.performedById,
    locationId: item.performedLocationId,
    completedAt: item.completedAt?.toISOString() ?? null,
  };
}
