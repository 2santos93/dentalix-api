import { Injectable } from '@nestjs/common';
import { Prisma, type TriageFlag } from '@prisma/client';
import { PrismaService } from '../../../shared/prisma/prisma.service';
import { TenantContextService } from '../../../shared/tenancy/tenant-context.service';
import type { AllowedLocations } from '../../../shared/tenancy/location-access';
import {
  firstLocationWithRows,
  loadPeriodLocationZones,
} from '../../../shared/locations/location-time-zone';
import {
  civilPeriodByZone,
  type ZonedPeriodBranch,
} from '../../../shared/time/civil-day';
import type { CivilPeriod } from '../domain/comparison-period';
import {
  URGENCY_PLAN_DAYS,
  type UrgenciesFacts,
  type UrgencyFact,
  type UrgencySignalFact,
  type UrgencySlotFact,
} from '../domain/urgencies';
import type {
  UrgenciesLocation,
  UrgenciesRepository,
} from '../domain/ports/urgencies-repository.port';
import { inPeriod, periodWindow, utcTimestamp } from './zoned-period-sql';

type Counted<T> = Omit<T, 'count'> & { count: bigint };

const counted = <T extends { count: number }>(rows: Counted<T>[]): T[] =>
  rows.map((r) => ({ ...r, count: Number(r.count) }) as unknown as T);

/**
 * Una cita dura como mucho esto: acota por abajo la búsqueda de las que se
 * solapan con un hueco en el índice (tenantId, locationId, start).
 */
const MAX_APPOINTMENT_SPAN = Prisma.sql`interval '24 hours'`;

/** Medianoche de la sede `l`, `days` días después del día civil de la cita `a`, en UTC. */
const midnightAfter = (days: number) => Prisma.sql`(((
  ((a."start" AT TIME ZONE 'UTC') AT TIME ZONE l."timeZone")::date + ${days}::int
)::timestamp AT TIME ZONE l."timeZone") AT TIME ZONE 'UTC')`;

@Injectable()
export class PrismaUrgenciesRepository implements UrgenciesRepository {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tenantContext: TenantContextService,
  ) {}

  async listLocations(allowed: AllowedLocations): Promise<UrgenciesLocation[]> {
    const tenantId = this.tenantContext.requireTenantId();
    return this.prisma.runWithTenant((tx) =>
      tx.location.findMany({
        where: {
          tenantId,
          deletedAt: null,
          ...(allowed === 'ALL' ? {} : { id: { in: [...allowed] } }),
        },
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
        select: { id: true, name: true },
      }),
    );
  }

  async load(
    period: CivilPeriod,
    locationIds: readonly string[],
    now: Date,
  ): Promise<UrgenciesFacts> {
    const tenantId = this.tenantContext.requireTenantId();
    return this.prisma.runWithTenant(
      async (tx) => {
        const withAppointments = firstLocationWithRows(
          tx.appointment,
          tenantId,
        );
        const zones = await loadPeriodLocationZones(
          tx,
          tenantId,
          locationIds,
          async (ids) =>
            (await withAppointments(ids)) ??
            (
              await tx.scheduleBlock.findFirst({
                where: { tenantId, locationId: { in: ids } },
                select: { locationId: true },
              })
            )?.locationId,
        );
        const branches = civilPeriodByZone(
          period.from,
          period.to,
          zones.configured,
        );
        if (branches.length === 0) {
          return { urgencies: [], signals: [], slots: [] };
        }
        const attended = this.attendedSql(tenantId, branches);
        return {
          urgencies: await this.urgencies(tx, attended, now),
          signals: await this.signals(tx, attended),
          slots: await this.slots(tx, tenantId, branches, now),
        };
      },
      // Todas las lecturas ven la MISMA foto: las cifras cuadran entre sí.
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }

  /** Las urgencias atendidas del período: sin cita, o de un tipo de urgencia. */
  private attendedSql(
    tenantId: string,
    branches: readonly ZonedPeriodBranch[],
  ): Prisma.Sql {
    const window = periodWindow(branches);
    return Prisma.sql`
      SELECT a."tenantId", a."locationId", a."patientId", a."start",
             a."walkIn", a."triageFlags"
        FROM "appointments" a
        LEFT JOIN "appointment_types" t
          ON t."tenantId" = a."tenantId" AND t."id" = a."appointmentTypeId"
       WHERE a."tenantId" = ${tenantId}::uuid
         AND a."deletedAt" IS NULL
         AND a."status" = 'COMPLETED'
         AND (a."walkIn" OR t."isUrgent")
         AND a."start" >= ${utcTimestamp(window.start)}
         AND a."start" < ${utcTimestamp(window.end)}
         AND ${inPeriod(Prisma.sql`a."locationId"`, Prisma.sql`a."start"`, branches)}`;
  }

  /**
   * El plazo va de la medianoche del día de la urgencia a la del día 31, en la
   * zona de su sede. Un plan aceptado sin pasar por «Presentado» cuenta por su
   * aceptación.
   */
  private async urgencies(
    tx: Prisma.TransactionClient,
    attended: Prisma.Sql,
    now: Date,
  ): Promise<UrgencyFact[]> {
    const rows = await tx.$queryRaw<Counted<UrgencyFact>[]>`
      SELECT u."locationId", u."walkIn", u."hasSignals",
             u."until" <= ${utcTimestamp(now)} AS "windowClosed",
             u."planPresented", count(*) AS "count"
        FROM (
          SELECT a."locationId", a."walkIn", w."until",
                 cardinality(a."triageFlags") > 0 AS "hasSignals",
                 EXISTS (
                   SELECT 1 FROM "treatment_plans" p
                    WHERE p."tenantId" = a."tenantId"
                      AND p."patientId" = a."patientId"
                      AND p."deletedAt" IS NULL
                      AND coalesce(p."presentedAt", p."acceptedAt") >= w."since"
                      AND coalesce(p."presentedAt", p."acceptedAt") < w."until"
                 ) AS "planPresented"
            FROM (${attended}) a
            JOIN "locations" l
              ON l."tenantId" = a."tenantId" AND l."id" = a."locationId"
           CROSS JOIN LATERAL (
             SELECT ${midnightAfter(0)} AS "since",
                    ${midnightAfter(URGENCY_PLAN_DAYS + 1)} AS "until"
           ) w
        ) u
       GROUP BY 1, 2, 3, 4, 5`;
    return counted<UrgencyFact>(rows);
  }

  private async signals(
    tx: Prisma.TransactionClient,
    attended: Prisma.Sql,
  ): Promise<UrgencySignalFact[]> {
    // `TriageFlag` y las señales del dominio son la misma lista: si la BD
    // gana una, esta asignación deja de compilar.
    const rows = await tx.$queryRaw<{ signal: TriageFlag; count: bigint }[]>`
      SELECT s."signal"::text AS "signal", count(*) AS "count"
        FROM (${attended}) a
       CROSS JOIN LATERAL (
         SELECT DISTINCT unnest(a."triageFlags") AS "signal"
       ) s
       GROUP BY 1`;
    return rows.map((r) => ({ signal: r.signal, count: Number(r.count) }));
  }

  /**
   * Los huecos reservados que admiten algún tipo de urgencia, con quién los
   * ocupó: citas vivas de la sede (y del profesional, si el hueco es de uno)
   * que se solapan con él, sin canceladas ni inasistencias.
   */
  private async slots(
    tx: Prisma.TransactionClient,
    tenantId: string,
    branches: readonly ZonedPeriodBranch[],
    now: Date,
  ): Promise<UrgencySlotFact[]> {
    const window = periodWindow(branches);
    const rows = await tx.$queryRaw<Counted<UrgencySlotFact>[]>`
      SELECT b."locationId",
             b."end" <= ${utcTimestamp(now)} AS "ended",
             b."releaseAtMinute" IS NOT NULL AS "releasable",
             o."allowedType", o."override", o."otherType",
             count(*) AS "count"
        FROM "schedule_blocks" b
       CROSS JOIN LATERAL (
         SELECT coalesce(bool_or(c."allowed"), FALSE) AS "allowedType",
                coalesce(bool_or(NOT c."allowed"), FALSE) AS "otherType",
                coalesce(bool_or(NOT c."allowed" AND EXISTS (
                  SELECT 1 FROM "appointment_reserved_overrides" r
                   WHERE r."tenantId" = b."tenantId"
                     AND r."patientId" = c."patientId"
                     AND r."appointmentId" = c."id"
                     AND b."id" = ANY(r."blockIds")
                )), FALSE) AS "override"
           FROM (
             SELECT a."id", a."patientId",
                    coalesce(a."appointmentTypeId" = ANY(b."reservedForTypeIds"), FALSE) AS "allowed"
               FROM "appointments" a
              WHERE a."tenantId" = b."tenantId"
                AND a."locationId" = b."locationId"
                AND a."start" < b."end"
                AND a."start" > b."start" - ${MAX_APPOINTMENT_SPAN}
                AND a."end" > b."start"
                AND (b."providerId" IS NULL OR a."providerId" = b."providerId")
                AND a."deletedAt" IS NULL
                AND a."status" NOT IN ('CANCELLED', 'NO_SHOW')
           ) c
       ) o
       WHERE b."tenantId" = ${tenantId}::uuid
         AND b."kind" = 'RESERVED'
         AND b."deletedAt" IS NULL
         AND b."end" > ${utcTimestamp(window.start)}
         AND b."start" < ${utcTimestamp(window.end)}
         AND ${inPeriod(Prisma.sql`b."locationId"`, Prisma.sql`b."start"`, branches)}
         AND EXISTS (
           SELECT 1 FROM "appointment_types" t
            WHERE t."tenantId" = b."tenantId"
              AND t."id" = ANY(b."reservedForTypeIds")
              AND t."isUrgent")
       GROUP BY 1, 2, 3, 4, 5, 6`;
    return counted<UrgencySlotFact>(rows);
  }
}
