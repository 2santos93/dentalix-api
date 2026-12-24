import { isValidTimeZone } from '../../../../shared/time/civil-day';
import { Injectable } from '@nestjs/common';
import { Prisma, TreatmentPlanItemStatus } from '@prisma/client';
import { phoneRegionOrNull } from '../../../../shared/phone/phone-number';
import { PrismaService } from '../../../../shared/prisma/prisma.service';
import { TenantContextService } from '../../../../shared/tenancy/tenant-context.service';
import type {
  AlternativeSource,
  NewAlternative,
  PendingFollowUpQuery,
  PendingFollowUpRow,
  PlanOptionsRepository,
} from '../../domain/ports/plan-options-repository.port';
import type { TreatmentPlan } from '../../domain/entities/treatment-plan.entity';
import {
  ACCEPTANCE_SUMMARY,
  mapToEntity,
  mapToEntityWithItems,
} from './prisma-treatment-plan.repository';
import { lockPlanGroup } from './plan-option-group';

interface FollowUpSqlRow {
  planId: string;
  patientId: string;
  patientFirstName: string;
  patientLastName: string;
  patientPhone: string | null;
  presentedLocationPhoneRegion: string | null;
  optionGroupId: string | null;
  optionLabel: string | null;
  presentedAt: Date;
  presentedLocationId: string;
  presentedLocationTimeZone: string | null;
  quoteValidUntil: string | null;
  currency: string;
  total: Prisma.Decimal;
  itemCount: number;
  followUpLastStep: number | null;
  followUpLastStatus: 'SENT' | 'SKIPPED' | null;
  followUpLastReason: string | null;
  followUpLastSentAt: Date | null;
  followUpPaused: boolean;
}

/**
 * Alternativas de un plan y presupuestos por seguir (DX-040). Todo bajo
 * `runWithTenant` (RLS de treatment_plans, treatment_plan_items, patients y
 * appointments): nada de otra clínica existe aquí. El grupo, además, lo
 * garantiza la base con la FK compuesta (tenantId, optionGroupId, patientId).
 */
@Injectable()
export class PrismaPlanOptionsRepository implements PlanOptionsRepository {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tenantContext: TenantContextService,
  ) {}

  createAlternative(
    sourcePlanId: string,
    decide: (source: AlternativeSource) => NewAlternative,
  ): Promise<TreatmentPlan | null> {
    const tenantId = this.tenantContext.requireTenantId();
    return this.prisma.runWithTenant(async (tx) => {
      // El grupo bloqueado: una aceptación simultánea de otra opción espera a
      // que exista la alternativa (y la rechaza), o la alternativa espera a la
      // aceptación (y ve el grupo cerrado: 409).
      const locked = await lockPlanGroup(tx, sourcePlanId);
      if (!locked) return null;
      const source = await tx.treatmentPlan.findFirst({
        where: { id: sourcePlanId, deletedAt: null },
        include: {
          items: {
            where: { deletedAt: null },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          },
          acceptance: ACCEPTANCE_SUMMARY,
        },
      });
      if (!source) return null;
      const siblings = locked.optionGroupId
        ? await tx.treatmentPlan.findMany({
            where: {
              optionGroupId: locked.optionGroupId,
              id: { not: sourcePlanId },
              deletedAt: null,
            },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          })
        : [];

      const decision = decide({
        plan: mapToEntityWithItems(source),
        siblings: siblings.map(mapToEntity),
      });

      // Un plan suelto abre el grupo: el grupo es su propio id.
      const groupId = source.optionGroupId ?? source.id;
      await tx.treatmentPlan.update({
        where: { id: source.id },
        data: { optionGroupId: groupId, optionLabel: decision.sourceLabel },
      });
      const created = await tx.treatmentPlan.create({
        data: {
          tenantId,
          patientId: source.patientId,
          currency: source.currency,
          visitIntervals: source.visitIntervals ?? {},
          notes: source.notes,
          createdById: decision.createdById,
          optionGroupId: groupId,
          optionLabel: decision.label,
        },
      });
      if (source.items.length > 0) {
        await tx.treatmentPlanItem.createMany({
          data: source.items.map((item) => ({
            tenantId,
            planId: created.id,
            visit: item.visit,
            visitLabel: item.visitLabel,
            toothNumber: item.toothNumber,
            surfaces: item.surfaces,
            catalogItemId: item.catalogItemId,
            // SEC-041: la referencia de la rebaja de precio viaja con el ítem.
            catalogPrice: item.catalogPrice,
            // DX-105: la foto del precio viaja tal cual; no se re-resuelve.
            basePrice: item.basePrice,
            // DX-502: con la moneda del catálogo de su alta.
            catalogCurrency: item.catalogCurrency,
            priceSource: item.priceSource,
            // DX-513-bis: la foto de la referencia (y su tasa) viaja tal cual:
            // la moneda del plan es la misma.
            referenceCurrency: item.referenceCurrency,
            referencePriceInPlan: item.referencePriceInPlan,
            basePriceInPlan: item.basePriceInPlan,
            referenceRateFrom: item.referenceRateFrom,
            referenceRateTo: item.referenceRateTo,
            referenceRateSource: item.referenceRateSource,
            referenceRateDate: item.referenceRateDate,
            agreementId: item.agreementId,
            agreementName: item.agreementName,
            // DX-206: es el mismo tratamiento: el cupo del grupo cuenta una vez.
            membershipId: item.membershipId,
            membershipYear: item.membershipYear,
            pricingLocationId: item.pricingLocationId,
            // SEC-047: el autor del alta viaja con la foto del precio.
            createdById: item.createdById,
            price: item.price,
            discount: item.discount,
            // DX-204: la alternativa copia el descuento tal como se dio.
            discountReason: item.discountReason,
            discountReasonNote: item.discountReasonNote,
            discountById: item.discountById,
            discountAt: item.discountAt,
            discountLocationId: item.discountLocationId,
            // DX-217: un retratamiento sigue siéndolo en la alternativa.
            redoOfItemId: item.redoOfItemId,
            redoReason: item.redoReason,
            redoReasonNote: item.redoReasonNote,
            redoWaivedAmount: item.redoWaivedAmount,
            redoCourtesy: item.redoCourtesy,
            notes: item.notes,
            status: TreatmentPlanItemStatus.PROPOSED,
          })),
        });
      }
      return mapToEntity(created);
    });
  }

  listPendingFollowUp(
    query: PendingFollowUpQuery,
  ): Promise<{ rows: PendingFollowUpRow[]; total: number }> {
    // La sede del request o, sin ella, las permitidas al miembro (DX-089). Sin
    // restricción ni cabecera = vista consolidada de toda la clínica.
    const scopeIds = this.tenantContext.scopeLocationIds();
    const locationFilter = scopeIds
      ? Prisma.sql`AND p."presentedLocationId" = ANY(${scopeIds}::uuid[])`
      : Prisma.empty;
    // Sin cita FUTURA y viva (agendada o confirmada) del paciente, en
    // cualquier sede: si ya vuelve, no hace falta llamarlo. Ni una en curso
    // (DX-200: está en la clínica ahora mismo, aunque su hora ya pasara).
    const where = Prisma.sql`
      p."status" = 'PRESENTED'
      AND p."deletedAt" IS NULL
      AND p."presentedAt" <= ${query.presentedBefore}
      ${locationFilter}
      AND pa."deletedAt" IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM "appointments" a
         WHERE a."patientId" = p."patientId"
           AND a."deletedAt" IS NULL
           AND (
             (a."status" IN ('SCHEDULED', 'CONFIRMED') AND a."start" > ${query.now})
             OR a."status" IN ('ARRIVED', 'IN_CHAIR', 'READY_FOR_CHECKOUT')
           )
      )`;
    const offset = (query.page - 1) * query.pageSize;
    // D2: se pagina por GRUPO de opciones (las alternativas A/B de un plan;
    // un plan suelto es su propio grupo), no por opción: una conversación
    // con el paciente nunca se parte entre dos páginas, y `total` cuenta
    // conversaciones por seguir (lo que Inicio llama «Presupuestos por
    // seguir»). Orden: el grupo por su presentación MÁS antigua (la que
    // decide a quién llamar primero); dentro, cada opción por la suya.
    const groupKey = Prisma.sql`coalesce(p."optionGroupId", p."id")`;

    return this.prisma.runWithTenant(
      async (tx) => {
        const [{ total }] = await tx.$queryRaw<{ total: number }[]>`
          SELECT count(DISTINCT ${groupKey})::int AS "total"
            FROM "treatment_plans" p
            JOIN "patients" pa ON pa."id" = p."patientId"
           WHERE ${where}`;
        const rows = await tx.$queryRaw<FollowUpSqlRow[]>`
          WITH "groups" AS (
            SELECT ${groupKey} AS "groupKey",
                   min(p."presentedAt") AS "firstPresentedAt"
              FROM "treatment_plans" p
              JOIN "patients" pa ON pa."id" = p."patientId"
             WHERE ${where}
             GROUP BY 1
             ORDER BY 2 ASC, 1 ASC
             LIMIT ${query.pageSize} OFFSET ${offset}
          )
          SELECT p."id" AS "planId",
                 p."patientId",
                 pa."firstName" AS "patientFirstName",
                 pa."lastName" AS "patientLastName",
                 pa."phone" AS "patientPhone",
                 lo."defaultPhoneRegion" AS "presentedLocationPhoneRegion",
                 p."optionGroupId",
                 p."optionLabel",
                 p."presentedAt",
                 p."presentedLocationId",
                 lo."timeZone" AS "presentedLocationTimeZone",
                 -- DX-379: el día civil tal cual (DATE sin zona), como texto.
                 to_char(p."quoteValidUntil", 'YYYY-MM-DD') AS "quoteValidUntil",
                 p."currency",
                 coalesce(sum(i."price" - i."discount"), 0) AS "total",
                 count(i."id")::int AS "itemCount",
                 -- DX-561: el último paso del seguimiento del grupo y la pausa.
                 fu."step"::int AS "followUpLastStep",
                 fu."status"::text AS "followUpLastStatus",
                 fu."reason"::text AS "followUpLastReason",
                 (SELECT max(m."sentAt") FROM "quote_follow_up_messages" m
                   WHERE m."groupId" = g."groupKey" AND m."status" = 'SENT')
                   AS "followUpLastSentAt",
                 EXISTS (SELECT 1 FROM "treatment_plans" pp
                          WHERE coalesce(pp."optionGroupId", pp."id") = g."groupKey"
                            AND pp."deletedAt" IS NULL
                            AND pp."quoteFollowUpPausedAt" IS NOT NULL)
                   AS "followUpPaused"
            FROM "treatment_plans" p
            JOIN "groups" g ON g."groupKey" = ${groupKey}
            LEFT JOIN LATERAL (
              SELECT m."step", m."status", m."reason"
                FROM "quote_follow_up_messages" m
               WHERE m."groupId" = g."groupKey"
               ORDER BY m."step" DESC
               LIMIT 1
            ) fu ON true
            JOIN "patients" pa ON pa."id" = p."patientId"
            -- La sede de la presentación, también si se retiró (DX-329, m17).
            LEFT JOIN "locations" lo ON lo."id" = p."presentedLocationId"
            LEFT JOIN "treatment_plan_items" i
              ON i."planId" = p."id" AND i."deletedAt" IS NULL
           WHERE ${where}
           GROUP BY p."id", pa."id", lo."id", g."groupKey", g."firstPresentedAt",
                    fu."step", fu."status", fu."reason"
           ORDER BY g."firstPresentedAt" ASC, g."groupKey" ASC,
                    p."presentedAt" ASC, p."id" ASC`;
        return {
          total,
          rows: rows.map(
            ({
              followUpLastStep,
              followUpLastStatus,
              followUpLastReason,
              followUpLastSentAt,
              followUpPaused,
              ...row
            }) => ({
              ...row,
              followUp: {
                lastStep: followUpLastStep,
                lastSentAt: followUpLastSentAt,
                lastStatus: followUpLastStatus,
                lastReason: followUpLastReason,
                paused: followUpPaused,
              },
              presentedLocationPhoneRegion: phoneRegionOrNull(
                row.presentedLocationPhoneRegion,
              ),
              presentedLocationTimeZone:
                row.presentedLocationTimeZone &&
                isValidTimeZone(row.presentedLocationTimeZone)
                  ? row.presentedLocationTimeZone
                  : null,
              total: row.total.toNumber(),
            }),
          ),
        };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }
}
