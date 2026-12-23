import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../../shared/prisma/prisma.service';
import {
  membershipDisplayName,
  membershipNameSelect,
} from '../../../../shared/staff/staff-display-name';
import { TenantContextService } from '../../../../shared/tenancy/tenant-context.service';
import type { IdempotencyRequest } from '../../../../shared/validation/idempotent-create';
import type { TreatmentPlanItem } from '../../domain/entities/treatment-plan-item.entity';
import type { TreatmentPlanWithItems } from '../../domain/entities/treatment-plan.entity';
import {
  REDO_ALREADY_EXISTS_MESSAGE,
  REDO_NOT_DONE_MESSAGE,
  REDO_PLAN_CHANGED_MESSAGE,
} from '../../domain/plan-item-redo';
import type {
  NewRedo,
  PlanRedoRepository,
  PlanWarrantyRows,
  RedoSource,
} from '../../domain/ports/plan-redo-repository.port';
import { PLAN_ITEM_NOT_FOUND_MESSAGE } from '../../domain/treatment-plan-messages';
import {
  lockedPlan,
  mapItemToEntity,
  referenceColumns,
} from './prisma-treatment-plan.repository';

/** Un retratamiento cuenta mientras él y su plan sigan vivos. */
const LIVE_REDO = {
  deletedAt: null,
  plan: { deletedAt: null, status: { notIn: ['CANCELLED', 'REJECTED'] } },
} satisfies Prisma.TreatmentPlanItemWhereInput;

const PERFORMED_AT = {
  performedLocation: { select: { id: true, timeZone: true } },
} satisfies Prisma.TreatmentPlanItemInclude;

@Injectable()
export class PrismaPlanRedoRepository implements PlanRedoRepository {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tenantContext: TenantContextService,
  ) {}

  async findSource(planId: string, itemId: string): Promise<RedoSource | null> {
    const tenantId = this.tenantContext.requireTenantId();
    return this.prisma.runWithTenant(async (tx) => {
      const item = await tx.treatmentPlanItem.findFirst({
        where: {
          tenantId,
          id: itemId,
          planId,
          deletedAt: null,
          plan: { deletedAt: null },
        },
        include: {
          ...PERFORMED_AT,
          plan: { select: { currency: true, patientId: true } },
          redos: { where: LIVE_REDO, select: { id: true }, take: 1 },
        },
      });
      if (!item) return null;
      const catalog = await tx.dentalCatalogItem.findFirst({
        where: { tenantId, id: item.catalogItemId },
        select: { warrantyMonths: true },
      });
      return {
        patientId: item.plan.patientId,
        currency: item.plan.currency,
        status: item.status,
        toothNumber: item.toothNumber,
        surfaces: item.surfaces,
        catalogItemId: item.catalogItemId,
        completedAt: item.completedAt,
        warrantyMonths: catalog?.warrantyMonths ?? null,
        location: item.performedLocation,
        value: (
          item.redoWaivedAmount ?? item.price.minus(item.discount)
        ).toNumber(),
        hasLiveRedo: item.redos.length > 0,
      };
    });
  }

  async create(
    planId: string,
    itemId: string,
    redo: NewRedo,
    editable: (plan: TreatmentPlanWithItems) => void,
    idempotency?: IdempotencyRequest,
  ): Promise<TreatmentPlanItem> {
    const tenantId = this.tenantContext.requireTenantId();
    const item = await this.prisma.runWithTenant(async (tx) => {
      const { plan, targetPlanId } = await this.targetPlan(
        tx,
        tenantId,
        planId,
        editable,
        redo.createdById,
      );
      // Plan → ítem, el orden de bloqueo de DX-012. Con la fila del original
      // bloqueada, dos altas a la vez no crean dos retratamientos.
      await tx.$queryRaw`
        SELECT "id" FROM "treatment_plan_items"
         WHERE "tenantId" = ${tenantId}::uuid AND "id" = ${itemId}::uuid
         FOR UPDATE`;
      const original = await tx.treatmentPlanItem.findFirst({
        where: { tenantId, id: itemId, planId, deletedAt: null },
        include: { redos: { where: LIVE_REDO, select: { id: true }, take: 1 } },
      });
      if (!original) throw new NotFoundException(PLAN_ITEM_NOT_FOUND_MESSAGE);
      if (original.status !== 'DONE') {
        throw new BadRequestException(REDO_NOT_DONE_MESSAGE);
      }
      if (original.redos.length > 0) {
        throw new ConflictException(REDO_ALREADY_EXISTS_MESSAGE);
      }
      const { stamp, charged } = redo;
      return tx.treatmentPlanItem.create({
        data: {
          tenantId,
          planId: targetPlanId ?? plan.id,
          patientId: plan.patientId,
          toothNumber: original.toothNumber,
          surfaces: original.surfaces,
          catalogItemId: original.catalogItemId,
          price: charged?.price ?? 0,
          ...(charged
            ? {
                catalogPrice: charged.catalogPrice,
                basePrice: charged.pricing.basePrice,
                catalogCurrency: charged.pricing.catalogCurrency,
                priceSource: charged.pricing.priceSource,
                ...referenceColumns(charged.pricing.reference),
                agreementId: charged.pricing.agreementId,
                agreementName: charged.pricing.agreementName,
                pricingLocationId: charged.pricing.pricingLocationId,
              }
            : {}),
          createdById: redo.createdById,
          redoOfItemId: original.id,
          redoReason: stamp.reason,
          redoReasonNote: stamp.reasonNote,
          redoWaivedAmount: stamp.waivedAmount,
          redoCourtesy: stamp.courtesy,
          idempotencyKey: idempotency?.key ?? null,
          idempotencyFingerprint: idempotency?.fingerprint ?? null,
        },
      });
    });
    return mapItemToEntity(item);
  }

  /** El plan del original (bloqueado) y el plan donde va el retratamiento. */
  private async targetPlan(
    tx: Prisma.TransactionClient,
    tenantId: string,
    planId: string,
    editable: (plan: TreatmentPlanWithItems) => void,
    createdById: string,
  ): Promise<{ plan: TreatmentPlanWithItems; targetPlanId: string | null }> {
    const plan = await lockedPlan(tx, planId);
    if (!plan) throw new NotFoundException(PLAN_ITEM_NOT_FOUND_MESSAGE);
    if (isEditable(plan, editable)) return { plan, targetPlanId: null };
    const candidate = await tx.treatmentPlan.findFirst({
      where: {
        tenantId,
        patientId: plan.patientId,
        id: { not: planId },
        deletedAt: null,
        currency: plan.currency,
        status: { in: ['DRAFT', 'ACCEPTED'] },
        optionGroupId: null,
        acceptance: { is: null },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { id: true },
    });
    if (candidate) {
      const target = await lockedPlan(tx, candidate.id);
      if (
        !target ||
        target.currency !== plan.currency ||
        !isEditable(target, editable)
      ) {
        throw new ConflictException(REDO_PLAN_CHANGED_MESSAGE);
      }
      return { plan, targetPlanId: target.id };
    }
    const created = await tx.treatmentPlan.create({
      data: {
        tenantId,
        patientId: plan.patientId,
        currency: plan.currency,
        createdById,
      },
      select: { id: true },
    });
    return { plan, targetPlanId: created.id };
  }

  async warranties(planId: string): Promise<PlanWarrantyRows | null> {
    const tenantId = this.tenantContext.requireTenantId();
    return this.prisma.runWithTenant(async (tx) => {
      const plan = await tx.treatmentPlan.findFirst({
        where: { tenantId, id: planId, deletedAt: null },
        select: { id: true },
      });
      if (!plan) return null;
      const items = await tx.treatmentPlanItem.findMany({
        where: {
          tenantId,
          planId,
          deletedAt: null,
          OR: [{ status: 'DONE' }, { redoOfItemId: { not: null } }],
        },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        include: {
          ...PERFORMED_AT,
          redos: {
            where: LIVE_REDO,
            select: { id: true, planId: true },
            orderBy: { createdAt: 'asc' },
            take: 1,
          },
          redoOf: {
            include: {
              ...PERFORMED_AT,
              performedByMembership: { select: membershipNameSelect },
            },
          },
        },
      });
      const catalog = new Map(
        (
          await tx.dentalCatalogItem.findMany({
            where: {
              tenantId,
              id: {
                in: [
                  ...new Set(
                    items.flatMap((i) => [
                      i.catalogItemId,
                      ...(i.redoOf ? [i.redoOf.catalogItemId] : []),
                    ]),
                  ),
                ],
              },
            },
            select: {
              id: true,
              labelEs: true,
              warrantyMonths: true,
              warrantyConditions: true,
            },
          })
        ).map((c) => [c.id, c]),
      );
      return {
        done: items
          .filter((i) => i.status === 'DONE')
          .map((i) => {
            const procedure = catalog.get(i.catalogItemId);
            const [redo] = i.redos;
            return {
              itemId: i.id,
              completedAt: i.completedAt,
              timeZone: i.performedLocation?.timeZone ?? null,
              warrantyMonths: procedure?.warrantyMonths ?? null,
              warrantyConditions: procedure?.warrantyConditions ?? null,
              redo: redo ? { itemId: redo.id, planId: redo.planId } : null,
            };
          }),
        redos: items.flatMap((i) =>
          i.redoOf && i.redoReason
            ? [
                {
                  itemId: i.id,
                  reason: i.redoReason,
                  reasonNote: i.redoReasonNote,
                  courtesy: i.redoCourtesy,
                  original: {
                    itemId: i.redoOf.id,
                    planId: i.redoOf.planId,
                    procedureName:
                      catalog.get(i.redoOf.catalogItemId)?.labelEs ?? '',
                    completedAt: i.redoOf.completedAt,
                    timeZone: i.redoOf.performedLocation?.timeZone ?? null,
                    performedByName: membershipDisplayName(
                      i.redoOf.performedByMembership,
                    ),
                  },
                },
              ]
            : [],
        ),
      };
    });
  }
}

/** ¿Pasa el plan la misma regla que un ítem nuevo? Otro error se propaga. */
function isEditable(
  plan: TreatmentPlanWithItems,
  editable: (plan: TreatmentPlanWithItems) => void,
): boolean {
  try {
    editable(plan);
    return true;
  } catch (error) {
    if (error instanceof ConflictException) return false;
    throw error;
  }
}
