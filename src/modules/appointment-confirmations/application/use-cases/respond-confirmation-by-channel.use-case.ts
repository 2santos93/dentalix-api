import { Inject, Injectable } from '@nestjs/common';
import type { AppointmentConfirmationResponse } from '@prisma/client';
import {
  APPOINTMENT_CONFIRMATION_REPOSITORY,
  type AppointmentConfirmationRepository,
} from '../../domain/ports/appointment-confirmation-repository.port';
import type { AuditRequestMeta } from '../../../audit/domain/audit-request-context';
import { confirmationState } from '../confirmation-token';

/**
 * - OK: respuesta registrada (cita confirmada, cancelada o «pide llamada»),
 *   con su auditoría, en una transacción.
 * - ALREADY_RESPONDED: el enlace ya se usó (por el enlace o por otro botón).
 * - EXPIRED: caducó, se revocó o la cita cambió desde que se emitió.
 * - ACK_REQUIRED: cancelar tan tarde exige aceptar la política de
 *   cancelación, y un botón no puede hacerlo: recepción tiene que llamar.
 * - NOT_FOUND: el enlace no existe en esta clínica.
 */
export type ChannelResponseOutcome =
  'OK' | 'ALREADY_RESPONDED' | 'EXPIRED' | 'ACK_REQUIRED' | 'NOT_FOUND';

/**
 * DX-126: la respuesta del paciente con los botones del recordatorio de
 * WhatsApp (Confirmar, Cancelar, Llamarme) es la MISMA del enlace de
 * confirmación de DX-005: el mismo repositorio (un solo uso, la cita tiene
 * que seguir como al emitirse, la política de cancelación de DX-291), con
 * origen WHATSAPP en la auditoría. Nunca lanza un error HTTP: el webhook
 * decide qué hacer con cada resultado. La clínica es la del contexto (el
 * webhook la resolvió por el número de destino).
 */
@Injectable()
export class RespondConfirmationByChannelUseCase {
  constructor(
    @Inject(APPOINTMENT_CONFIRMATION_REPOSITORY)
    private readonly repo: AppointmentConfirmationRepository,
  ) {}

  async execute(input: {
    confirmationId: string;
    response: AppointmentConfirmationResponse;
    now: Date;
    request: AuditRequestMeta | null;
    /** DX-575: ASSISTANT desde el menú del asistente. */
    origin?: 'WHATSAPP' | 'ASSISTANT';
  }): Promise<ChannelResponseOutcome> {
    const found = await this.repo.findById(input.confirmationId);
    if (!found) return 'NOT_FOUND';
    const { confirmation, appointment } = found;
    const state = confirmationState(confirmation, appointment, input.now);
    if (state === 'RESPONDED') return 'ALREADY_RESPONDED';
    if (state === 'EXPIRED' || !appointment) return 'EXPIRED';
    const outcome = await this.repo.respond({
      confirmationId: confirmation.id,
      appointmentId: appointment.id,
      response: input.response,
      now: input.now,
      expectedStart: confirmation.appointmentStart,
      expectedStatus: confirmation.appointmentStatus,
      // Un botón no acepta la política: cancelar tarde queda para recepción.
      acknowledgePolicy: false,
      request: input.request,
      origin: input.origin ?? 'WHATSAPP',
    });
    switch (outcome) {
      case 'OK':
        return 'OK';
      case 'ALREADY_USED':
        return 'ALREADY_RESPONDED';
      case 'ACK_REQUIRED':
        return 'ACK_REQUIRED';
      default:
        return 'EXPIRED';
    }
  }
}
