import { Injectable } from '@nestjs/common';
import { AppointmentStatus, Prisma } from '@prisma/client';
import { PrismaService } from '../../../../shared/prisma/prisma.service';
import { TenantContextService } from '../../../../shared/tenancy/tenant-context.service';
import { writeAuditEvent } from '../../../audit/infrastructure/prisma-audit-event.repository';
import { leadsOnAppointmentCreatedInTx } from '../../../leads/infrastructure/lead-from-appointment';
import { recallOnAppointmentBookedInTx } from '../../../recall/infrastructure/recall-from-appointment';
import {
  hardBlockOver,
  lockAgenda,
} from '../../../schedule-blocks/infrastructure/agenda-lock';
import {
  APPOINTMENT_PATIENT_ARCHIVED_MESSAGE,
  lockLivePatientOrConflict,
} from '../../../../shared/patients/lock-live-patient';
import { ScheduleBlockedRaceError } from '../../../schedule-blocks/domain/schedule-block-rules';
import {
  loadMajorityReview,
  loadNoticeResponsibles,
  loadTenantMajorityAge,
} from '../../../patients/infrastructure/notices/notice-context';
import { requireLocationTimeZone } from '../../../../shared/locations/location-time-zone';
import { EmailQuotaExceededError } from '../../../notifications/email/domain/email-quota-exceeded.error';
import { OutboundMessages } from '../../../notifications/outbound/application/outbound-messages.service';
import type { Appointment } from '../../domain/entities/appointment.entity';
import { isPlanItemConflict } from '../appointment-plan-items';
import {
  SeriesSlotWriteError,
  SeriesStaleError,
  type AppointmentSeriesRepository,
  type AppointmentSeriesSnapshot,
  type ApplySeriesChangesInput,
  type CreateSeriesRepoInput,
  type SeriesNoticeContext,
  type SeriesNoticeOutcome,
} from '../../domain/ports/appointment-series-repository.port';
import {
  INCLUDE_PATIENT_NAME,
  PrismaAppointmentRepository,
  mapToEntity,
} from './prisma-appointment.repository';
import {
  membershipNameSelect,
  membershipDisplayName,
} from '../../../../shared/staff/staff-display-name';

/** Una serie con ≤ 26 citas: la transacción tiene un tope algo mayor (DX-431). */
const SERIES_TX_TIMEOUT_MS = 20_000;

/** SQLSTATE 40P01: interbloqueo (Postgres eligió esta transacción). */
export function isDeadlock(error: unknown): boolean {
  const cause = error instanceof SeriesSlotWriteError ? error.cause : error;
  if (cause instanceof Prisma.PrismaClientKnownRequestError) {
    const meta = cause.meta as { code?: string } | undefined;
    return meta?.code === '40P01' || cause.message.includes('40P01');
  }
  if (cause instanceof Prisma.PrismaClientUnknownRequestError) {
    return cause.message.includes('40P01') || /deadlock/i.test(cause.message);
  }
  return false;
}

/**
 * DX-562: series de citas. La serie y sus citas, la cancelación y el
 * movimiento de «esta y las siguientes», cada uno en UNA transacción.
 *
 * Candados (siempre en este orden, sin ciclos): primero el de las series de
 * la clínica (`dx_appointment_series:<tenant>`), que serializa dos series a
 * la vez de la misma clínica (sus filas cruzadas por sillón o paciente no
 * llegan a esperarse en las EXCLUDE); luego el de la agenda (profesionales en
 * orden y la sede, DX-149), el mismo que toma una cita suelta. Una cita suelta
 * no toma el de las series: solo escribe una fila y no puede cerrar un ciclo.
 */
@Injectable()
export class PrismaAppointmentSeriesRepository implements AppointmentSeriesRepository {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tenantContext: TenantContextService,
    private readonly appointments: PrismaAppointmentRepository,
    private readonly outbound: OutboundMessages,
  ) {}

  private requireTenantId(): string {
    const tenantId = this.tenantContext.getTenantId();
    if (!tenantId) throw new Error('No tenant in context');
    return tenantId;
  }

  async findById(id: string): Promise<AppointmentSeriesSnapshot | null> {
    return this.prisma.runWithTenant(async (tx) => {
      const series = await tx.appointmentSeries.findFirst({
        where: { id },
        select: {
          id: true,
          intervalWeeks: true,
          occurrences: true,
        },
      });
      if (!series) return null;
      const rows = await tx.appointment.findMany({
        where: { seriesId: id, deletedAt: null },
        orderBy: [{ seriesIndex: 'asc' }, { id: 'asc' }],
        include: INCLUDE_PATIENT_NAME,
      });
      return { ...series, appointments: rows.map(mapToEntity) };
    });
  }

  private async lockSeries(
    tx: Prisma.TransactionClient,
    tenantId: string,
  ): Promise<void> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(
      hashtext(${'dx_appointment_series:' + tenantId}),
      0
    )`;
  }

  /** Un intento, y otro si Postgres lo eligió para romper un interbloqueo. */
  private async retryOnDeadlock<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      if (!isDeadlock(error)) throw error;
      return run();
    }
  }

  create(input: CreateSeriesRepoInput): Promise<{
    seriesId: string;
    appointments: Appointment[];
    notice: SeriesNoticeOutcome;
  }> {
    const tenantId = this.requireTenantId();
    return this.retryOnDeadlock(() =>
      this.prisma.runWithTenant(
        async (tx) => {
          // DX-511: el paciente vivo primero (FOR KEY SHARE), en el orden de
          // archivar; ver PrismaAppointmentRepository.create.
          await lockLivePatientOrConflict(
            tx,
            input.patientId,
            APPOINTMENT_PATIENT_ARCHIVED_MESSAGE,
          );
          await this.lockSeries(tx, tenantId);
          await lockAgenda(tx, tenantId, {
            providerId: input.providerId,
            locationId: input.locationId,
          });
          const series = await tx.appointmentSeries.create({
            data: {
              tenantId,
              intervalWeeks: input.intervalWeeks,
              occurrences: input.slots.length,
              createdById: input.createdById,
            },
            select: { id: true },
          });
          const ids: string[] = [];
          for (const [position, slot] of input.slots.entries()) {
            try {
              // DX-149: un bloqueo creado a la vez ya se ve con el candado.
              if (
                await hardBlockOver(tx, {
                  providerId: input.providerId,
                  locationId: input.locationId,
                  start: slot.start,
                  end: slot.end,
                })
              ) {
                throw new ScheduleBlockedRaceError();
              }
              const created = await tx.appointment.create({
                data: {
                  tenantId,
                  locationId: input.locationId,
                  patientId: input.patientId,
                  providerId: input.providerId,
                  start: slot.start,
                  end: slot.end,
                  reason: input.reason,
                  notes: input.notes,
                  createdById: input.createdById,
                  appointmentTypeId: input.appointmentTypeId,
                  chairId: input.chairId,
                  seriesId: series.id,
                  seriesIndex: position + 1,
                },
                select: { id: true },
              });
              ids.push(created.id);
            } catch (error) {
              throw new SeriesSlotWriteError({ position }, error);
            }
          }
          // DX-556: «Cita agendada» del prospecto UNA vez por serie, con la
          // primera cita (la que se guarda como su primera cita).
          await leadsOnAppointmentCreatedInTx(tx, {
            tenantId,
            patientId: input.patientId,
            appointmentId: ids[0],
            actor: {
              actor: {
                userId: input.createdById,
                role: input.actorRole,
              },
              locationId: input.locationId,
              requestId: input.audit.requestId,
              ip: input.audit.ip,
              userAgent: input.audit.userAgent,
            },
          });
          // DX-465 (D6): la serie cierra el ciclo del recall UNA vez, con la
          // primera cita (las demás son del mismo tratamiento).
          await recallOnAppointmentBookedInTx(tx, {
            tenantId,
            patientId: input.patientId,
            appointmentId: ids[0],
            appointmentTypeId: input.appointmentTypeId,
            actor: {
              actor: {
                userId: input.createdById,
                role: input.actorRole,
              },
              locationId: input.locationId,
              requestId: input.audit.requestId,
              ip: input.audit.ip,
              userAgent: input.audit.userAgent,
            },
          });
          await writeAuditEvent(tx, {
            tenantId,
            locationId: input.audit.locationId,
            actor: {
              kind: 'user',
              userId: input.audit.actor.userId,
              role: input.audit.actor.role,
            },
            action: 'CREATE',
            resourceType: 'APPOINTMENT',
            resourceId: ids[0],
            patient: { kind: 'patient', id: input.patientId },
            requestId: input.audit.requestId,
            ip: input.audit.ip,
            userAgent: input.audit.userAgent,
            metadata: {
              reason: 'APPOINTMENT_SERIES_CREATED',
              appointmentSeries: {
                seriesId: series.id,
                appointmentIds: ids,
                dates: input.slots.map((s) => s.start.toISOString()),
                intervalWeeks: input.intervalWeeks,
              },
            },
          });
          const notice = input.email
            ? await this.enqueueNotice(tx, input.email, ids[0])
            : null;
          const rows = await tx.appointment.findMany({
            where: { seriesId: series.id },
            orderBy: { seriesIndex: 'asc' },
            include: INCLUDE_PATIENT_NAME,
          });
          return {
            seriesId: series.id,
            appointments: rows.map(mapToEntity),
            notice,
          };
        },
        { timeout: SERIES_TX_TIMEOUT_MS },
      ),
    );
  }

  /**
   * El aviso de la serie dentro de su transacción. El tope de emails lo
   * comprueba el insert bajo su candado (DX-149-bis): el guarda lanza en JS
   * DESPUÉS de leer el recuento y ANTES de insertar, sin ningún error de SQL,
   * así que la transacción sigue sana y la serie se crea sin aviso. Encolado:
   * su registro en `outbound_messages`, QUEUED, con el id que el email lleva
   * en `referenceId`.
   */
  private async enqueueNotice(
    tx: Prisma.TransactionClient,
    email: NonNullable<CreateSeriesRepoInput['email']>,
    firstAppointmentId: string,
  ): Promise<SeriesNoticeOutcome> {
    try {
      await email.insert(tx);
    } catch (error) {
      if (error instanceof EmailQuotaExceededError) return 'QUOTA';
      throw error;
    }
    if (email.optOut) {
      await tx.reminderOptOutLink.create({
        data: {
          tenantId: this.requireTenantId(),
          patientId: email.optOut.patientId,
          tokenHash: email.optOut.tokenHash,
          expiresAt: email.optOut.expiresAt,
        },
        select: { id: true },
      });
    }
    await this.outbound.recordInTx(tx, {
      id: email.outbound.id,
      status: 'QUEUED',
      channel: 'EMAIL',
      template: 'appointment-series',
      recipient: email.outbound.recipient,
      recipientKind: email.outbound.recipientKind,
      appointmentId: firstAppointmentId,
      language: email.outbound.language,
      languageFallbackFrom: email.outbound.languageFallbackFrom,
    });
    return 'QUEUED';
  }

  async applyChanges(input: ApplySeriesChangesInput): Promise<Appointment[]> {
    const tenantId = this.requireTenantId();
    try {
      return await this.prisma.runWithTenant(
        async (tx) => {
          await this.lockSeries(tx, tenantId);
          await this.lockRowsAsPlanned(tx, input.changes);
          if (input.lock) {
            // Todos los profesionales primero (en orden) y luego la sede: el
            // mismo orden que lockAgenda de una cita suelta (profesional →
            // sede), sin ciclos.
            for (const providerId of [
              ...new Set(input.lock.providerIds),
            ].sort()) {
              await lockAgenda(tx, tenantId, { providerId, locationId: null });
            }
            await lockAgenda(tx, tenantId, {
              providerId: null,
              locationId: input.lock.locationId,
            });
          }
          const updated: Appointment[] = [];
          for (const change of input.changes) {
            try {
              const { appointment } = await this.appointments.updateInTx(
                tx,
                change.id,
                change.patch,
              );
              updated.push(appointment);
            } catch (error) {
              throw new SeriesSlotWriteError(
                { appointmentId: change.id },
                error,
              );
            }
          }
          if (updated.length > 0) {
            await writeAuditEvent(tx, input.auditEvent(updated));
          }
          return updated;
        },
        { timeout: SERIES_TX_TIMEOUT_MS },
      );
    } catch (error) {
      // DX-271/273: un ítem del plan de la cita ya reservado en otra (el
      // trigger al reagendar): el MISMO 409 que la cita suelta.
      if (
        error instanceof SeriesSlotWriteError &&
        'appointmentId' in error.at &&
        isPlanItemConflict(error.cause)
      ) {
        await this.appointments.rethrowPlanItemConflict(
          error.cause,
          undefined,
          error.at.appointmentId,
        );
      }
      throw error;
    }
  }

  /**
   * Las filas de las citas que se cambian, bloqueadas en orden de id (sin
   * ciclos entre dos operaciones de la misma serie), y comprobadas como se
   * leyeron: estado, hora y sin retirar.
   */
  private async lockRowsAsPlanned(
    tx: Prisma.TransactionClient,
    changes: ApplySeriesChangesInput['changes'],
  ): Promise<void> {
    if (changes.length === 0) return;
    const ids = changes.map((c) => c.id);
    const rows = await tx.$queryRaw<
      { id: string; status: AppointmentStatus; start: Date; deleted: boolean }[]
    >`
      SELECT "id", "status", "start", ("deletedAt" IS NOT NULL) AS "deleted"
        FROM "appointments"
       WHERE "id" = ANY(${ids}::uuid[])
       ORDER BY "id"
         FOR UPDATE`;
    const byId = new Map(rows.map((r) => [r.id, r]));
    const stale = changes
      .filter((c) => {
        const row = byId.get(c.id);
        return (
          !row ||
          row.deleted ||
          row.status !== c.expect.status ||
          row.start.getTime() !== c.expect.start.getTime()
        );
      })
      .map((c) => c.id);
    if (stale.length > 0) throw new SeriesStaleError(stale);
  }

  async noticeContext(input: {
    patientId: string;
    locationId: string;
    providerId: string;
  }): Promise<SeriesNoticeContext | null> {
    const tenantId = this.requireTenantId();
    return this.prisma.runWithTenant(async (tx) => {
      const [patient, location, tenant, provider] = await Promise.all([
        tx.patient.findFirst({
          where: { id: input.patientId },
          select: {
            firstName: true,
            birthDate: true,
            email: true,
            emergencyContactName: true,
            preferredLanguage: true,
            contactChannel: true,
            reminderOptOutAt: true,
          },
        }),
        tx.location.findFirst({
          where: { id: input.locationId },
          select: {
            id: true,
            name: true,
            timeZone: true,
            locale: true,
            hourCycle: true,
          },
        }),
        tx.tenant.findUniqueOrThrow({
          where: { id: tenantId },
          select: { name: true },
        }),
        tx.clinicMembership.findFirst({
          where: { userId: input.providerId },
          orderBy: { createdAt: 'desc' },
          select: membershipNameSelect,
        }),
      ]);
      if (!patient || !location?.timeZone) return null;
      const [responsibles, majorityReview, majorityAge] = await Promise.all([
        loadNoticeResponsibles(tx, input.patientId),
        loadMajorityReview(tx, input.patientId),
        loadTenantMajorityAge(tx, tenantId),
      ]);
      return {
        clinicName: tenant.name,
        locationName: location.name,
        locationTimeZone: requireLocationTimeZone(location),
        locationLocale: location.locale,
        locationHourCycle: location.hourCycle,
        providerName: membershipDisplayName(provider),
        preferredLanguage: patient.preferredLanguage,
        contact: {
          contactChannel: patient.contactChannel,
          reminderOptOutAt: patient.reminderOptOutAt,
          email: patient.email,
        },
        recipient: {
          firstName: patient.firstName,
          birthDate: patient.birthDate,
          email: patient.email,
          emergencyContactName: patient.emergencyContactName,
        },
        responsibles,
        majorityReview,
        majorityAge,
      };
    });
  }
}
