import { HttpException, Inject, Injectable } from '@nestjs/common';
import { addCivilDays, civilDateIn } from '../../../shared/time/civil-day';
import { UpdateAppointmentUseCase } from '../../appointments/application/use-cases/update-appointment.use-case';
import type { Appointment } from '../../appointments/domain/entities/appointment.entity';
import {
  APPOINTMENT_REPOSITORY,
  type AppointmentRepository,
} from '../../appointments/domain/ports/appointment-repository.port';
import type { AuditRequestMeta } from '../../audit/domain/audit-request-context';
import { OnlineChairService } from '../../online-booking/application/online-chair.service';
import { OnlineSlotService } from '../../online-booking/application/online-slot.service';
import { MAX_ONLINE_SLOT_DAYS } from '../../online-booking/domain/online-slots';
import {
  ONLINE_BOOKING_REPOSITORY,
  type OnlineBookingRepository,
} from '../../online-booking/domain/ports/online-booking-repository.port';
import { MOVABLE_STATUSES } from '../../waitlist/domain/opening-candidates';
import {
  MAX_SLOTS,
  movedReply,
  notMovedReply,
  slotsReply,
  type AssistantEffect,
  type AssistantLocation,
  type AssistantReply,
} from '../domain/whatsapp-assistant';
import { spreadSlots } from '../domain/spread-slots';

type Offer = Extract<AssistantEffect, { kind: 'OFFER_SLOTS' }>;
type Move = Extract<AssistantEffect, { kind: 'MOVE' }>;

/**
 * DX-575 «Cambiar mi cita»: horas libres con el MISMO cálculo de la reserva
 * online (horario, festivos, bloqueos, profesional, paciente y sillones), con
 * su antelación y su paso, aunque la página de reservas esté apagada. Siempre
 * con el profesional y la duración de la cita.
 */
@Injectable()
export class AssistantReschedule {
  constructor(
    @Inject(APPOINTMENT_REPOSITORY)
    private readonly appointments: AppointmentRepository,
    @Inject(ONLINE_BOOKING_REPOSITORY)
    private readonly online: OnlineBookingRepository,
    private readonly slots: OnlineSlotService,
    private readonly chairs: OnlineChairService,
    private readonly update: UpdateAppointmentUseCase,
  ) {}

  async offer(
    { appointmentId, location }: Offer,
    now: Date,
    gone = false,
  ): Promise<AssistantReply> {
    const appointment = await this.movable(appointmentId, now);
    if (!appointment) return notMovedReply();
    const { maxAdvanceDays } = await this.online.getSettings();
    const today = civilDateIn(now, location.timeZone);
    const found: Date[] = [];
    for (
      let day = 0;
      day <= maxAdvanceDays && found.length < MAX_SLOTS;
      day += MAX_ONLINE_SLOT_DAYS
    ) {
      const free = await this.free(
        appointment,
        location,
        addCivilDays(today, day),
        MAX_ONLINE_SLOT_DAYS,
        now,
      );
      found.push(
        ...spreadSlots(free, location.timeZone, MAX_SLOTS - found.length),
      );
    }
    return slotsReply(appointmentId, found, location, gone);
  }

  /** Mueve la cita si esa hora sigue saliendo; si no, ofrece las que quedan. */
  async move(
    effect: Move,
    now: Date,
    request: AuditRequestMeta | null,
  ): Promise<AssistantReply & { moved: boolean }> {
    const { appointmentId, start, location } = effect;
    const appointment = await this.movable(appointmentId, now);
    if (!appointment) return { ...notMovedReply(), moved: false };
    // Pulsó dos veces la misma hora: ya está hecho.
    if (appointment.start.getTime() === start.getTime()) {
      return { ...movedReply(start, location), moved: false };
    }
    const free = await this.free(
      appointment,
      location,
      civilDateIn(start, location.timeZone),
      1,
      now,
    );
    if (free.some((s) => s.getTime() === start.getTime())) {
      try {
        await this.moveTo(appointment, start, request);
        return { ...movedReply(start, location), moved: true };
      } catch (error) {
        // La ocuparon a la vez o cambió la cita. Lo demás se propaga.
        if (!(error instanceof HttpException) || error.getStatus() >= 500) {
          throw error;
        }
      }
    }
    const again = await this.offer(
      { kind: 'OFFER_SLOTS', appointmentId, location },
      now,
      true,
    );
    return { ...again, moved: false };
  }

  private async movable(id: string, now: Date): Promise<Appointment | null> {
    const appointment = await this.appointments.findById(id);
    return appointment &&
      MOVABLE_STATUSES.includes(appointment.status) &&
      appointment.start > now
      ? appointment
      : null;
  }

  /** Conserva su sillón si está libre a esa hora; si no, otro que lo esté. */
  private async moveTo(
    appointment: Appointment,
    start: Date,
    request: AuditRequestMeta | null,
  ): Promise<void> {
    const { id, locationId, chairId } = appointment;
    const end = new Date(
      start.getTime() + appointment.end.getTime() - appointment.start.getTime(),
    );
    const by = { origin: 'ASSISTANT' as const, request };
    if (chairId) {
      try {
        await this.update.moveByPatient(id, { start }, by);
        return;
      } catch (error) {
        if (!(error instanceof HttpException) || error.getStatus() >= 500) {
          throw error;
        }
      }
    }
    await this.chairs.withFreeChair(
      { locationId, start, end },
      (free) =>
        this.update.moveByPatient(id, { start, chairId: free ?? null }, by),
      () => new HttpException('Sin sillón libre', 409),
    );
  }

  private async free(
    appointment: Appointment,
    location: AssistantLocation,
    fromDay: string,
    days: number,
    now: Date,
  ): Promise<Date[]> {
    const provider = (await this.slots.providers([location.id])).find(
      (p) =>
        p.id === appointment.providerId && p.locationIds.includes(location.id),
    );
    if (!provider) return [];
    const appointmentTypeId = appointment.appointmentTypeId ?? '';
    const { slots } = await this.slots.slots(
      await this.online.getSettings(),
      {
        location: { ...location, address: null },
        type: {
          appointmentTypeId,
          name: '',
          visibleOnline: false,
          durationMinutes:
            (appointment.end.getTime() - appointment.start.getTime()) / 60_000,
          durationNewMinutes: null,
          durationExistingMinutes: null,
          providerIds: [],
          locationIds: [],
        },
        providers: [provider],
      },
      {
        locationId: location.id,
        appointmentTypeId,
        providerId: provider.id,
        patientKind: 'EXISTING',
        patientId: appointment.patientId,
        fromDay,
        days,
        now,
      },
    );
    return slots.map((s) => s.start);
  }
}
