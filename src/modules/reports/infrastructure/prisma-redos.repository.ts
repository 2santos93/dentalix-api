import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { loadPeriodLocationZones } from '../../../shared/locations/location-time-zone';
import { PrismaService } from '../../../shared/prisma/prisma.service';
import { staffDisplayNameSql } from '../../../shared/staff/staff-display-name';
import { TenantContextService } from '../../../shared/tenancy/tenant-context.service';
import { civilPeriodByZone } from '../../../shared/time/civil-day';
import type { CivilPeriod } from '../domain/comparison-period';
import type { ProductionScope } from '../domain/ports/production-by-procedure-repository.port';
import type { RedosRepository } from '../domain/ports/redos-repository.port';
import type { RedoSums } from '../domain/redos';
import { inPeriod, periodWindow, utcTimestamp } from './zoned-period-sql';

interface SumsRow {
  professionalId: string | null;
  professionalName: string | null;
  catalogItemId: string;
  code: string;
  label: string;
  currency: string;
  done: bigint;
  redone: bigint;
  waived: Prisma.Decimal | null;
}

@Injectable()
export class PrismaRedosRepository implements RedosRepository {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tenantContext: TenantContextService,
  ) {}

  async aggregate(
    period: CivilPeriod,
    scope: Omit<ProductionScope, 'category'>,
  ): Promise<RedoSums[]> {
    const tenantId = this.tenantContext.requireTenantId();
    if (scope.locationIds.length === 0) return [];
    return this.prisma.runWithTenant(async (tx) => {
      // Una sede sin zona y sin realizados se ignora; con ellos, 409 (G1).
      const zones = await loadPeriodLocationZones(
        tx,
        tenantId,
        scope.locationIds,
        async (ids) =>
          (
            await tx.treatmentPlanItem.findFirst({
              where: { tenantId, performedLocationId: { in: ids } },
              select: { performedLocationId: true },
            })
          )?.performedLocationId,
      );
      const branches = civilPeriodByZone(
        period.from,
        period.to,
        zones.configured,
      );
      if (branches.length === 0) return [];
      const window = periodWindow(branches);
      // Los retratamientos son pocos: se reducen a uno por original (índice
      // parcial treatment_plan_items_tenant_redo_of_idx) y se cruzan una vez.
      const rows = await tx.$queryRaw<SumsRow[]>`
        WITH redos AS (
          SELECT DISTINCT ON (r."redoOfItemId")
                 r."redoOfItemId", r."redoWaivedAmount"
            FROM "treatment_plan_items" r
            JOIN "treatment_plans" rp
              ON rp."tenantId" = r."tenantId" AND rp."id" = r."planId"
           WHERE r."tenantId" = ${tenantId}::uuid
             AND r."redoOfItemId" IS NOT NULL
             AND r."deletedAt" IS NULL
             AND rp."deletedAt" IS NULL
             AND rp."status" NOT IN ('CANCELLED', 'REJECTED')
           ORDER BY r."redoOfItemId", r."createdAt", r."id"
        ), sums AS (
          SELECT i."performedById", i."catalogItemId", p."currency",
                 count(*) AS "done",
                 count(x."redoOfItemId") AS "redone",
                 sum(x."redoWaivedAmount") AS "waived"
            FROM "treatment_plan_items" i
            JOIN "treatment_plans" p
              ON p."tenantId" = i."tenantId" AND p."id" = i."planId"
            LEFT JOIN redos x ON x."redoOfItemId" = i."id"
           WHERE i."tenantId" = ${tenantId}::uuid
             AND i."status" = 'DONE'
             AND i."deletedAt" IS NULL
             AND p."deletedAt" IS NULL
             ${scope.professionalId !== undefined ? Prisma.sql`AND i."performedById" = ${scope.professionalId}::uuid` : Prisma.empty}
             AND i."completedAt" >= ${utcTimestamp(window.start)}
             AND i."completedAt" < ${utcTimestamp(window.end)}
             AND ${inPeriod(Prisma.sql`i."performedLocationId"`, Prisma.sql`i."completedAt"`, branches)}
           GROUP BY 1, 2, 3
        )
        SELECT s."performedById" AS "professionalId",
               ${staffDisplayNameSql(Prisma.sql`u."id"`, Prisma.sql`u."fullName"`, Prisma.sql`${tenantId}::uuid`)} AS "professionalName",
               s."catalogItemId", c."code", c."labelEs" AS "label",
               s."currency", s."done", s."redone", s."waived"
          FROM sums s
          JOIN "dental_catalog_items" c
            ON c."tenantId" = ${tenantId}::uuid AND c."id" = s."catalogItemId"
          LEFT JOIN "users" u ON u."id" = s."performedById"`;
      return rows.map((r) => ({
        ...r,
        done: Number(r.done),
        redone: Number(r.redone),
        waived: r.waived?.toNumber() ?? 0,
      }));
    });
  }
}
