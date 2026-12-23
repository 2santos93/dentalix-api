import { loadDocumentRegional } from '../../../shared/locations/document-regional';
import type { DocumentRegionalDto } from '../../../shared/locations/document-regional.dto';
import { Injectable } from '@nestjs/common';
import {
  Prisma,
  type DocumentType,
  type PatientImplantKind,
} from '@prisma/client';
import {
  staffDisplayName,
  staffDisplayNameSql,
  staffNameSelect,
} from '../../../shared/staff/staff-display-name';
import { PrismaService } from '../../../shared/prisma/prisma.service';
import { TenantContextService } from '../../../shared/tenancy/tenant-context.service';
import { resolveLocationTimeZones } from '../../../shared/locations/location-time-zone';
import type {
  ImplantCardPatient,
  ImplantCatalogEntry,
  ImplantLotMatch,
  PatientImplant,
} from '../domain/entities/patient-implant.entity';
import {
  deriveImplantStatus,
  type ImplantMilestone,
  type ImplantStatus,
  type NormalizedMilestone,
} from '../domain/implant-milestone';
import type { ImplantCardLocation } from '../domain/implant-card';
import {
  documentText,
  documentTypeName,
} from '../../patients/domain/document-type';
import type { DocumentTypeNamesBook } from '../../patients/domain/ports/document-type-names-repository.port';
import type {
  CreatePatientImplantRepoInput,
  ImplantLotQuery,
  PatientImplantRepository,
  VoidImplantOutcome,
  VoidMilestoneOutcome,
} from '../domain/ports/patient-implant-repository.port';

function implantInclude(tenantId: string) {
  return {
    location: { select: { name: true } },
    professional: { select: staffNameSelect(tenantId) },
    voidedBy: { select: staffNameSelect(tenantId) },
    milestones: {
      orderBy: [{ occurredOn: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
      include: {
        location: { select: { name: true } },
        professional: { select: staffNameSelect(tenantId) },
        voidedBy: { select: staffNameSelect(tenantId) },
      },
    },
  } satisfies Prisma.PatientImplantInclude;
}

type Row = Prisma.PatientImplantGetPayload<{
  include: ReturnType<typeof implantInclude>;
}>;

function toDateOnly(value: Date): string {
  return value.toISOString().slice(0, 10);
}

function fromDateOnly(value: string): Date {
  return new Date(`${value}T00:00:00.000Z`);
}

function decimal(value: Prisma.Decimal | null): number | null {
  return value === null ? null : value.toNumber();
}

function mapMilestone(row: Row['milestones'][number]): ImplantMilestone {
  return {
    id: row.id,
    kind: row.kind,
    occurredOn: toDateOnly(row.occurredOn),
    prosthesisType: row.prosthesisType,
    note: row.note,
    locationId: row.locationId,
    locationName: row.location.name,
    professionalId: row.professionalId,
    professionalName: staffDisplayName(row.professional),
    createdAt: row.createdAt,
    voidedAt: row.voidedAt,
    voidedById: row.voidedById,
    voidedByName: staffDisplayName(row.voidedBy),
    voidReason: row.voidReason,
  };
}

function mapRow(row: Row): PatientImplant {
  const milestones = row.milestones.map(mapMilestone);
  return {
    id: row.id,
    patientId: row.patientId,
    locationId: row.locationId,
    locationName: row.location.name,
    professionalId: row.professionalId,
    professionalName: staffDisplayName(row.professional),
    placedOn: toDateOnly(row.placedOn),
    toothNumber: row.toothNumber,
    treatmentPlanItemId: row.treatmentPlanItemId,
    kind: row.kind,
    manufacturer: row.manufacturer,
    system: row.system,
    reference: row.reference,
    lot: row.lot,
    udi: row.udi,
    diameterMm: decimal(row.diameterMm),
    lengthMm: decimal(row.lengthMm),
    sanitaryRegistration: row.sanitaryRegistration,
    notes: row.notes,
    createdAt: row.createdAt,
    voidedAt: row.voidedAt,
    voidedById: row.voidedById,
    voidedByName: staffDisplayName(row.voidedBy),
    voidReason: row.voidReason,
    cardDeliveredAt: row.cardDeliveredAt,
    insertionTorqueNcm: decimal(row.insertionTorqueNcm),
    loadingProtocol: row.loadingProtocol,
    status: deriveImplantStatus(milestones),
    milestones,
  };
}

interface LotRow {
  implantId: string;
  patientId: string;
  firstName: string;
  lastName: string;
  documentType: DocumentType;
  docTypeLabel: string | null;
  docNumber: string | null;
  phone: string | null;
  placedOn: Date;
  toothNumber: string;
  kind: PatientImplantKind;
  manufacturer: string;
  system: string | null;
  reference: string;
  lot: string;
  professionalName: string;
  locationId: string;
  locationName: string;
  voided: boolean;
  status: ImplantStatus;
  endedOn: Date | null;
  endReason: string | null;
}

/** Tope de filas de la búsqueda por lote (un lote real no llega a tanto). */
export const IMPLANT_LOT_SEARCH_LIMIT = 1000;

/**
 * Coincidencia exacta sin mayúsculas ni blancos alrededor: el parámetro pasa
 * por el mismo `upper(btrim(...))` que las columnas generadas "lotKey" /
 * "referenceKey" (DX-225). Comparar la COLUMNA con `=` (texteq, LEAKPROOF)
 * es lo que deja usar patient_implants_tenant_lot_key_idx /
 * _reference_key_idx bajo RLS FORCE; una expresión con upper/btrim sobre la
 * columna quedaría en Filter (no son LEAKPROOF). Exportada para que el
 * int-spec explique (EXPLAIN) la consulta real.
 */
export function implantLotSearchSql(
  tenantId: string,
  query: ImplantLotQuery,
): Prisma.Sql {
  const conditions: Prisma.Sql[] = [
    Prisma.sql`i."tenantId" = ${tenantId}::uuid`,
  ];
  if (query.lot) {
    conditions.push(Prisma.sql`i."lotKey" = upper(btrim(${query.lot}))`);
  }
  if (query.reference) {
    conditions.push(
      Prisma.sql`i."referenceKey" = upper(btrim(${query.reference}))`,
    );
  }
  return Prisma.sql`
    SELECT i."id" AS "implantId", i."patientId", p."firstName", p."lastName",
           p."documentType", p."docTypeLabel", p."docNumber", p."phone",
           i."placedOn", i."toothNumber", i."kind", i."manufacturer",
           i."system", i."reference", i."lot",
           ${staffDisplayNameSql(Prisma.sql`u."id"`, Prisma.sql`u."fullName"`, Prisma.sql`i."tenantId"`)} AS "professionalName",
           i."locationId", l."name" AS "locationName",
           (i."voidedAt" IS NOT NULL) AS "voided",
           -- Mismo criterio que deriveImplantStatus (DX-296).
           COALESCE(e."kind"::text, CASE WHEN EXISTS (
             SELECT 1 FROM "implant_milestones" m
             WHERE m."tenantId" = i."tenantId" AND m."implantId" = i."id"
               AND m."voidedAt" IS NULL AND m."kind" = 'LOADING'
           ) THEN 'LOADED' ELSE 'PLACED' END) AS "status",
           e."occurredOn" AS "endedOn", e."note" AS "endReason"
    FROM "patient_implants" i
    JOIN "patients" p ON p."tenantId" = i."tenantId" AND p."id" = i."patientId"
    JOIN "locations" l ON l."tenantId" = i."tenantId" AND l."id" = i."locationId"
    JOIN "users" u ON u."id" = i."professionalId"
    LEFT JOIN "implant_milestones" e
      ON e."tenantId" = i."tenantId" AND e."implantId" = i."id"
     AND e."voidedAt" IS NULL AND e."kind" IN ('REMOVED', 'FAILED')
    WHERE ${Prisma.join(conditions, ' AND ')}
    ORDER BY i."placedOn" DESC, p."lastName", p."firstName", i."id"
    LIMIT ${IMPLANT_LOT_SEARCH_LIMIT}`;
}

/**
 * Todo bajo `runWithTenant` (RLS FORCE). `users` y `tenants` son globales: se
 * leen por el id de la fila o del contexto. El repositorio NUNCA actualiza el
 * contenido de un implante: solo inserta, anula y marca la entrega (lo único
 * que admite el trigger `dx_patient_implants_immutable`); los hitos, igual:
 * solo inserta y anula (`dx_implant_milestones_guard`).
 */
@Injectable()
export class PrismaPatientImplantRepository implements PatientImplantRepository {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tenantContext: TenantContextService,
  ) {}

  async loadPatient(patientId: string): Promise<ImplantCardPatient | null> {
    const row = await this.prisma.runWithTenant((tx) =>
      tx.patient.findFirst({
        where: { id: patientId, deletedAt: null },
        select: {
          id: true,
          firstName: true,
          lastName: true,
          documentType: true,
          docTypeLabel: true,
          docNumber: true,
          birthDate: true,
        },
      }),
    );
    if (!row) return null;
    const { documentType, ...patient } = row;
    return { ...patient, docType: documentType };
  }

  resolveLocation(): Promise<{ id: string; timeZone: string }> {
    const tenantId = this.tenantContext.requireTenantId();
    return this.prisma.runWithTenant(async (tx) => {
      // DX-089: la sede del request o la de escritura de la sesión.
      const id = await this.tenantContext.writeLocationId(tx);
      const zoneOf = await resolveLocationTimeZones(tx, tenantId, [id]);
      return { id, timeZone: zoneOf(id) };
    });
  }

  async planItemBelongsToPatient(
    planItemId: string,
    patientId: string,
  ): Promise<boolean> {
    const item = await this.prisma.runWithTenant((tx) =>
      tx.treatmentPlanItem.findFirst({
        where: {
          id: planItemId,
          deletedAt: null,
          plan: { patientId, deletedAt: null },
        },
        select: { id: true },
      }),
    );
    return item !== null;
  }

  async create(input: CreatePatientImplantRepoInput): Promise<PatientImplant> {
    const tenantId = this.tenantContext.requireTenantId();
    const { placedOn, ...rest } = input;
    const row = await this.prisma.runWithTenant((tx) =>
      tx.patientImplant.create({
        data: { ...rest, tenantId, placedOn: fromDateOnly(placedOn) },
        include: implantInclude(this.tenantContext.requireTenantId()),
      }),
    );
    return mapRow(row);
  }

  async listByPatient(patientId: string): Promise<PatientImplant[]> {
    const rows = await this.prisma.runWithTenant((tx) =>
      tx.patientImplant.findMany({
        where: { patientId },
        orderBy: [{ placedOn: 'desc' }, { createdAt: 'desc' }],
        include: implantInclude(this.tenantContext.requireTenantId()),
      }),
    );
    return rows.map(mapRow);
  }

  async listByPatientOn(
    patientId: string,
    placedOn: string,
  ): Promise<PatientImplant[]> {
    const rows = await this.prisma.runWithTenant((tx) =>
      tx.patientImplant.findMany({
        where: { patientId, placedOn: fromDateOnly(placedOn) },
        orderBy: [{ createdAt: 'asc' }],
        include: implantInclude(this.tenantContext.requireTenantId()),
      }),
    );
    return rows.map(mapRow);
  }

  async findById(id: string): Promise<PatientImplant | null> {
    const row = await this.prisma.runWithTenant((tx) =>
      tx.patientImplant.findFirst({
        where: { id },
        include: implantInclude(this.tenantContext.requireTenantId()),
      }),
    );
    return row ? mapRow(row) : null;
  }

  /**
   * `updateMany … WHERE voidedAt IS NULL`: una segunda anulación concurrente,
   * al re-evaluar el WHERE tras el bloqueo de la fila, ya no la ve.
   */
  void(
    id: string,
    input: { voidedById: string; voidedAt: Date; reason: string },
  ): Promise<VoidImplantOutcome> {
    return this.prisma.runWithTenant(async (tx) => {
      const { count } = await tx.patientImplant.updateMany({
        where: { id, voidedAt: null },
        data: {
          voidedAt: input.voidedAt,
          voidedById: input.voidedById,
          voidReason: input.reason,
        },
      });
      const row = await tx.patientImplant.findFirst({
        where: { id },
        include: implantInclude(this.tenantContext.requireTenantId()),
      });
      if (!row) return { kind: 'NOT_FOUND' };
      if (count === 0) return { kind: 'ALREADY_VOIDED' };
      return { kind: 'VOIDED', implant: mapRow(row) };
    });
  }

  /**
   * La fila del implante se bloquea antes de leer sus hitos: dos altas a la
   * vez se validan una detrás de otra, y no se cuela un hito en un implante
   * que se está anulando.
   */
  addMilestone(
    implantId: string,
    input: NormalizedMilestone & { locationId: string; professionalId: string },
    assertFits: (implant: PatientImplant) => void,
  ): Promise<PatientImplant | null> {
    const tenantId = this.tenantContext.requireTenantId();
    return this.prisma.runWithTenant(async (tx) => {
      await tx.$queryRaw`
        SELECT 1 FROM "patient_implants"
        WHERE "tenantId" = ${tenantId}::uuid AND "id" = ${implantId}::uuid
        FOR UPDATE`;
      const query = {
        where: { id: implantId },
        include: implantInclude(tenantId),
      };
      const current = await tx.patientImplant.findFirst(query);
      if (!current) return null;
      assertFits(mapRow(current));
      const { occurredOn, ...rest } = input;
      await tx.implantMilestone.create({
        data: {
          ...rest,
          tenantId,
          implantId,
          occurredOn: fromDateOnly(occurredOn),
        },
      });
      return mapRow(await tx.patientImplant.findFirstOrThrow(query));
    });
  }

  /** Como `void`: el WHERE descarta una segunda anulación concurrente. */
  voidMilestone(
    implantId: string,
    milestoneId: string,
    input: { voidedById: string; voidedAt: Date; reason: string },
  ): Promise<VoidMilestoneOutcome> {
    return this.prisma.runWithTenant(async (tx) => {
      const { count } = await tx.implantMilestone.updateMany({
        where: { id: milestoneId, implantId, voidedAt: null },
        data: {
          voidedAt: input.voidedAt,
          voidedById: input.voidedById,
          voidReason: input.reason,
        },
      });
      const row = await tx.patientImplant.findFirst({
        where: { id: implantId, milestones: { some: { id: milestoneId } } },
        include: implantInclude(this.tenantContext.requireTenantId()),
      });
      if (!row) return { kind: 'NOT_FOUND' };
      if (count === 0) return { kind: 'ALREADY_VOIDED' };
      return { kind: 'VOIDED', implant: mapRow(row) };
    });
  }

  async markCardDelivered(
    patientId: string,
    placedOn: string,
    input: { deliveredById: string; deliveredAt: Date },
  ): Promise<void> {
    await this.prisma.runWithTenant((tx) =>
      tx.patientImplant.updateMany({
        where: {
          patientId,
          placedOn: fromDateOnly(placedOn),
          voidedAt: null,
          cardDeliveredAt: null,
        },
        data: {
          cardDeliveredAt: input.deliveredAt,
          cardDeliveredById: input.deliveredById,
        },
      }),
    );
  }

  async clinicName(): Promise<string> {
    const tenantId = this.tenantContext.requireTenantId();
    const tenant = await this.prisma.runWithTenant((tx) =>
      tx.tenant.findFirst({ where: { id: tenantId }, select: { name: true } }),
    );
    return tenant?.name ?? '';
  }

  regional(
    locationId: string | undefined,
  ): Promise<DocumentRegionalDto | null> {
    const tenantId = this.tenantContext.requireTenantId();
    return this.prisma.runWithTenant((tx) =>
      loadDocumentRegional(
        tx,
        tenantId,
        locationId ?? this.tenantContext.getLocationId() ?? null,
      ),
    );
  }

  locations(ids: string[]): Promise<ImplantCardLocation[]> {
    return this.prisma.runWithTenant((tx) =>
      tx.location.findMany({
        where: { id: { in: ids } },
        orderBy: { createdAt: 'asc' },
        select: { id: true, name: true, address: true },
      }),
    );
  }

  /** Fabricantes y sistemas ya usados por la clínica (también anulados). */
  async catalog(): Promise<ImplantCatalogEntry[]> {
    const rows = await this.prisma.runWithTenant((tx) =>
      tx.patientImplant.groupBy({
        by: ['manufacturer', 'system'],
        orderBy: [{ manufacturer: 'asc' }, { system: 'asc' }],
      }),
    );
    const byManufacturer = new Map<string, string[]>();
    for (const row of rows) {
      const systems = byManufacturer.get(row.manufacturer) ?? [];
      if (row.system) systems.push(row.system);
      byManufacturer.set(row.manufacturer, systems);
    }
    return [...byManufacturer].map(([manufacturer, systems]) => ({
      manufacturer,
      systems,
    }));
  }

  /** Ver `implantLotSearchSql`. */
  async searchByLot(
    query: ImplantLotQuery,
    names: DocumentTypeNamesBook,
  ): Promise<ImplantLotMatch[]> {
    const sql = implantLotSearchSql(
      this.tenantContext.requireTenantId(),
      query,
    );
    const rows = await this.prisma.runWithTenant((tx) =>
      tx.$queryRaw<LotRow[]>(sql),
    );
    return rows.map((r) => ({
      implantId: r.implantId,
      patientId: r.patientId,
      patientName: `${r.firstName} ${r.lastName}`.trim(),
      patientDocument: documentText(
        documentTypeName(
          r.documentType,
          r.docTypeLabel,
          names.forLocation(r.locationId),
        ),
        r.docNumber,
      ),
      phone: r.phone,
      placedOn: toDateOnly(r.placedOn),
      toothNumber: r.toothNumber,
      kind: r.kind,
      manufacturer: r.manufacturer,
      system: r.system,
      reference: r.reference,
      lot: r.lot,
      professionalName: r.professionalName,
      locationName: r.locationName,
      voided: r.voided,
      status: r.status,
      endedOn: r.endedOn ? toDateOnly(r.endedOn) : null,
      endReason: r.endReason,
    }));
  }
}
