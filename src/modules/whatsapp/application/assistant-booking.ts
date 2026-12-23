import { HttpException, Inject, Injectable } from '@nestjs/common';
import type { AuditRequestMeta } from '../../audit/domain/audit-request-context';
import {
  OnlineSlotService,
  type ResolvedChoice,
} from '../../online-booking/application/online-slot.service';
import { CreatePublicBookingUseCase } from '../../online-booking/application/use-cases/public-booking.use-cases';
import type { OnlineBookingSettings } from '../../online-booking/domain/online-booking-settings';
import {
  ONLINE_BOOKING_REPOSITORY,
  type OnlineBookingRepository,
} from '../../online-booking/domain/ports/online-booking-repository.port';
import {
  bookSlotsReply,
  bookedReply,
  typesReply,
  type AssistantEffect,
  type AssistantReply,
} from '../domain/whatsapp-assistant';
import { nextSlots } from './next-slots';

type Types = Extract<AssistantEffect, { kind: 'OFFER_TYPES' }>;
type Times = Extract<AssistantEffect, { kind: 'OFFER_BOOK_SLOTS' }>;
type Book = Extract<AssistantEffect, { kind: 'BOOK' }>;

/**
 * DX-575 «Pedir una cita» de un paciente conocido: lo mismo que ofrece la
 * página de reservas (DX-016) y por el mismo camino, así que según sus
 * ajustes queda reservada o como solicitud. Con la página apagada no se
 * ofrece nada y se propone hablar con recepción.
 */
@Injectable()
export class AssistantBooking {
  constructor(
    @Inject(ONLINE_BOOKING_REPOSITORY)
    private readonly online: OnlineBookingRepository,
    private readonly slots: OnlineSlotService,
    private readonly booking: CreatePublicBookingUseCase,
  ) {}

  async types(effect: Types): Promise<AssistantReply> {
    const { id } = effect.location;
    if (!(await this.online.getSettings()).enabled) {
      return typesReply(effect, []);
    }
    const { types } = await this.online.catalog();
    const providers = await this.slots.providers([id]);
    return typesReply(
      effect,
      types
        .filter(
          (t) =>
            this.slots.offeredAt(t, id) &&
            this.slots.providersFor(t, id, providers).length > 0,
        )
        .map((t) => ({ id: t.appointmentTypeId, name: t.name })),
    );
  }

  async times(
    effect: Omit<Times, 'kind'>,
    now: Date,
    gone = false,
  ): Promise<AssistantReply> {
    const { location, typeId, patientId } = effect;
    const settings = await this.online.getSettings();
    const choice = settings.enabled
      ? await this.choice(location.id, typeId)
      : null;
    // El tipo dejó de ofrecerse: los que hay ahora.
    if (!choice) return this.types({ ...effect, kind: 'OFFER_TYPES' });
    const found = await nextSlots(
      (fromDay, days) =>
        this.free(settings, choice, patientId, fromDay, days, now),
      location.timeZone,
      settings.maxAdvanceDays,
      now,
    );
    return bookSlotsReply(effect, found, gone);
  }

  async book(
    effect: Book,
    now: Date,
    request: AuditRequestMeta,
  ): Promise<AssistantReply & { appointmentId: string | null }> {
    const { patientId, location, typeId, start } = effect;
    // Pulsó dos veces la misma hora de una solicitud: ya está hecha.
    if (await this.online.hasPendingRequest(patientId, location.id, start)) {
      return {
        ...bookedReply(start, location, 'REQUESTED'),
        appointmentId: null,
      };
    }
    try {
      const { status, appointmentId } = await this.booking.executeForPatient(
        {
          patientId,
          locationId: location.id,
          appointmentTypeId: typeId,
          start,
          now,
        },
        request,
      );
      return { ...bookedReply(start, location, status), appointmentId };
    } catch (error) {
      // La ocuparon a la vez o cambió lo que se ofrece. Lo demás se propaga.
      if (!(error instanceof HttpException) || error.getStatus() >= 500) {
        throw error;
      }
      return { ...(await this.times(effect, now, true)), appointmentId: null };
    }
  }

  private async choice(
    locationId: string,
    typeId: string,
  ): Promise<ResolvedChoice | null> {
    return this.slots.resolve(
      await this.online.catalog(),
      await this.slots.providers([locationId]),
      locationId,
      typeId,
      null,
    );
  }

  private async free(
    settings: OnlineBookingSettings,
    choice: ResolvedChoice,
    patientId: string,
    fromDay: string,
    days: number,
    now: Date,
  ): Promise<Date[]> {
    const { slots } = await this.slots.slots(settings, choice, {
      locationId: choice.location.id,
      appointmentTypeId: choice.type.appointmentTypeId,
      providerId: null,
      patientKind: 'EXISTING',
      patientId,
      fromDay,
      days,
      now,
    });
    return slots.map((s) => s.start);
  }
}
