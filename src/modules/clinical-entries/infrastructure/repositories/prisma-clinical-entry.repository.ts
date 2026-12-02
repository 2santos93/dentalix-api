import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../../shared/prisma/prisma.service';
import { TenantContextService } from '../../../../shared/tenancy/tenant-context.service';
import { requireLocationTimeZone } from '../../../../shared/locations/location-time-zone';
import {
  ClinicalEntryAppointmentRef,
  ClinicalEntryRepository,
  CreateClinicalEntryRepoInput,
  ListClinicalEntriesParams,
} from '../../domain/ports/clinical-entry-repository.port';
import {
  ClinicalEntry,
  type CreatedClinicalEntryRecord,
} from '../../domain/entities/clinical-entry.entity';
import { entryCivilDay } from '../../domain/entry-date-rules';
import { recallFromClinicalEntry } from '../../../recall/infrastructure/recall-manual-write';
import {
  ADDENDA_ORDER,
  mapAddendum,
} from './prisma-clinical-entry-addendum.repository';
import { licenseSnapshot } from '../../domain/author-license';
import type { IdempotentRecord } from '../../../../shared/validation/idempotent-create';
import {
  membershipNameSelect,
  membershipDisplayName,
} from '../../../../shared/staff/staff-display-name';

/**
 * DX-540: registro profesional vigente del usuario en la clínica de `tx` (la
 * membresía tiene RLS: solo la de esta clínica), recortado o null.
 */
export async function membershipLicense(
  tx: Prisma.TransactionClient,
  userId: string,
): Promise<string | null> {
  const membership = await tx.clinicMembership.findFirst({
    where: { userId, deletedAt: null },
    select: { professionalLicense: true },
  });
  return licenseSnapshot(membership?.professionalLicense);
}

/** DX-170: lo que la ficha muestra de la cita ligada. */
const APPOINTMENT_SUMMARY = {
  select: { id: true, start: true, providerId: true },
} as const;

/** DX-212: diagnósticos con su texto CIE-10, el principal primero. */
const DIAGNOSES = {
  orderBy: { position: 'asc' },
} as const;

type PrismaClinicalEntry = Prisma.ClinicalEntryGetPayload<{
  include: {
    addenda: true;
    appointment: typeof APPOINTMENT_SUMMARY;
    diagnoses: typeof DIAGNOSES;
  };
}>;

function mapToEntity(
  row: PrismaClinicalEntry,
  providerNames: Map<string, string>,
): ClinicalEntry {
  return {
    id: row.id,
    tenantId: row.tenantId,
    patientId: row.patientId,
    entryDate: row.entryDate,
    reason: row.reason,
    notes: row.notes,
    performedById: row.performedById,
    authorProfessionalLicense: row.authorProfessionalLicense,
    appointmentId: row.appointmentId,
    templateId: row.templateId,
    appointment: row.appointment
      ? {
          id: row.appointment.id,
          start: row.appointment.start,
          providerId: row.appointment.providerId,
          providerName: providerNames.get(row.appointment.providerId) ?? null,
        }
      : null,
    createdAt: row.createdAt,
    addenda: row.addenda.map(mapAddendum),
    diagnoses: row.diagnoses.map((d) => ({
      id: d.id,
      icd10Code: d.icd10Code,
      labelEs: d.labelEs,
      kind: d.kind,
      toothFdi: d.toothFdi,
      position: d.position,
    })),
  };
}

/**
 * Nombres de los profesionales de las citas ligadas. El profesional es un
 * usuario global: su nombre se lee a través de la membresía, que tiene RLS,
 * así que solo aparece si es (o fue) de esta clínica. Sin filtrar `deletedAt`:
 * si dejó la clínica, la cita sigue siendo suya.
 */
async function providerNamesOf(
  tx: Prisma.TransactionClient,
  rows: PrismaClinicalEntry[],
): Promise<Map<string, string>> {
  const ids = [
    ...new Set(
      rows.flatMap((r) => (r.appointment ? [r.appointment.providerId] : [])),
    ),
  ];
  if (ids.length === 0) return new Map();
  const memberships = await tx.clinicMembership.findMany({
    where: { userId: { in: ids } },
    select: { userId: true, ...membershipNameSelect },
  });
  return new Map(memberships.map((m) => [m.userId, membershipDisplayName(m)]));
}

@Injectable()
export class PrismaClinicalEntryRepository implements ClinicalEntryRepository {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tenantContext: TenantContextService,
  ) {}

  /**
   * `tenantId` is NOT NULL at the DB level with no column default that
   * autofills from the RLS GUC, so — unlike a plain SELECT, which RLS
   * filters transparently — an INSERT still needs the app to supply it
   * explicitly. We never take it from the input (never from the client); we
   * read it from the same request-scoped context that `runWithTenant(fn)`
   * uses to set `app.current_tenant` (see PrismaMedicalHistoryRepository /
   * PrismaDentalCatalogRepository for the same convention).
   */
  private requireTenantId(): string {
    const tenantId = this.tenantContext.getTenantId();
    if (!tenantId) {
      throw new Error('No tenant in context');
    }
    return tenantId;
  }

  async create(
    input: CreateClinicalEntryRepoInput,
  ): Promise<CreatedClinicalEntryRecord> {
    const tenantId = this.requireTenantId();

    // Append-only: this is a plain INSERT. There is no update/delete method
    // on this repository at all — immutability enforced at the interface
    // level, not just by convention.
    return this.prisma.runWithTenant(async (tx) => {
      // La cita ya fue validada por el caso de uso; conserva su sede aunque
      // el request tenga otra sede activa. Sin cita usa el contexto seguro.
      const appointment = input.appointmentId
        ? await tx.appointment.findFirstOrThrow({
            where: { id: input.appointmentId, patientId: input.patientId },
            select: { locationId: true },
          })
        : null;
      const locationId =
        appointment?.locationId ??
        (await this.tenantContext.writeLocationId(tx));
      // DX-540: foto del registro del autor en la misma transacción que la
      // firma; el trigger DX-038 impide cambiarla después.
      const authorProfessionalLicense = await membershipLicense(
        tx,
        input.performedById,
      );
      const row = await tx.clinicalEntry.create({
        data: {
          tenantId,
          patientId: input.patientId,
          locationId,
          entryDate: input.entryDate ?? new Date(),
          reason: input.reason,
          notes: input.notes,
          performedById: input.performedById,
          authorProfessionalLicense,
          // DX-170: FK compuestas — la cita tiene que ser de esta clínica y
          // de este paciente; la plantilla, de esta clínica.
          appointmentId: input.appointmentId,
          templateId: input.templateId,
          // DX-574: inalterables como el resto de la fila (trigger DX-038).
          idempotencyKey: input.idempotency?.key ?? null,
          idempotencyFingerprint: input.idempotency?.fingerprint ?? null,
          // DX-212: en la MISMA transacción que la evolución (un trigger
          // rechaza un diagnóstico añadido a una evolución ya guardada).
          diagnoses: input.diagnoses?.length
            ? {
                // tenantId y patientId los pone la relación (FK compuesta).
                create: input.diagnoses.map((d) => ({
                  icd10Code: d.icd10Code,
                  kind: d.kind,
                  toothFdi: d.toothFdi,
                  position: d.position,
                })),
              }
            : undefined,
        },
        include: {
          addenda: true,
          appointment: APPOINTMENT_SUMMARY,
          diagnoses: DIAGNOSES,
        },
      });
      const entry = mapToEntity(row, await providerNamesOf(tx, [row]));
      if (!input.recall && !input.attach)
        return { ...entry, recallUpdates: [] };
      // La zona de la sede decide el día civil de la evolución (recall y
      // registros que cuelgan de ella).
      const location = await tx.location.findFirstOrThrow({
        where: { id: locationId },
        select: { id: true, timeZone: true },
      });
      // DX-190: lo que documenta la evolución (control de ortodoncia), en la
      // MISMA transacción: si falla, la evolución no se guarda.
      if (input.attach) {
        await input.attach(tx, {
          id: row.id,
          locationId,
          entryDay: entryCivilDay(
            row.entryDate,
            requireLocationTimeZone(location),
          ),
        });
      }
      if (!input.recall) return { ...entry, recallUpdates: [] };
      // DX-015-bis (D18): el recall en la MISMA transacción; un 422 (tipo
      // inexistente o retirado) deshace también la evolución. La base de un
      // recall nuevo es el día civil de la evolución en la zona de su sede.
      const recallUpdates = await recallFromClinicalEntry(tx, {
        tenantId,
        patientId: input.patientId,
        entryId: row.id,
        recallTypeId: input.recall.recallTypeId,
        intervalMonths: input.recall.intervalMonths,
        entryDay: entryCivilDay(
          row.entryDate,
          requireLocationTimeZone(location),
        ),
        locationId,
        actorId: input.performedById,
        audit: input.audit,
      });
      return { ...entry, recallUpdates };
    });
  }

  findByIdempotencyKey(
    key: string,
  ): Promise<IdempotentRecord<ClinicalEntry> | null> {
    const tenantId = this.requireTenantId();
    return this.prisma.runWithTenant(async (tx) => {
      const row = await tx.clinicalEntry.findFirst({
        where: { tenantId, idempotencyKey: key },
        include: {
          addenda: { orderBy: ADDENDA_ORDER },
          appointment: APPOINTMENT_SUMMARY,
          diagnoses: DIAGNOSES,
        },
      });
      if (!row) return null;
      return {
        fingerprint: row.idempotencyFingerprint,
        value: mapToEntity(row, await providerNamesOf(tx, [row])),
      };
    });
  }

  authorLicense(userId: string): Promise<string | null> {
    return this.prisma.runWithTenant((tx) => membershipLicense(tx, userId));
  }

  writeLocationTimeZone(): Promise<string> {
    return this.prisma.runWithTenant(async (tx) => {
      const locationId = await this.tenantContext.writeLocationId(tx);
      const location = await tx.location.findFirstOrThrow({
        where: { id: locationId },
        select: { id: true, timeZone: true },
      });
      return requireLocationTimeZone(location);
    });
  }

  async findAppointment(
    id: string,
  ): Promise<ClinicalEntryAppointmentRef | null> {
    const tenantId = this.requireTenantId();
    return this.prisma.runWithTenant(async (tx) => {
      const row = await tx.appointment.findFirst({
        where: { id, tenantId, deletedAt: null },
        select: {
          id: true,
          patientId: true,
          status: true,
          start: true,
          locationId: true,
          location: { select: { id: true, timeZone: true } },
        },
      });
      if (!row) return null;
      return {
        id: row.id,
        patientId: row.patientId,
        status: row.status,
        start: row.start,
        locationId: row.locationId,
        timeZone: requireLocationTimeZone(row.location),
      };
    });
  }

  async listByPatient(
    patientId: string,
    params?: ListClinicalEntriesParams,
  ): Promise<ClinicalEntry[]> {
    const where: Prisma.ClinicalEntryWhereInput = {
      patientId,
      deletedAt: null,
      ...(params?.from || params?.to
        ? {
            entryDate: {
              ...(params.from ? { gte: params.from } : {}),
              ...(params.to ? { lte: params.to } : {}),
            },
          }
        : {}),
    };

    return this.prisma.runWithTenant(async (tx) => {
      const rows = await tx.clinicalEntry.findMany({
        where,
        orderBy: [{ entryDate: 'desc' }, { id: 'desc' }],
        // DX-038: las adendas viajan con su evolución, en orden cronológico.
        include: {
          addenda: { orderBy: ADDENDA_ORDER },
          appointment: APPOINTMENT_SUMMARY,
          diagnoses: DIAGNOSES,
        },
      });
      const names = await providerNamesOf(tx, rows);
      return rows.map((row) => mapToEntity(row, names));
    });
  }

  async existingIcd10Codes(codes: string[]): Promise<Set<string>> {
    // Tabla global de referencia (sin RLS): no necesita el tenant.
    const rows = await this.prisma.icd10Code.findMany({
      where: { code: { in: codes } },
      select: { code: true },
    });
    return new Set(rows.map((r) => r.code));
  }
}
