import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { AppointmentStatus, Prisma } from '@prisma/client';
import { PrismaService } from '../../../../shared/prisma/prisma.service';
import { TenantContextService } from '../../../../shared/tenancy/tenant-context.service';
import { resolveLocationTimeZones } from '../../../../shared/locations/location-time-zone';
import {
  APPOINTMENT_PATIENT_ARCHIVED_MESSAGE,
  lockLivePatientOrConflict,
} from '../../../../shared/patients/lock-live-patient';
import { writeAuditEvent } from '../../../audit/infrastructure/prisma-audit-event.repository';
import { leadsOnAppointmentCreatedInTx } from '../../../leads/infrastructure/lead-from-appointment';
import { recallOnAppointmentBookedInTx } from '../../../recall/infrastructure/recall-from-appointment';
import {
  hardBlockOver,
  lockAgenda,
} from '../../../schedule-blocks/infrastructure/agenda-lock';
import { ScheduleBlockedRaceError } from '../../../schedule-blocks/domain/schedule-block-rules';
import type { Appointment } from '../../domain/entities/appointment.entity';
import { FAMILY_BLOCK_MAX } from '../../domain/family-block-openings';
import { SeriesSlotWriteError } from '../../domain/ports/appointment-series-repository.port';
import {
  FAMILY_MEMBERS_MAX,
  FamilyBlockFullError,
  FamilyBlockStaleError,
  type CreateFamilyBlockInput,
  type FamilyBlockRepository,
  type FamilyMember,
} from '../../domain/ports/family-block-repository.port';
import { isDeadlock } from './prisma-appointment-series.repository';
import {
  INCLUDE_PATIENT_NAME,
  mapToEntity,
} from './prisma-appointment.repository';

/** Hasta 6 citas en una transacción, con esperas de candado (como las series). */
const FAMILY_BLOCK_TX_TIMEOUT_MS = 20_000;

interface UpcomingRow {
  patientId: string;
  appointmentId: string;
  start: Date;
  locationId: string;
  locationName: string;
  familyBlockId: string | null;
}

interface RecallRow {
  patientId: string;
  recallId: string;
  recallTypeName: string;
  dueAt: string;
  appointmentTypeId: string | null;
}

@Injectable()
export class PrismaFamilyBlockRepository implements FamilyBlockRepository {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tenantContext: TenantContextService,
  ) {}

  /**
   * Los ids del grupo familiar de `patientId`, sin él ni los archivados:
   * raíces = él y sus responsables con ficha; más los que están a cargo de
   * alguna raíz (sus hijos, sus hermanos).
   */
  private relatives(patientId: string): Prisma.Sql {
    const tenantId = this.tenantContext.requireTenantId();
    return Prisma.sql`
      WITH roots AS (
        SELECT ${patientId}::uuid AS "id"
        UNION
        SELECT r."responsiblePatientId"
          FROM "patient_responsible_parties" r
          JOIN "patients" rp
            ON rp."tenantId" = r."tenantId" AND rp."id" = r."responsiblePatientId"
         WHERE r."tenantId" = ${tenantId}::uuid
           AND r."patientId" = ${patientId}::uuid
           AND r."deletedAt" IS NULL
           AND rp."deletedAt" IS NULL
      ),
      relatives AS (
        SELECT "id" FROM roots
        UNION
        SELECT r."patientId"
          FROM "patient_responsible_parties" r
          JOIN roots ON roots."id" = r."responsiblePatientId"
         WHERE r."tenantId" = ${tenantId}::uuid
           AND r."deletedAt" IS NULL
      )
      SELECT p."id", p."firstName", p."lastName"
        FROM "patients" p
        JOIN relatives ON relatives."id" = p."id"
       WHERE p."tenantId" = ${tenantId}::uuid
         AND p."id" <> ${patientId}::uuid
         AND p."deletedAt" IS NULL`;
  }

  async relativesAmong(
    patientId: string,
    candidateIds: readonly string[],
  ): Promise<Set<string>> {
    if (candidateIds.length === 0) return new Set();
    const rows = await this.prisma.runWithTenant((tx) =>
      tx.$queryRaw<{ id: string }[]>(Prisma.sql`
        ${this.relatives(patientId)}
         AND p."id" = ANY(${[...candidateIds]}::uuid[])`),
    );
    return new Set(rows.map((r) => r.id));
  }

  members(patientId: string, now: Date): Promise<FamilyMember[]> {
    const tenantId = this.tenantContext.requireTenantId();
    const allowed = this.tenantContext.scopeLocationIds();
    return this.prisma.runWithTenant(async (tx) => {
      const people = await tx.$queryRaw<
        { id: string; firstName: string; lastName: string }[]
      >(Prisma.sql`
        ${this.relatives(patientId)}
        ORDER BY p."firstName", p."lastName", p."id"
        LIMIT ${FAMILY_MEMBERS_MAX}`);
      if (people.length === 0) return [];
      const ids = people.map((p) => p.id);
      // La próxima de TODAS las sedes: una que el usuario no puede ver no
      // sale, pero sí evita proponer un control que ya está agendado.
      const upcoming = await tx.$queryRaw<UpcomingRow[]>`
        SELECT a."patientId", a."id" AS "appointmentId", a."start",
               a."locationId", l."name" AS "locationName", a."familyBlockId"
          FROM "appointments" a
          JOIN "locations" l
            ON l."tenantId" = a."tenantId" AND l."id" = a."locationId"
         WHERE a."tenantId" = ${tenantId}::uuid
           AND a."patientId" = ANY(${ids}::uuid[])
           AND a."status" IN ('SCHEDULED', 'CONFIRMED')
           AND a."deletedAt" IS NULL
           AND a."start" >= ${now}
         ORDER BY a."start", a."id"`;
      const busy = new Set(upcoming.map((r) => r.patientId));
      const next = new Map<string, UpcomingRow>();
      for (const row of upcoming) {
        if (next.has(row.patientId)) continue;
        if (allowed === undefined || allowed.includes(row.locationId)) {
          next.set(row.patientId, row);
        }
      }
      const without = ids.filter((id) => !busy.has(id));
      const recalls = without.length
        ? await tx.$queryRaw<RecallRow[]>`
            SELECT DISTINCT ON (pr."patientId")
                   pr."patientId", pr."id" AS "recallId",
                   ty."name" AS "recallTypeName",
                   to_char(pr."dueAt", 'YYYY-MM-DD') AS "dueAt",
                   ap."id" AS "appointmentTypeId"
              FROM "patient_recalls" pr
              JOIN "recall_types" ty
                ON ty."tenantId" = pr."tenantId" AND ty."id" = pr."recallTypeId"
               AND ty."deletedAt" IS NULL
              JOIN "locations" l
                ON l."tenantId" = pr."tenantId"
               AND l."id" = coalesce(pr."visitLocationId", pr."locationId")
              LEFT JOIN "appointment_types" ap
                ON ap."tenantId" = ty."tenantId" AND ap."id" = ty."appointmentTypeId"
               AND ap."active" AND ap."deletedAt" IS NULL
             CROSS JOIN LATERAL (
               SELECT ((${now}::timestamptz) AT TIME ZONE coalesce(l."timeZone", 'UTC'))::date AS "today"
             ) d
             WHERE pr."tenantId" = ${tenantId}::uuid
               AND pr."patientId" = ANY(${without}::uuid[])
               AND pr."active"
               AND pr."dueAt" <= d."today"
               AND (pr."disabledUntil" IS NULL OR pr."disabledUntil" <= d."today")
               AND (${allowed === undefined} OR l."id" = ANY(${allowed ?? []}::uuid[]))
             ORDER BY pr."patientId", pr."dueAt", pr."id"`
        : [];
      const overdue = new Map(recalls.map((r) => [r.patientId, r]));
      const shown = [...next.values()];
      const zoneOf = shown.length
        ? await resolveLocationTimeZones(tx, tenantId, [
            ...new Set(shown.map((r) => r.locationId)),
          ])
        : () => 'UTC';
      return people.map((p): FamilyMember => {
        const visit = next.get(p.id);
        const recall = overdue.get(p.id);
        return {
          patientId: p.id,
          firstName: p.firstName,
          lastName: p.lastName,
          nextAppointment: visit
            ? {
                appointmentId: visit.appointmentId,
                start: visit.start,
                locationId: visit.locationId,
                locationName: visit.locationName,
                timeZone: zoneOf(visit.locationId),
                familyBlockId: visit.familyBlockId,
              }
            : null,
          overdueRecall: recall
            ? {
                recallId: recall.recallId,
                recallTypeName: recall.recallTypeName,
                dueAt: recall.dueAt,
                appointmentTypeId: recall.appointmentTypeId,
              }
            : null,
        };
      });
    });
  }

  async create(
    input: CreateFamilyBlockInput,
  ): Promise<{ familyBlockId: string; appointments: Appointment[] }> {
    try {
      return await this.write(input);
    } catch (error) {
      // Postgres eligió esta transacción para romper un interbloqueo: otro intento.
      if (!isDeadlock(error)) throw error;
      return this.write(input);
    }
  }

  /**
   * Candados en el orden de una cita suelta y de las series, sin ciclos:
   * pacientes (ordenados), las altas de varias citas de la clínica, los
   * profesionales (ordenados), la sede y, al final, la cita de partida.
   */
  private write(
    input: CreateFamilyBlockInput,
  ): Promise<{ familyBlockId: string; appointments: Appointment[] }> {
    const tenantId = this.tenantContext.requireTenantId();
    const { locationId } = input;
    return this.prisma.runWithTenant(
      async (tx) => {
        for (const id of input.slots.map((s) => s.patientId).sort()) {
          await lockLivePatientOrConflict(
            tx,
            id,
            APPOINTMENT_PATIENT_ARCHIVED_MESSAGE,
          );
        }
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(
          hashtext(${'dx_appointment_series:' + tenantId}),
          0
        )`;
        const providers = new Set(input.slots.map((s) => s.providerId));
        for (const providerId of [...providers].sort()) {
          await lockAgenda(tx, tenantId, { providerId, locationId: null });
        }
        await lockAgenda(tx, tenantId, { providerId: null, locationId });

        const joined = await this.blockToJoin(tx, input);
        const familyBlockId = joined ?? randomUUID();
        const ids: string[] = [];
        for (const [position, slot] of input.slots.entries()) {
          try {
            if (await hardBlockOver(tx, { ...slot, locationId })) {
              throw new ScheduleBlockedRaceError();
            }
            const created = await tx.appointment.create({
              data: {
                tenantId,
                locationId,
                patientId: slot.patientId,
                providerId: slot.providerId,
                chairId: slot.chairId,
                appointmentTypeId: slot.appointmentTypeId,
                reason: slot.reason,
                start: slot.start,
                end: slot.end,
                createdById: input.createdById,
                familyBlockId,
              },
              select: { id: true },
            });
            ids.push(created.id);
          } catch (error) {
            throw new SeriesSlotWriteError({ position }, error);
          }
        }
        const { audit } = input;
        const total = ids.length + (input.anchor ? 1 : 0);
        for (const [i, slot] of input.slots.entries()) {
          const actor = {
            actor: { userId: input.createdById, role: input.actorRole },
            locationId,
            requestId: audit.requestId,
            ip: audit.ip,
            userAgent: audit.userAgent,
          };
          await leadsOnAppointmentCreatedInTx(tx, {
            tenantId,
            patientId: slot.patientId,
            appointmentId: ids[i],
            actor,
          });
          await recallOnAppointmentBookedInTx(tx, {
            tenantId,
            patientId: slot.patientId,
            appointmentId: ids[i],
            appointmentTypeId: slot.appointmentTypeId,
            actor,
          });
          await this.auditBlock(tx, input, {
            action: 'CREATE',
            reason: 'APPOINTMENT_FAMILY_BLOCK_CREATED',
            appointmentId: ids[i],
            patientId: slot.patientId,
            familyBlockId,
            total,
          });
        }
        if (input.anchor && joined === null) {
          const anchor = await tx.appointment.update({
            where: { id: input.anchor.id },
            data: { familyBlockId },
            select: { patientId: true },
          });
          await this.auditBlock(tx, input, {
            action: 'UPDATE',
            reason: 'APPOINTMENT_FAMILY_BLOCK_JOINED',
            appointmentId: input.anchor.id,
            patientId: anchor.patientId,
            familyBlockId,
            total,
          });
        }
        const rows = await tx.appointment.findMany({
          where: { id: { in: ids } },
          include: INCLUDE_PATIENT_NAME,
        });
        const byId = new Map(rows.map((r) => [r.id, mapToEntity(r)]));
        return {
          familyBlockId,
          appointments: ids.map((id) => byId.get(id)!),
        };
      },
      { timeout: FAMILY_BLOCK_TX_TIMEOUT_MS },
    );
  }

  /**
   * El bloque al que se suman las citas: el de la de partida (bloqueada y tal
   * como se leyó) o `null` si aún no tiene.
   */
  private async blockToJoin(
    tx: Prisma.TransactionClient,
    input: CreateFamilyBlockInput,
  ): Promise<string | null> {
    if (!input.anchor) return null;
    const [row] = await tx.$queryRaw<
      {
        status: AppointmentStatus;
        start: Date;
        locationId: string;
        familyBlockId: string | null;
      }[]
    >`
      SELECT "status", "start", "locationId", "familyBlockId"
        FROM "appointments"
       WHERE "id" = ${input.anchor.id}::uuid AND "deletedAt" IS NULL
         FOR UPDATE`;
    if (
      !row ||
      row.status !== input.anchor.status ||
      row.start.getTime() !== input.anchor.start.getTime() ||
      row.locationId !== input.locationId
    ) {
      throw new FamilyBlockStaleError();
    }
    if (row.familyBlockId === null) return null;
    const live = await tx.appointment.count({
      where: {
        familyBlockId: row.familyBlockId,
        deletedAt: null,
        status: { not: AppointmentStatus.CANCELLED },
      },
    });
    if (live + input.slots.length > FAMILY_BLOCK_MAX) {
      throw new FamilyBlockFullError();
    }
    return row.familyBlockId;
  }

  /** Un evento por cita: cada una es de un paciente distinto. */
  private async auditBlock(
    tx: Prisma.TransactionClient,
    input: CreateFamilyBlockInput,
    event: {
      action: 'CREATE' | 'UPDATE';
      reason: string;
      appointmentId: string;
      patientId: string;
      familyBlockId: string;
      total: number;
    },
  ): Promise<void> {
    const { audit } = input;
    await writeAuditEvent(tx, {
      tenantId: this.tenantContext.requireTenantId(),
      locationId: audit.locationId,
      actor: {
        kind: 'user',
        userId: audit.actor.userId,
        role: audit.actor.role,
      },
      action: event.action,
      resourceType: 'APPOINTMENT',
      resourceId: event.appointmentId,
      patient: { kind: 'patient', id: event.patientId },
      requestId: audit.requestId,
      ip: audit.ip,
      userAgent: audit.userAgent,
      metadata: {
        reason: event.reason,
        familyBlock: {
          familyBlockId: event.familyBlockId,
          appointments: event.total,
        },
      },
    });
  }
}
