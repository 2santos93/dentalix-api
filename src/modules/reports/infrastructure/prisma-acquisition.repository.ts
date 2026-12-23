import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../shared/prisma/prisma.service';
import { TenantContextService } from '../../../shared/tenancy/tenant-context.service';
import type { AllowedLocations } from '../../../shared/tenancy/location-access';
import type { CivilPeriod } from '../domain/comparison-period';
import type {
  AcquisitionAggregate,
  AcquisitionLocation,
  AcquisitionRepository,
  AcquisitionScope,
} from '../domain/ports/acquisition-repository.port';
import { loadAcquisitionCohort } from './acquisition-cohort-sql';
import { inPeriod } from './zoned-period-sql';

interface Row {
  kind: 'SOURCE' | 'SOURCE_AMOUNT' | 'REFERRER' | 'REFERRER_AMOUNT';
  key: string | null;
  currency: string | null;
  n: bigint | null;
  paying: bigint | null;
  amount: Prisma.Decimal | null;
}

const count = (value: bigint | null): number => Number(value ?? 0);

/**
 * Lecturas de «Captación» (DX-172), con el tenant explícito además de la RLS,
 * en UNA transacción REPEATABLE READ: el catálogo, UNA consulta agregada y
 * los nombres de los referentes del top (un IN de como mucho 10 ids). Sin
 * N+1: nada se consulta por paciente ni por fuente desde la aplicación.
 *
 * La consulta (CTE):
 *  1-3. `cand`, `placed` y `newp`: los pacientes nuevos del período y del
 *     alcance (`loadAcquisitionCohort`).
 *  4. `paid`: sus abonos vivos (`deletedAt` NULL: los anulados no cuentan)
 *     con `paidAt` en el período (día civil de la sede del abono) y en las
 *     sedes del alcance, por paciente y moneda (`payments` (tenantId,
 *     patientId)).
 *  5. Por fuente (pacientes nuevos y con abonos), por fuente y moneda, y el
 *     top de referentes por pacientes nuevos que recomendaron.
 */
@Injectable()
export class PrismaAcquisitionRepository implements AcquisitionRepository {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tenantContext: TenantContextService,
  ) {}

  async listLocations(
    allowed: AllowedLocations,
  ): Promise<AcquisitionLocation[]> {
    const tenantId = this.tenantContext.requireTenantId();
    return this.prisma.runWithTenant((tx) =>
      tx.location.findMany({
        where: {
          tenantId,
          deletedAt: null,
          ...(allowed === 'ALL' ? {} : { id: { in: [...allowed] } }),
        },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: { id: true, name: true, isActive: true },
      }),
    );
  }

  async locationInClinic(locationId: string): Promise<boolean> {
    const tenantId = this.tenantContext.requireTenantId();
    const found = await this.prisma.runWithTenant((tx) =>
      tx.location.findFirst({
        where: { tenantId, id: locationId, deletedAt: null },
        select: { id: true },
      }),
    );
    return found !== null;
  }

  async aggregate(
    period: CivilPeriod,
    scope: AcquisitionScope,
    topReferrers: number,
  ): Promise<AcquisitionAggregate> {
    const tenantId = this.tenantContext.requireTenantId();
    return this.prisma.runWithTenant(
      async (tx) => {
        await tx.$queryRaw`SELECT public.dx_patient_sources_ensure(${tenantId}::uuid)`;
        const catalog = await tx.patientSource.findMany({
          where: { tenantId },
          orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }, { id: 'asc' }],
          select: {
            id: true,
            name: true,
            kind: true,
            isActive: true,
            sortOrder: true,
          },
        });
        const empty: AcquisitionAggregate = {
          catalog,
          sums: [],
          sourceAmounts: [],
          referrers: [],
          referrerAmounts: [],
        };

        const cohort = await loadAcquisitionCohort(
          tx,
          tenantId,
          period,
          scope,
          catalog.map((c) => c.id),
        );
        if (!cohort) return empty;
        const { branches } = cohort;

        const rows = await tx.$queryRaw<Row[]>`
          WITH ${cohort.ctes},
          paid AS (
            SELECT pay."patientId", pay."currency", sum(pay."amount") AS "amount"
              FROM newp n
              JOIN "payments" pay
                ON pay."tenantId" = ${tenantId}::uuid AND pay."patientId" = n."id"
             WHERE pay."deletedAt" IS NULL
               AND ${inPeriod(Prisma.sql`pay."locationId"`, Prisma.sql`pay."paidAt"`, branches)}
             GROUP BY 1, 2
          ),
          top AS (
            SELECT n."referredByPatientId" AS "id", count(*) AS "n"
              FROM newp n
             WHERE n."referredByPatientId" IS NOT NULL
             GROUP BY 1
             ORDER BY 2 DESC, 1
             LIMIT ${topReferrers}
          )
          SELECT 'SOURCE' AS "kind", n."sourceId"::text AS "key", NULL::text AS "currency",
                 count(*) AS "n", count(pp."patientId") AS "paying",
                 NULL::numeric AS "amount"
            FROM newp n
            LEFT JOIN (SELECT DISTINCT x."patientId" FROM paid x) pp ON pp."patientId" = n."id"
           GROUP BY n."sourceId"
          UNION ALL
          SELECT 'SOURCE_AMOUNT', n."sourceId"::text, x."currency", NULL, NULL, sum(x."amount")
            FROM newp n JOIN paid x ON x."patientId" = n."id"
           GROUP BY n."sourceId", x."currency"
          UNION ALL
          SELECT 'REFERRER', t."id"::text, NULL, t."n", NULL, NULL FROM top t
          UNION ALL
          SELECT 'REFERRER_AMOUNT', n."referredByPatientId"::text, x."currency", NULL, NULL, sum(x."amount")
            FROM newp n
            JOIN top t ON t."id" = n."referredByPatientId"
            JOIN paid x ON x."patientId" = n."id"
           GROUP BY n."referredByPatientId", x."currency"`;

        const top = rows.filter((r) => r.kind === 'REFERRER' && r.key);
        const names = top.length
          ? await tx.patient.findMany({
              where: { tenantId, id: { in: top.map((r) => r.key as string) } },
              select: {
                id: true,
                firstName: true,
                lastName: true,
                patientCode: true,
              },
            })
          : [];
        const nameOf = new Map(names.map((p) => [p.id, p]));
        return {
          catalog,
          sums: rows
            .filter((r) => r.kind === 'SOURCE')
            .map((r) => ({
              sourceId: r.key,
              newPatients: count(r.n),
              payingPatients: count(r.paying),
            })),
          sourceAmounts: rows
            .filter((r) => r.kind === 'SOURCE_AMOUNT')
            .map((r) => ({
              sourceId: r.key,
              currency: r.currency as string,
              amount: r.amount?.toNumber() ?? 0,
            })),
          referrers: top.flatMap((r) => {
            const p = nameOf.get(r.key as string);
            return p
              ? [
                  {
                    patientId: p.id,
                    fullName: `${p.firstName} ${p.lastName}`.trim(),
                    patientCode: String(p.patientCode),
                    referred: count(r.n),
                  },
                ]
              : [];
          }),
          referrerAmounts: rows
            .filter((r) => r.kind === 'REFERRER_AMOUNT')
            .map((r) => ({
              patientId: r.key as string,
              currency: r.currency as string,
              amount: r.amount?.toNumber() ?? 0,
            })),
        };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }
}
