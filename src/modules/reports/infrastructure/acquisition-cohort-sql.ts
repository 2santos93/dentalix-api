import { Prisma } from '@prisma/client';
import {
  firstLocationWithRows,
  loadPeriodLocationZones,
} from '../../../shared/locations/location-time-zone';
import {
  civilPeriodByZone,
  civilRangeInZone,
  type ZonedPeriodBranch,
} from '../../../shared/time/civil-day';
import type { CivilPeriod } from '../domain/comparison-period';
import type { AcquisitionScope } from '../domain/ports/acquisition-repository.port';
import { inPeriod, utcTimestamp } from './zoned-period-sql';

export interface AcquisitionCohort {
  /** El período en cada zona de las sedes del alcance. */
  branches: ZonedPeriodBranch[];
  /** Las CTE `cand`, `placed` y `newp`, sin el WITH. */
  ctes: Prisma.Sql;
}

/**
 * Los pacientes nuevos del período por fuente (DX-172), comunes a «Captación»
 * y a su retorno (DX-557):
 *  1. `cand`: pacientes vivos con `createdAt` en la ventana del período, una
 *     búsqueda por fuente del catálogo en `patients_tenant_source_created_idx`
 *     ("tenantId", "sourceId", "createdAt") y otra para los sin fuente
 *     (`sourceId IS NULL`, el mismo índice).
 *  2. `placed`: su sede de captación = la de su PRIMERA cita viva (cualquier
 *     estado), por `appointments_tenant_patient_id_key`/(tenantId, patientId);
 *     sin citas, NULL.
 *  3. `newp`: los del alcance cuyo día civil de alta (en la zona de su sede
 *     de captación; sin sede, la de la sede principal) cae en el período.
 *
 * `null` si el alcance no tiene ninguna sede con zona. Una sede con abonos y
 * sin zona, 409 (G1).
 */
export async function loadAcquisitionCohort(
  tx: Prisma.TransactionClient,
  tenantId: string,
  period: CivilPeriod,
  scope: AcquisitionScope,
  sourceIds: readonly string[],
): Promise<AcquisitionCohort | null> {
  // Las zonas de las sedes del alcance (DX-097): una sede sin zona y sin
  // abonos se ignora; con abonos, 409 (G1).
  const zones = await loadPeriodLocationZones(
    tx,
    tenantId,
    scope.locationIds,
    firstLocationWithRows(tx.payment, tenantId),
  );
  const branches = civilPeriodByZone(period.from, period.to, zones.configured);
  // Los pacientes sin sede de captación: el día civil de la principal (R6, la
  // activa más antigua). Sin ella (o sin zona), no entran.
  const principal = scope.includeWithoutLocation
    ? await tx.location.findFirst({
        where: { tenantId, deletedAt: null, isActive: true },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: { id: true, timeZone: true },
      })
    : null;
  const principalZone =
    principal?.timeZone && zones.configured.has(principal.id)
      ? principal.timeZone
      : null;
  const withoutLocation = principalZone
    ? civilRangeInZone(period.from, period.to, principalZone)
    : null;
  if (branches.length === 0 && !withoutLocation) return null;

  // La ventana que acota el índice: del primer inicio al último fin.
  const windows = [...branches, ...(withoutLocation ? [withoutLocation] : [])];
  const start = new Date(Math.min(...windows.map((w) => w.start.getTime())));
  const end = new Date(Math.max(...windows.map((w) => w.end.getTime())));
  const inCreatedWindow = Prisma.sql`p."createdAt" >= ${utcTimestamp(start)}
                 AND p."createdAt" < ${utcTimestamp(end)}`;
  const placedInScope = Prisma.sql`(${inPeriod(
    Prisma.sql`pl."acqLocationId"`,
    Prisma.sql`pl."createdAt"`,
    branches,
  )}${
    withoutLocation
      ? Prisma.sql` OR (pl."acqLocationId" IS NULL
                AND pl."createdAt" >= ${utcTimestamp(withoutLocation.start)}
                AND pl."createdAt" < ${utcTimestamp(withoutLocation.end)})`
      : Prisma.empty
  })`;

  const ctes = Prisma.sql`cand AS (
            SELECT p."id", p."sourceId", p."referredByPatientId", p."createdAt"
              FROM unnest(${sourceIds}::uuid[]) AS s("id")
              JOIN LATERAL (
                SELECT p."id", p."sourceId", p."referredByPatientId", p."createdAt"
                  FROM "patients" p
                 WHERE p."tenantId" = ${tenantId}::uuid
                   AND p."sourceId" = s."id"
                   AND p."deletedAt" IS NULL
                   AND ${inCreatedWindow}
              ) p ON TRUE
            UNION ALL
            SELECT p."id", p."sourceId", p."referredByPatientId", p."createdAt"
              FROM "patients" p
             WHERE p."tenantId" = ${tenantId}::uuid
               AND p."sourceId" IS NULL
               AND p."deletedAt" IS NULL
               AND ${inCreatedWindow}
          ),
          placed AS (
            SELECT c.*, fa."locationId" AS "acqLocationId"
              FROM cand c
              LEFT JOIN LATERAL (
                SELECT a."locationId"
                  FROM "appointments" a
                 WHERE a."tenantId" = ${tenantId}::uuid
                   AND a."patientId" = c."id"
                   AND a."deletedAt" IS NULL
                 ORDER BY a."start", a."id"
                 LIMIT 1
              ) fa ON TRUE
          ),
          newp AS (
            SELECT pl."id", pl."sourceId", pl."referredByPatientId"
              FROM placed pl
             WHERE ${placedInScope}
          )`;
  return { branches, ctes };
}
