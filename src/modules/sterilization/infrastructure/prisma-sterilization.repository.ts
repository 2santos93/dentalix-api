import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { staffDisplayNameSql } from '../../../shared/staff/staff-display-name';
import { PrismaService } from '../../../shared/prisma/prisma.service';
import { TenantContextService } from '../../../shared/tenancy/tenant-context.service';
import type { AuditRequestContext } from '../../audit/domain/audit-request-context';
import { auditDraftFromContext } from '../../audit/domain/audit-request-context';
import type { AuditEventDraft } from '../../audit/domain/audit-event';
import {
  configAuditEvent,
  type ConfigSnapshot,
} from '../../audit/domain/config-audit';
import { writeAuditEvent } from '../../audit/infrastructure/prisma-audit-event.repository';
import type { AffectedWindow } from '../domain/sterilization-rules';
import type {
  AffectedRow,
  AppointmentRef,
  BiFrequencyRow,
  CreateLoadRepoInput,
  CreateSterilizerRepoInput,
  LoadListFilter,
  LoadRow,
  LoadTransition,
  LocationInfo,
  LockedLoad,
  PackageUseRow,
  SterilizationRepository,
  SterilizerRow,
  UpdateSterilizerPatch,
} from '../domain/sterilization-repository.port';

type Tx = Prisma.TransactionClient;

/** «Ahora» de la BD en UTC (las columnas son TIMESTAMP sin zona, en UTC). */
const NOW = Prisma.sql`pg_catalog.timezone('UTC', pg_catalog.now())`;

/**
 * Nº de cada sede en los códigos (S<n>): su orden de alta en la clínica
 * (createdAt, id), contando también las retiradas, para que el número de una
 * sede no cambie nunca (las sedes no se borran).
 */
function sedeCte(tenantId: string): Prisma.Sql {
  return Prisma.sql`sede AS (
    SELECT l."id", l."name", l."timeZone",
           (row_number() OVER (ORDER BY l."createdAt", l."id"))::int AS "n"
      FROM "locations" l
     WHERE l."tenantId" = ${tenantId}::uuid)`;
}

const userName = (tenantId: string, ref: Prisma.Sql, name: Prisma.Sql) =>
  staffDisplayNameSql(ref, name, tenantId);

function sterilizerColumns(): Prisma.Sql {
  return Prisma.sql`
    st."id", st."locationId", sede."name" AS "locationName",
    sede."n" AS "sedeNumber", st."number"::int AS "number", st."name",
    st."brand", st."model", st."serialNumber", st."active",
    st."lastLoadNumber", st."createdAt", st."updatedAt"`;
}

function loadSelect(tenantId: string, now: Date): Prisma.Sql {
  return Prisma.sql`
    WITH ${sedeCte(tenantId)}
    SELECT t."id", t."locationId", sede."name" AS "locationName",
      sede."timeZone", sede."n" AS "sedeNumber",
      t."sterilizerId", st."name" AS "sterilizerName",
      st."number"::int AS "sterilizerNumber", t."loadNumber", t."startedAt",
      t."program", t."durationMinutes"::float8 AS "durationMinutes",
      t."temperatureC"::float8 AS "temperatureC",
      t."pressureBar"::float8 AS "pressureBar",
      t."physicalResult"::text AS "physicalResult",
      t."chemicalResult"::text AS "chemicalResult",
      t."biologicalResult"::text AS "biologicalResult",
      t."biologicalResultAt",
      CASE WHEN t."biologicalResultById" IS NULL THEN NULL
           ELSE ${userName(tenantId, Prisma.sql`bu."id"`, Prisma.sql`bu."fullName"`)} END AS "biologicalResultByName",
      t."containsImplants", t."packageCount"::int AS "packageCount",
      t."contents", to_char(t."expiresOn", 'YYYY-MM-DD') AS "expiresOn",
      t."status"::text AS "status", t."decidedAt",
      CASE WHEN t."decidedById" IS NULL THEN NULL
           ELSE ${userName(tenantId, Prisma.sql`du."id"`, Prisma.sql`du."fullName"`)} END AS "decidedByName",
      t."rejectionReason", t."createdById",
      ${userName(tenantId, Prisma.sql`cu."id"`, Prisma.sql`cu."fullName"`)} AS "createdByName",
      t."createdAt",
      (SELECT count(*)::int FROM "sterilization_package_uses" u
        WHERE u."tenantId" = t."tenantId" AND u."loadId" = t."id") AS "usesCount",
      to_char(pg_catalog.timezone(sede."timeZone", ${now}::timestamptz)::date, 'YYYY-MM-DD') AS "today"
    FROM "sterilization_loads" t
    JOIN sede ON sede."id" = t."locationId"
    JOIN "sterilizers" st ON st."tenantId" = t."tenantId" AND st."id" = t."sterilizerId"
    LEFT JOIN "users" bu ON bu."id" = t."biologicalResultById"
    LEFT JOIN "users" du ON du."id" = t."decidedById"
    LEFT JOIN "users" cu ON cu."id" = t."createdById"
    WHERE t."tenantId" = ${tenantId}::uuid`;
}

/** Día civil del ciclo en la zona de la sede de la carga. */
const LOAD_DAY = Prisma.sql`pg_catalog.timezone(sede."timeZone", t."startedAt" AT TIME ZONE 'UTC')::date`;

function useSelect(tenantId: string): Prisma.Sql {
  return Prisma.sql`
    WITH ${sedeCte(tenantId)}
    SELECT u."id", u."loadId", u."locationId", sede."n" AS "sedeNumber",
      st."number"::int AS "sterilizerNumber", st."name" AS "sterilizerName",
      l."loadNumber", l."startedAt" AS "loadStartedAt",
      l."status"::text AS "loadStatus",
      l."biologicalResult"::text AS "loadBiologicalResult",
      sede."timeZone", u."packageDescription", u."appointmentId",
      a."start" AS "appointmentStart", u."patientId", u."createdById",
      ${userName(tenantId, Prisma.sql`cu."id"`, Prisma.sql`cu."fullName"`)} AS "createdByName",
      u."createdAt"`;
}

function useFrom(tenantId: string): Prisma.Sql {
  return Prisma.sql`
    FROM "sterilization_package_uses" u
    JOIN sede ON sede."id" = u."locationId"
    JOIN "sterilization_loads" l ON l."tenantId" = u."tenantId" AND l."id" = u."loadId"
    JOIN "sterilizers" st ON st."tenantId" = l."tenantId" AND st."id" = l."sterilizerId"
    JOIN "appointments" a ON a."tenantId" = u."tenantId" AND a."id" = u."appointmentId"
    JOIN "patients" p ON p."tenantId" = u."tenantId" AND p."id" = u."patientId"
    LEFT JOIN "users" cu ON cu."id" = u."createdById"
    WHERE u."tenantId" = ${tenantId}::uuid`;
}

function sterilizerSnapshot(row: SterilizerRow): ConfigSnapshot {
  return {
    locationId: row.locationId,
    number: row.number,
    name: row.name,
    brand: row.brand,
    model: row.model,
    serialNumber: row.serialNumber,
    active: row.active,
    nextLoadNumber: row.lastLoadNumber + 1,
  };
}

/**
 * DX-192 · Libro de esterilización. Todo bajo RLS (`runWithTenant`) y con el
 * filtro explícito de la clínica. Cada escritura deja su `audit_event` en su
 * transacción: el libro no lleva datos de pacientes; el uso de un paquete y
 * la lista de afectados sí (con el paciente en el evento).
 */
@Injectable()
export class PrismaSterilizationRepository implements SterilizationRepository {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tenantContext: TenantContextService,
  ) {}

  private tenantId(): string {
    return this.tenantContext.requireTenantId();
  }

  // --- Ajuste de la clínica ------------------------------------------------

  async biMaxDays(): Promise<number> {
    const row = await this.prisma.tenant.findUniqueOrThrow({
      where: { id: this.tenantId() },
      select: { sterilizationBiMaxDays: true },
    });
    return row.sterilizationBiMaxDays;
  }

  setBiMaxDays(days: number, audit: AuditRequestContext): Promise<number> {
    const id = this.tenantId();
    return this.prisma.runWithTenant(async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM "tenants" WHERE "id" = ${id}::uuid FOR UPDATE`;
      const before = await tx.tenant.findUniqueOrThrow({
        where: { id },
        select: { sterilizationBiMaxDays: true },
      });
      const after = await tx.tenant.update({
        where: { id },
        data: { sterilizationBiMaxDays: days },
        select: { sterilizationBiMaxDays: true },
      });
      const event = configAuditEvent(audit, {
        action: 'UPDATE',
        resourceType: 'CLINIC_SETTINGS',
        resourceId: id,
        reason: 'STERILIZATION_SETTINGS',
        before: { biologicalIndicatorMaxDays: before.sterilizationBiMaxDays },
        after: { biologicalIndicatorMaxDays: after.sterilizationBiMaxDays },
      });
      if (event) await writeAuditEvent(tx, event);
      return after.sterilizationBiMaxDays;
    });
  }

  // --- Sedes ---------------------------------------------------------------

  async locationExists(locationId: string): Promise<boolean> {
    const row = await this.prisma.runWithTenant((tx) =>
      tx.location.findFirst({
        where: { id: locationId, deletedAt: null },
        select: { id: true },
      }),
    );
    return row !== null;
  }

  async locationInfo(locationId: string): Promise<LocationInfo | null> {
    const tenantId = this.tenantId();
    const [row] = await this.prisma.runWithTenant(
      (tx) => tx.$queryRaw<LocationInfo[]>`
        SELECT l."id", l."name", l."timeZone", l."locale", l."hourCycle",
               tn."name" AS "clinicName"
          FROM "locations" l JOIN "tenants" tn ON tn."id" = l."tenantId"
         WHERE l."tenantId" = ${tenantId}::uuid AND l."id" = ${locationId}::uuid
           AND l."deletedAt" IS NULL`,
    );
    return row ?? null;
  }

  defaultLocationId(): Promise<string> {
    return this.prisma.runWithTenant((tx) =>
      this.tenantContext.writeLocationId(tx),
    );
  }

  async locationIdBySedeNumber(sedeNumber: number): Promise<string | null> {
    const tenantId = this.tenantId();
    const [row] = await this.prisma.runWithTenant(
      (tx) => tx.$queryRaw<{ id: string }[]>`
        WITH ${sedeCte(tenantId)}
        SELECT sede."id" FROM sede WHERE sede."n" = ${sedeNumber}`,
    );
    return row?.id ?? null;
  }

  // --- Autoclaves ------------------------------------------------------------

  private async sterilizerIn(
    tx: Tx,
    tenantId: string,
    id: string,
  ): Promise<SterilizerRow | null> {
    const [row] = await tx.$queryRaw<SterilizerRow[]>`
      WITH ${sedeCte(tenantId)}
      SELECT ${sterilizerColumns()}
        FROM "sterilizers" st JOIN sede ON sede."id" = st."locationId"
       WHERE st."tenantId" = ${tenantId}::uuid AND st."id" = ${id}::uuid`;
    return row ?? null;
  }

  listSterilizers(
    locationIds: string[] | undefined,
    includeInactive: boolean,
  ): Promise<SterilizerRow[]> {
    const tenantId = this.tenantId();
    return this.prisma.runWithTenant(
      (tx) => tx.$queryRaw<SterilizerRow[]>`
        WITH ${sedeCte(tenantId)}
        SELECT ${sterilizerColumns()}
          FROM "sterilizers" st JOIN sede ON sede."id" = st."locationId"
         WHERE st."tenantId" = ${tenantId}::uuid
           ${locationIds ? Prisma.sql`AND st."locationId" = ANY(${locationIds}::uuid[])` : Prisma.empty}
           ${includeInactive ? Prisma.empty : Prisma.sql`AND st."active"`}
         ORDER BY sede."n", st."number"`,
    );
  }

  findSterilizer(id: string): Promise<SterilizerRow | null> {
    const tenantId = this.tenantId();
    return this.prisma.runWithTenant((tx) =>
      this.sterilizerIn(tx, tenantId, id),
    );
  }

  createSterilizer(
    input: CreateSterilizerRepoInput,
    audit: AuditRequestContext,
  ): Promise<SterilizerRow> {
    const tenantId = this.tenantId();
    return this.prisma.runWithTenant(async (tx) => {
      // Dos altas a la vez en la sede no pueden llevarse el mismo A<n>.
      await tx.$executeRaw`
        SELECT pg_catalog.pg_advisory_xact_lock(
          pg_catalog.hashtextextended('sterilizers:' || ${input.locationId}, 0))`;
      const [{ next }] = await tx.$queryRaw<{ next: number }[]>`
        SELECT (coalesce(max("number"), 0) + 1)::int AS "next"
          FROM "sterilizers"
         WHERE "tenantId" = ${tenantId}::uuid AND "locationId" = ${input.locationId}::uuid`;
      const created = await tx.sterilizer.create({
        data: {
          tenantId,
          locationId: input.locationId,
          number: next,
          name: input.name,
          brand: input.brand,
          model: input.model,
          serialNumber: input.serialNumber,
          lastLoadNumber: input.lastLoadNumber,
          createdById: audit.actor.userId,
          updatedById: audit.actor.userId,
        },
        select: { id: true },
      });
      const row = await this.sterilizerIn(tx, tenantId, created.id);
      if (!row) throw new Error('El autoclave recién creado no es visible');
      await writeAuditEvent(
        tx,
        configAuditEvent(audit, {
          action: 'CREATE',
          resourceType: 'STERILIZER',
          resourceId: row.id,
          reason: 'STERILIZER_CREATED',
          locationId: row.locationId,
          after: sterilizerSnapshot(row),
        }),
      );
      return row;
    });
  }

  updateSterilizer(
    id: string,
    patch: UpdateSterilizerPatch,
    decide: (locked: SterilizerRow) => void,
    audit: AuditRequestContext,
  ): Promise<SterilizerRow | null> {
    const tenantId = this.tenantId();
    return this.prisma.runWithTenant(async (tx) => {
      const [locked] = await tx.$queryRaw<{ id: string }[]>`
        SELECT "id" FROM "sterilizers"
         WHERE "tenantId" = ${tenantId}::uuid AND "id" = ${id}::uuid
         FOR UPDATE`;
      if (!locked) return null;
      const before = await this.sterilizerIn(tx, tenantId, id);
      if (!before) return null;
      decide(before);
      await tx.sterilizer.update({
        where: { id },
        data: { ...patch, updatedById: audit.actor.userId },
      });
      const after = await this.sterilizerIn(tx, tenantId, id);
      if (!after) return null;
      const event = configAuditEvent(audit, {
        action: 'UPDATE',
        resourceType: 'STERILIZER',
        resourceId: id,
        reason:
          before.active && !after.active
            ? 'STERILIZER_DEACTIVATED'
            : !before.active && after.active
              ? 'STERILIZER_REACTIVATED'
              : 'STERILIZER_UPDATED',
        locationId: after.locationId,
        before: sterilizerSnapshot(before),
        after: sterilizerSnapshot(after),
      });
      if (event) await writeAuditEvent(tx, event);
      return after;
    });
  }

  // --- Cargas ----------------------------------------------------------------

  private async loadIn(
    tx: Tx,
    tenantId: string,
    id: string,
    now: Date,
  ): Promise<LoadRow | null> {
    const [row] = await tx.$queryRaw<LoadRow[]>`
      ${loadSelect(tenantId, now)} AND t."id" = ${id}::uuid`;
    return row ?? null;
  }

  private filterSql(filter: LoadListFilter): Prisma.Sql {
    const conds: Prisma.Sql[] = [];
    if (filter.locationIds) {
      conds.push(
        Prisma.sql`AND t."locationId" = ANY(${filter.locationIds}::uuid[])`,
      );
    }
    if (filter.from) {
      conds.push(Prisma.sql`AND ${LOAD_DAY} >= ${filter.from}::date`);
    }
    if (filter.to) {
      conds.push(Prisma.sql`AND ${LOAD_DAY} <= ${filter.to}::date`);
    }
    if (filter.sterilizerId) {
      conds.push(
        Prisma.sql`AND t."sterilizerId" = ${filter.sterilizerId}::uuid`,
      );
    }
    if (filter.status) {
      conds.push(
        Prisma.sql`AND t."status" = ${filter.status}::"SterilizationLoadStatus"`,
      );
    }
    return conds.length ? Prisma.join(conds, ' ') : Prisma.empty;
  }

  listLoads(
    filter: LoadListFilter,
    page: { page: number; pageSize: number } | null,
    now: Date,
  ): Promise<{ rows: LoadRow[]; total: number }> {
    const tenantId = this.tenantId();
    const where = this.filterSql(filter);
    return this.prisma.runWithTenant(async (tx) => {
      const [{ total }] = await tx.$queryRaw<{ total: number }[]>`
        WITH ${sedeCte(tenantId)}
        SELECT count(*)::int AS "total"
          FROM "sterilization_loads" t JOIN sede ON sede."id" = t."locationId"
         WHERE t."tenantId" = ${tenantId}::uuid ${where}`;
      // El libro: lo último primero (como la planilla, al revés).
      const rows = await tx.$queryRaw<LoadRow[]>`
        ${loadSelect(tenantId, now)} ${where}
        ORDER BY t."startedAt" DESC, t."loadNumber" DESC, t."id" DESC
        ${page ? Prisma.sql`LIMIT ${page.pageSize} OFFSET ${(page.page - 1) * page.pageSize}` : Prisma.empty}`;
      return { rows, total };
    });
  }

  findLoad(id: string, now: Date): Promise<LoadRow | null> {
    const tenantId = this.tenantId();
    return this.prisma.runWithTenant((tx) =>
      this.loadIn(tx, tenantId, id, now),
    );
  }

  async findLoadByCode(
    locationId: string,
    sterilizerNumber: number,
    loadNumber: number,
    now: Date,
  ): Promise<LoadRow | null> {
    const tenantId = this.tenantId();
    const [row] = await this.prisma.runWithTenant(
      (tx) => tx.$queryRaw<LoadRow[]>`
        ${loadSelect(tenantId, now)}
          AND t."locationId" = ${locationId}::uuid
          AND st."number" = ${sterilizerNumber}
          AND t."loadNumber" = ${loadNumber}`,
    );
    return row ?? null;
  }

  createLoad(
    input: CreateLoadRepoInput,
    decide: (sterilizer: {
      locationId: string;
      active: boolean;
      timeZone: string;
    }) => { expiresOn: string },
    audit: AuditRequestContext,
    now: Date,
  ): Promise<LoadRow | null> {
    const tenantId = this.tenantId();
    return this.prisma.runWithTenant(async (tx) => {
      // La fila del autoclave bloqueada numera sin carreras: dos cargas a la
      // vez se ordenan aquí y cada una se lleva su número.
      const [sterilizer] = await tx.$queryRaw<
        { locationId: string; active: boolean; timeZone: string }[]
      >`
        SELECT st."locationId", st."active", l."timeZone"
          FROM "sterilizers" st
          JOIN "locations" l ON l."tenantId" = st."tenantId" AND l."id" = st."locationId"
         WHERE st."tenantId" = ${tenantId}::uuid AND st."id" = ${input.sterilizerId}::uuid
         FOR UPDATE OF st`;
      if (!sterilizer) return null;
      const { expiresOn } = decide(sterilizer);
      const [{ loadNumber }] = await tx.$queryRaw<{ loadNumber: number }[]>`
        UPDATE "sterilizers" SET "lastLoadNumber" = "lastLoadNumber" + 1,
               "updatedAt" = ${NOW}
         WHERE "tenantId" = ${tenantId}::uuid AND "id" = ${input.sterilizerId}::uuid
        RETURNING "lastLoadNumber" AS "loadNumber"`;
      const created = await tx.sterilizationLoad.create({
        data: {
          tenantId,
          locationId: sterilizer.locationId,
          sterilizerId: input.sterilizerId,
          loadNumber,
          startedAt: input.startedAt,
          program: input.program,
          durationMinutes: input.durationMinutes,
          temperatureC: input.temperatureC,
          pressureBar: input.pressureBar,
          physicalResult: input.physicalResult,
          chemicalResult: input.chemicalResult,
          biologicalResult: input.biologicalResult,
          containsImplants: input.containsImplants,
          packageCount: input.packageCount,
          contents: input.contents,
          expiresOn: new Date(`${expiresOn}T00:00:00.000Z`),
          createdById: audit.actor.userId,
        },
        select: { id: true },
      });
      // Un fallo físico o químico la deja rechazada desde el registro.
      if (input.autoRejectionReason) {
        await tx.$executeRaw`
          UPDATE "sterilization_loads" SET
            "status" = 'REJECTED', "decidedAt" = ${NOW},
            "decidedById" = ${audit.actor.userId}::uuid,
            "rejectionReason" = ${input.autoRejectionReason},
            "updatedAt" = ${NOW}
           WHERE "tenantId" = ${tenantId}::uuid AND "id" = ${created.id}::uuid`;
      }
      const row = await this.loadIn(tx, tenantId, created.id, now);
      if (!row) throw new Error('La carga recién creada no es visible');
      await writeAuditEvent(
        tx,
        configAuditEvent(audit, {
          action: 'CREATE',
          resourceType: 'STERILIZATION_LOAD',
          resourceId: row.id,
          reason: 'STERILIZATION_LOAD_CREATED',
          locationId: row.locationId,
          after: {
            sterilizerId: row.sterilizerId,
            loadNumber: row.loadNumber,
            physicalResult: row.physicalResult,
            chemicalResult: row.chemicalResult,
            biologicalResult: row.biologicalResult,
            containsImplants: row.containsImplants,
            packageCount: row.packageCount,
            expiresOn: row.expiresOn,
            status: row.status,
          },
        }),
      );
      return row;
    });
  }

  transitionLoad(
    id: string,
    decide: (locked: LockedLoad) => LoadTransition,
    audit: AuditRequestContext,
    now: Date,
  ): Promise<LoadRow | null> {
    const tenantId = this.tenantId();
    return this.prisma.runWithTenant(async (tx) => {
      const [locked] = await tx.$queryRaw<LockedLoad[]>`
        SELECT "id", "locationId", "sterilizerId", "loadNumber",
               "status"::text AS "status",
               "physicalResult"::text AS "physicalResult",
               "chemicalResult"::text AS "chemicalResult",
               "biologicalResult"::text AS "biologicalResult",
               "containsImplants"
          FROM "sterilization_loads"
         WHERE "tenantId" = ${tenantId}::uuid AND "id" = ${id}::uuid
         FOR UPDATE`;
      if (!locked) return null;
      const transition = decide(locked);
      const actor = audit.actor.userId;
      let reason: string;
      const before: Record<string, string> = { status: locked.status };
      const after: Record<string, string> = {};
      let correctionReason: string | null = null;
      switch (transition.kind) {
        case 'release':
          await tx.$executeRaw`
            UPDATE "sterilization_loads" SET "status" = 'RELEASED',
              "decidedAt" = ${NOW}, "decidedById" = ${actor}::uuid,
              "updatedAt" = ${NOW}
             WHERE "tenantId" = ${tenantId}::uuid AND "id" = ${id}::uuid`;
          reason = 'STERILIZATION_LOAD_RELEASED';
          after.status = 'RELEASED';
          break;
        case 'reject':
          await tx.$executeRaw`
            UPDATE "sterilization_loads" SET "status" = 'REJECTED',
              "decidedAt" = ${NOW}, "decidedById" = ${actor}::uuid,
              "rejectionReason" = ${transition.reason}, "updatedAt" = ${NOW}
             WHERE "tenantId" = ${tenantId}::uuid AND "id" = ${id}::uuid`;
          reason = 'STERILIZATION_LOAD_REJECTED';
          after.status = 'REJECTED';
          break;
        case 'biological': {
          const statusChanges = transition.status !== locked.status;
          await tx.$executeRaw`
            UPDATE "sterilization_loads" SET
              "biologicalResult" = ${transition.result}::"SterilizationBiResult",
              "biologicalResultAt" = ${NOW},
              "biologicalResultById" = ${actor}::uuid,
              ${
                statusChanges
                  ? Prisma.sql`"status" = ${transition.status}::"SterilizationLoadStatus",
                    "decidedAt" = ${NOW}, "decidedById" = ${actor}::uuid,
                    "rejectionReason" = ${transition.rejectionReason},`
                  : Prisma.empty
              }
              "updatedAt" = ${NOW}
             WHERE "tenantId" = ${tenantId}::uuid AND "id" = ${id}::uuid`;
          reason = transition.correction
            ? 'STERILIZATION_BI_CORRECTED'
            : 'STERILIZATION_BI_RECORDED';
          before.biologicalResult = locked.biologicalResult;
          after.biologicalResult = transition.result;
          after.status = transition.status;
          if (transition.correction) {
            correctionReason = transition.correctionReason;
          }
          break;
        }
      }
      const event = configAuditEvent(audit, {
        action: 'UPDATE',
        resourceType: 'STERILIZATION_LOAD',
        resourceId: id,
        reason,
        locationId: locked.locationId,
        before: {
          ...before,
          ...(correctionReason ? { correctionReason: null } : {}),
        },
        after: {
          status: after.status ?? locked.status,
          ...(after.biologicalResult
            ? { biologicalResult: after.biologicalResult }
            : {}),
          ...(correctionReason ? { correctionReason } : {}),
        },
      });
      if (event) await writeAuditEvent(tx, event);
      return this.loadIn(tx, tenantId, id, now);
    });
  }

  // --- Aviso de frecuencia del biológico -------------------------------------

  biFrequency(locationIds: string[] | undefined): Promise<BiFrequencyRow[]> {
    const tenantId = this.tenantId();
    return this.prisma.runWithTenant(
      (tx) => tx.$queryRaw<BiFrequencyRow[]>`
        SELECT loc."id" AS "locationId", loc."name" AS "locationName",
          (SELECT max(t."startedAt") FROM "sterilization_loads" t
            WHERE t."tenantId" = loc."tenantId" AND t."locationId" = loc."id"
              AND t."biologicalResult" = 'NEGATIVE') AS "lastNegativeAt",
          (SELECT min(t."startedAt") FROM "sterilization_loads" t
            WHERE t."tenantId" = loc."tenantId" AND t."locationId" = loc."id") AS "firstLoadAt"
          FROM "locations" loc
         WHERE loc."tenantId" = ${tenantId}::uuid AND loc."deletedAt" IS NULL
           ${locationIds ? Prisma.sql`AND loc."id" = ANY(${locationIds}::uuid[])` : Prisma.empty}
           AND EXISTS (SELECT 1 FROM "sterilizers" st
                        WHERE st."tenantId" = loc."tenantId"
                          AND st."locationId" = loc."id" AND st."active")
         ORDER BY loc."createdAt", loc."id"`,
    );
  }

  // --- Afectados por un biológico positivo ----------------------------------

  async negativeLoadNumbers(sterilizerId: string): Promise<number[]> {
    const tenantId = this.tenantId();
    const rows = await this.prisma.runWithTenant(
      (tx) => tx.$queryRaw<{ loadNumber: number }[]>`
        SELECT "loadNumber" FROM "sterilization_loads"
         WHERE "tenantId" = ${tenantId}::uuid AND "sterilizerId" = ${sterilizerId}::uuid
           AND "biologicalResult" = 'NEGATIVE'`,
    );
    return rows.map((r) => r.loadNumber);
  }

  affected(
    sterilizerId: string,
    window: AffectedWindow,
  ): Promise<AffectedRow[]> {
    const tenantId = this.tenantId();
    return this.prisma.runWithTenant(
      (tx) => tx.$queryRaw<AffectedRow[]>`
        ${useSelect(tenantId)},
          btrim(p."firstName" || ' ' || coalesce(p."lastName", '')) AS "patientName",
          (p."deletedAt" IS NOT NULL) AS "patientArchived",
          coalesce(p."phoneE164", p."phone") AS "patientPhone"
        ${useFrom(tenantId)}
          AND l."sterilizerId" = ${sterilizerId}::uuid
          ${window.afterLoadNumber !== null ? Prisma.sql`AND l."loadNumber" > ${window.afterLoadNumber}` : Prisma.empty}
          ${window.beforeLoadNumber !== null ? Prisma.sql`AND l."loadNumber" < ${window.beforeLoadNumber}` : Prisma.empty}
        ORDER BY a."start", u."createdAt", u."id"`,
    );
  }

  auditAffectedRead(
    loadId: string,
    patientIds: string[],
    audit: AuditRequestContext,
  ): Promise<void> {
    return this.prisma.runWithTenant(async (tx) => {
      const base = (patientId: string | null): AuditEventDraft => ({
        ...auditDraftFromContext(audit, {
          action: 'VIEW',
          resourceType: 'STERILIZATION_LOAD',
          resourceId: loadId,
          metadata: { reason: 'STERILIZATION_AFFECTED_LIST' },
        }),
        patient: patientId ? { kind: 'patient', id: patientId } : null,
      });
      // Un evento por paciente de la lista (el filtro por paciente de la
      // auditoría encuentra la lectura); sin pacientes, uno sin paciente.
      const ids = [...new Set(patientIds)];
      if (ids.length === 0) {
        await writeAuditEvent(tx, base(null));
        return;
      }
      for (const id of ids) await writeAuditEvent(tx, base(id));
    });
  }

  // --- Paquetes usados ---------------------------------------------------------

  async appointmentRef(appointmentId: string): Promise<AppointmentRef | null> {
    const row = await this.prisma.runWithTenant((tx) =>
      tx.appointment.findFirst({
        where: {
          id: appointmentId,
          deletedAt: null,
          patient: { deletedAt: null },
        },
        select: { id: true, patientId: true, locationId: true, status: true },
      }),
    );
    return row ?? null;
  }

  async patientVisible(patientId: string): Promise<boolean> {
    const row = await this.prisma.runWithTenant((tx) =>
      tx.patient.findFirst({
        where: { id: patientId, deletedAt: null },
        select: { id: true },
      }),
    );
    return row !== null;
  }

  createUse(
    input: {
      loadId: string;
      locationId: string;
      appointmentId: string;
      patientId: string;
      packageDescription: string | null;
    },
    decide: (load: {
      status: LoadRow['status'];
      expiresOn: string;
      today: string;
    }) => void,
    audit: AuditRequestContext,
  ): Promise<PackageUseRow> {
    const tenantId = this.tenantId();
    return this.prisma.runWithTenant(async (tx) => {
      // FOR SHARE: un rechazo concurrente (biológico positivo) espera a que
      // este uso quede escrito, y entra en la lista de afectados.
      const [load] = await tx.$queryRaw<
        { status: LoadRow['status']; expiresOn: string; today: string }[]
      >`
        SELECT t."status"::text AS "status",
               to_char(t."expiresOn", 'YYYY-MM-DD') AS "expiresOn",
               to_char(pg_catalog.timezone(l."timeZone", pg_catalog.now())::date, 'YYYY-MM-DD') AS "today"
          FROM "sterilization_loads" t
          JOIN "locations" l ON l."tenantId" = t."tenantId" AND l."id" = t."locationId"
         WHERE t."tenantId" = ${tenantId}::uuid AND t."id" = ${input.loadId}::uuid
         FOR SHARE OF t`;
      if (!load) throw new Error('La carga del uso no es visible');
      decide(load);
      const created = await tx.sterilizationPackageUse.create({
        data: {
          tenantId,
          locationId: input.locationId,
          loadId: input.loadId,
          appointmentId: input.appointmentId,
          patientId: input.patientId,
          packageDescription: input.packageDescription,
          createdById: audit.actor.userId,
        },
        select: { id: true },
      });
      // Ni la descripción del paquete ni nada del paciente: los ids.
      await writeAuditEvent(tx, {
        ...auditDraftFromContext(audit, {
          action: 'CREATE',
          resourceType: 'STERILIZATION_LOAD',
          resourceId: input.loadId,
          metadata: {
            reason: 'STERILIZATION_PACKAGE_USED',
            params: { appointmentId: input.appointmentId, useId: created.id },
          },
        }),
        patient: { kind: 'patient', id: input.patientId },
      });
      const [row] = await tx.$queryRaw<PackageUseRow[]>`
        ${useSelect(tenantId)} ${useFrom(tenantId)} AND u."id" = ${created.id}::uuid`;
      return row;
    });
  }

  auditUsesRead(
    patientId: string,
    params: Record<string, string>,
    audit: AuditRequestContext,
  ): Promise<void> {
    return this.prisma.runWithTenant(async (tx) => {
      await writeAuditEvent(tx, {
        ...auditDraftFromContext(audit, {
          action: 'VIEW',
          resourceType: 'STERILIZATION_LOAD',
          resourceId: null,
          metadata: { reason: 'STERILIZATION_PACKAGES_VIEWED', params },
        }),
        patient: { kind: 'patient', id: patientId },
      });
    });
  }

  listUses(filter: {
    appointmentId?: string;
    patientId?: string;
    locationIds: string[] | undefined;
  }): Promise<PackageUseRow[]> {
    const tenantId = this.tenantId();
    return this.prisma.runWithTenant(
      (tx) => tx.$queryRaw<PackageUseRow[]>`
        ${useSelect(tenantId)} ${useFrom(tenantId)}
          AND p."deletedAt" IS NULL
          ${filter.appointmentId ? Prisma.sql`AND u."appointmentId" = ${filter.appointmentId}::uuid` : Prisma.empty}
          ${filter.patientId ? Prisma.sql`AND u."patientId" = ${filter.patientId}::uuid` : Prisma.empty}
          ${filter.locationIds ? Prisma.sql`AND u."locationId" = ANY(${filter.locationIds}::uuid[])` : Prisma.empty}
        ORDER BY a."start" DESC, u."createdAt" DESC, u."id" DESC`,
    );
  }
}
