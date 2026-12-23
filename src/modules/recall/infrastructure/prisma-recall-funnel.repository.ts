import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../shared/prisma/prisma.service';
import { staffDisplayNameSql } from '../../../shared/staff/staff-display-name';
import type { AllowedLocations } from '../../../shared/tenancy/location-access';
import { TenantContextService } from '../../../shared/tenancy/tenant-context.service';
import type {
  RecallFunnelLocation,
  RecallFunnelQuery,
  RecallFunnelRepository,
} from '../domain/ports/recall-funnel-repository.port';
import type { RecallFunnelRow } from '../domain/recall-funnel';

/** Día civil de un instante (`timestamp` UTC) en la zona del ciclo `c`. */
const localDay = (instant: Prisma.Sql) =>
  Prisma.sql`((${instant} AT TIME ZONE 'UTC') AT TIME ZONE c."zone")::date`;

/** El día está en el ciclo `c`: después de su control y hasta el siguiente. */
const inCycle = (day: Prisma.Sql) =>
  Prisma.sql`(${day} > c."lastDoneAt" AND (c."nextDoneAt" IS NULL OR ${day} <= c."nextDoneAt"))`;

/**
 * Embudo de recall (DX-391) bajo RLS.
 *
 * Un CICLO va del control que lo abre ("lastDoneAt") al siguiente. Los
 * vencimientos del período salen de dos sitios:
 *  - los cerrados (`recall_due_history`), con el control que los cerró. Si ese
 *    control se deshizo, el ciclo vuelve a ser el vigente y la fila no cuenta;
 *  - los vigentes (`patient_recalls` activos y sin pausa).
 * Solo los que ya vencieron en la sede del paciente. Uno que se cerró ANTES de
 * vencer cuenta solo si hubo cita atendida (el paciente se adelantó); sin
 * ella fue una corrección de la fecha del control.
 *
 * Cita del ciclo: viva, no cancelada, del tipo de cita enlazado al recall (o
 * cualquiera si no tiene, como la lista); la del día del control que lo cierra
 * cuenta sea del tipo que sea. Contacto: intento o aviso automático; un
 * «Agendó» en persona no lo es (lo escribe el servidor al dar la cita).
 */
@Injectable()
export class PrismaRecallFunnelRepository implements RecallFunnelRepository {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tenantContext: TenantContextService,
  ) {}

  async locations(allowed: AllowedLocations): Promise<RecallFunnelLocation[]> {
    const tenantId = this.tenantContext.requireTenantId();
    const rows = await this.prisma.runWithTenant((tx) =>
      tx.location.findMany({
        where: {
          tenantId,
          deletedAt: null,
          ...(allowed === 'ALL' ? {} : { id: { in: [...allowed] } }),
        },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: {
          id: true,
          recallSettings: { select: { bookingGoalPercent: true } },
        },
      }),
    );
    return rows.map((r) => ({
      id: r.id,
      bookingGoalPercent: r.recallSettings[0]?.bookingGoalPercent ?? null,
    }));
  }

  rows(q: RecallFunnelQuery): Promise<RecallFunnelRow[]> {
    const tenantId = this.tenantContext.requireTenantId();
    const type = (alias: string) =>
      q.recallTypeId !== undefined
        ? Prisma.sql`AND ${Prisma.raw(alias)}."recallTypeId" = ${q.recallTypeId}::uuid`
        : Prisma.empty;
    return this.prisma.runWithTenant(
      (tx) => tx.$queryRaw<RecallFunnelRow[]>`
      WITH locs AS MATERIALIZED (
        SELECT l."id", coalesce(l."timeZone", 'UTC') AS "zone",
               (${q.now}::timestamptz AT TIME ZONE coalesce(l."timeZone", 'UTC'))::date AS "today"
          FROM "locations" l
         WHERE l."tenantId" = ${tenantId}::uuid
           AND l."id" = ANY(${[...q.locationIds]}::uuid[])
      ),
      c AS MATERIALIZED (
        SELECT h."tenantId", h."patientId", h."recallTypeId", h."lastDoneAt",
               h."dueAt", nx."nextDoneAt", lo."zone",
               ((h."closedAt" AT TIME ZONE 'UTC') AT TIME ZONE lo."zone")::date < h."dueAt" AS "early"
          FROM "recall_due_history" h
          JOIN locs lo ON lo."id" = h."locationId"
          CROSS JOIN LATERAL (
            SELECT least(
              (SELECT min(h2."lastDoneAt") FROM "recall_due_history" h2
                WHERE h2."tenantId" = h."tenantId" AND h2."patientId" = h."patientId"
                  AND h2."recallTypeId" = h."recallTypeId"
                  AND h2."lastDoneAt" > h."lastDoneAt"),
              (SELECT pr."lastDoneAt" FROM "patient_recalls" pr
                WHERE pr."tenantId" = h."tenantId" AND pr."patientId" = h."patientId"
                  AND pr."recallTypeId" = h."recallTypeId"
                  AND pr."lastDoneAt" > h."lastDoneAt")
            ) AS "nextDoneAt"
          ) nx
         WHERE h."tenantId" = ${tenantId}::uuid
           AND h."dueAt" BETWEEN ${q.from}::date AND ${q.to}::date
           AND h."dueAt" <= lo."today"
           AND nx."nextDoneAt" IS NOT NULL
           ${type('h')}
        UNION ALL
        SELECT pr."tenantId", pr."patientId", pr."recallTypeId", pr."lastDoneAt",
               pr."dueAt", NULL::date, lo."zone", false
          FROM "patient_recalls" pr
          JOIN locs lo ON lo."id" = coalesce(pr."visitLocationId", pr."locationId")
          JOIN "recall_types" ty ON ty."tenantId" = pr."tenantId"
           AND ty."id" = pr."recallTypeId" AND ty."deletedAt" IS NULL
         WHERE pr."tenantId" = ${tenantId}::uuid
           AND pr."active"
           AND pr."dueAt" BETWEEN ${q.from}::date AND ${q.to}::date
           AND pr."dueAt" <= lo."today"
           AND (pr."disabledUntil" IS NULL OR pr."disabledUntil" <= lo."today")
           ${type('pr')}
      ),
      f AS (
        SELECT c."recallTypeId", ty."name" AS "typeName", pv."providerId",
               ct."contacted", ap."booked", ap."attended", ap."prebooked"
          FROM c
          JOIN "patients" pa ON pa."tenantId" = c."tenantId"
           AND pa."id" = c."patientId" AND pa."deletedAt" IS NULL
          JOIN "recall_types" ty ON ty."tenantId" = c."tenantId"
           AND ty."id" = c."recallTypeId"
          CROSS JOIN LATERAL (
            SELECT EXISTS (
              SELECT 1 FROM "recall_contacts" rc
                JOIN "patient_recalls" pr ON pr."tenantId" = rc."tenantId"
                 AND pr."id" = rc."recallId"
                 AND pr."recallTypeId" = c."recallTypeId"
               WHERE rc."tenantId" = c."tenantId"
                 AND rc."patientId" = c."patientId"
                 AND NOT (rc."outcome" = 'BOOKED' AND rc."channel" = 'IN_PERSON')
                 AND ${inCycle(localDay(Prisma.sql`rc."createdAt"`))}
            ) AS "contacted"
          ) ct
          CROSS JOIN LATERAL (
            SELECT count(*) > 0 AS "booked",
                   coalesce(bool_or(a."status" = 'COMPLETED'), false) AS "attended",
                   coalesce(bool_or(${localDay(Prisma.sql`a."createdAt"`)} < c."dueAt"), false) AS "prebooked"
              FROM "appointments" a
             WHERE a."tenantId" = c."tenantId"
               AND a."patientId" = c."patientId"
               AND a."deletedAt" IS NULL
               AND a."status" <> 'CANCELLED'
               AND ${inCycle(localDay(Prisma.sql`a."start"`))}
               AND (ty."appointmentTypeId" IS NULL
                 OR a."appointmentTypeId" = ty."appointmentTypeId"
                 OR ${localDay(Prisma.sql`a."start"`)} = c."nextDoneAt")
          ) ap
          LEFT JOIN LATERAL (
            SELECT a."providerId" FROM "appointments" a
             WHERE a."tenantId" = c."tenantId"
               AND a."patientId" = c."patientId"
               AND a."deletedAt" IS NULL
               AND a."status" = 'COMPLETED'
               AND ${localDay(Prisma.sql`a."start"`)} <= c."lastDoneAt"
             ORDER BY a."start" DESC, a."id" DESC
             LIMIT 1
          ) pv ON TRUE
         WHERE (NOT c."early" OR ap."attended")
           ${q.providerId !== undefined ? Prisma.sql`AND pv."providerId" = ${q.providerId}::uuid` : Prisma.empty}
      ),
      g AS (
        SELECT f."recallTypeId", f."typeName", f."providerId",
               count(*)::int AS "due",
               count(*) FILTER (WHERE f."contacted")::int AS "contacted",
               count(*) FILTER (WHERE f."booked")::int AS "booked",
               count(*) FILTER (WHERE f."booked" AND NOT f."contacted")::int AS "bookedWithoutContact",
               count(*) FILTER (WHERE f."attended")::int AS "attended",
               count(*) FILTER (WHERE f."prebooked")::int AS "prebooked"
          FROM f
         GROUP BY 1, 2, 3
      )
      SELECT g."recallTypeId", g."typeName" AS "recallTypeName", g."providerId",
             ${staffDisplayNameSql(Prisma.sql`u."id"`, Prisma.sql`u."fullName"`, tenantId)} AS "providerName",
             g."due", g."contacted", g."booked", g."bookedWithoutContact",
             g."attended", g."prebooked"
        FROM g
        LEFT JOIN "users" u ON u."id" = g."providerId"`,
    );
  }
}
