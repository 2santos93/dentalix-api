import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { resolveReferenceLocation } from '../../../shared/locations/reference-location';
import { PrismaService } from '../../../shared/prisma/prisma.service';
import { TenantContextService } from '../../../shared/tenancy/tenant-context.service';
import { LEAD_CHANNEL_SOURCE_KEY } from '../../patient-sources/domain/patient-source';
import { monthOf } from '../domain/acquisition-investment';
import type { CivilPeriod } from '../domain/comparison-period';
import type { AcquisitionScope } from '../domain/ports/acquisition-repository.port';
import type {
  AcquisitionReturnAggregate,
  AcquisitionReturnRepository,
} from '../domain/ports/acquisition-return-repository.port';
import { loadAcquisitionCohort } from './acquisition-cohort-sql';
import { inPeriod } from './zoned-period-sql';

interface Row {
  kind: 'NEW' | 'PAID' | 'LEAD';
  /** La fuente; en LEAD, el canal del prospecto. */
  key: string | null;
  n: bigint | null;
  currency: string | null;
  amount: Prisma.Decimal | null;
  paidOn: string | null;
  rateCurrency: string | null;
  rateFrom: Prisma.Decimal | null;
  rateTo: Prisma.Decimal | null;
}

const monthDay = (day: string): Date =>
  new Date(`${monthOf(day)}-01T00:00:00.000Z`);

/**
 * Lecturas del retorno de la captación (DX-557), con el tenant explícito
 * además de la RLS y en UNA transacción REPEATABLE READ. Los pacientes nuevos
 * son los de «Captación» (la misma consulta); sus abonos vivos del período
 * salen agrupados por fuente, moneda, día y tasa congelada, para que la
 * aplicación convierta cada grupo con la suya.
 */
@Injectable()
export class PrismaAcquisitionReturnRepository implements AcquisitionReturnRepository {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tenantContext: TenantContextService,
  ) {}

  async aggregate(
    period: CivilPeriod,
    scope: AcquisitionScope,
    locationId: string | null,
  ): Promise<AcquisitionReturnAggregate> {
    const tenantId = this.tenantContext.requireTenantId();
    return this.prisma.runWithTenant(
      async (tx) => {
        await tx.$queryRaw`SELECT public.dx_patient_sources_ensure(${tenantId}::uuid)`;
        const reference = await resolveReferenceLocation(
          tx,
          tenantId,
          locationId,
        );
        const catalog = await tx.patientSource.findMany({
          where: { tenantId },
          orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }, { id: 'asc' }],
          select: { id: true, name: true, isActive: true, systemKey: true },
        });
        const spends = await tx.acquisitionSpend.findMany({
          where: {
            tenantId,
            month: { gte: monthDay(period.from), lte: monthDay(period.to) },
            amount: { gt: 0 },
            OR: [
              { locationId: { in: scope.locationIds } },
              { locationId: null },
            ],
          },
          orderBy: [{ month: 'asc' }, { id: 'asc' }],
          select: {
            sourceId: true,
            locationId: true,
            month: true,
            amount: true,
            currency: true,
          },
        });
        // Lo de toda la clínica solo cuenta en la vista de toda la clínica:
        // repartirlo entre sedes sería inventarse una cifra.
        const included = spends.filter(
          (s) => s.locationId !== null || scope.includeWithoutLocation,
        );
        const cohort = await loadAcquisitionCohort(
          tx,
          tenantId,
          period,
          scope,
          catalog.map((c) => c.id),
        );
        const rows = cohort
          ? await tx.$queryRaw<Row[]>`
          WITH ${cohort.ctes},
          paid AS (
            SELECT n."sourceId", pay."currency", pay."amount",
                   to_char((pay."paidAt" AT TIME ZONE 'UTC') AT TIME ZONE l."timeZone", 'YYYY-MM-DD') AS "paidOn",
                   pay."exchangeRateCurrency", pay."exchangeRateFrom", pay."exchangeRateTo"
              FROM newp n
              JOIN "payments" pay
                ON pay."tenantId" = ${tenantId}::uuid AND pay."patientId" = n."id"
              JOIN "locations" l
                ON l."tenantId" = pay."tenantId" AND l."id" = pay."locationId"
             WHERE pay."deletedAt" IS NULL
               AND ${inPeriod(Prisma.sql`pay."locationId"`, Prisma.sql`pay."paidAt"`, cohort.branches)}
          )
          SELECT 'NEW' AS "kind", n."sourceId"::text AS "key", count(*) AS "n",
                 NULL::text AS "currency", NULL::numeric AS "amount", NULL::text AS "paidOn",
                 NULL::text AS "rateCurrency", NULL::numeric AS "rateFrom", NULL::numeric AS "rateTo"
            FROM newp n
           GROUP BY n."sourceId"
          UNION ALL
          SELECT 'PAID', p."sourceId"::text, NULL, p."currency", sum(p."amount"), p."paidOn",
                 p."exchangeRateCurrency", p."exchangeRateFrom", p."exchangeRateTo"
            FROM paid p
           GROUP BY p."sourceId", p."currency", p."paidOn", p."exchangeRateCurrency",
                    p."exchangeRateFrom", p."exchangeRateTo"
          UNION ALL
          SELECT 'LEAD', ld."channel"::text, count(*), NULL, NULL, NULL, NULL, NULL, NULL
            FROM "leads" ld
           WHERE ld."tenantId" = ${tenantId}::uuid
             AND ${inPeriod(Prisma.sql`ld."locationId"`, Prisma.sql`ld."createdAt"`, cohort.branches)}
           GROUP BY ld."channel"`
          : [];
        const sourceOfKey = new Map(catalog.map((c) => [c.systemKey, c.id]));
        const sourceOfChannel = (channel: string): string | null => {
          const key = LEAD_CHANNEL_SOURCE_KEY[channel] ?? null;
          return key === null ? null : (sourceOfKey.get(key) ?? null);
        };
        return {
          reference: {
            currency: reference.currency,
            timeZone: reference.timeZone,
          },
          sources: catalog.map(({ id, name, isActive }) => ({
            id,
            name,
            isActive,
          })),
          spends: included.map((s) => ({
            sourceId: s.sourceId,
            month: monthOf(s.month.toISOString()),
            currency: s.currency,
            amount: s.amount.toNumber(),
          })),
          clinicWideExcluded: included.length < spends.length,
          newPatients: rows
            .filter((r) => r.kind === 'NEW')
            .map((r) => ({ sourceId: r.key, count: Number(r.n) })),
          leads: rows
            .filter((r) => r.kind === 'LEAD')
            .map((r) => ({
              sourceId: sourceOfChannel(r.key as string),
              count: Number(r.n),
            })),
          paid: rows
            .filter((r) => r.kind === 'PAID')
            .map((r) => ({
              sourceId: r.key,
              currency: r.currency as string,
              amount: r.amount?.toNumber() ?? 0,
              paidOn: r.paidOn as string,
              exchangeRateCurrency: r.rateCurrency,
              fromPerBase: r.rateFrom?.toNumber() ?? null,
              toPerBase: r.rateTo?.toNumber() ?? null,
            })),
        };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }
}
