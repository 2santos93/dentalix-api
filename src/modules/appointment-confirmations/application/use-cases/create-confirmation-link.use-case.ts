import { localizedTextEntries } from '../../../../shared/i18n/localized-text';
import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { AppointmentStatus } from '@prisma/client';
import { APPOINTMENT_CONFIRMATION_REPOSITORY } from '../../domain/ports/appointment-confirmation-repository.port';
import type { AppointmentConfirmationRepository } from '../../domain/ports/appointment-confirmation-repository.port';
import {
  generateConfirmationToken,
  hashConfirmationToken,
} from '../confirmation-token';
import {
  PublicAppointmentView,
  toPublicAppointmentView,
} from '../public-confirmation-view';
import { TenantContextService } from '../../../../shared/tenancy/tenant-context.service';
import type { AuditRequestContext } from '../../../audit/domain/audit-request-context';
import {
  confirmationWhatsappRecipient,
  type ConfirmationWhatsappRecipient,
} from '../confirmation-whatsapp-recipient';

/** Solo una cita que todavía va a ocurrir tiene algo que confirmar. */
const CONFIRMABLE: ReadonlySet<AppointmentStatus> = new Set([
  AppointmentStatus.SCHEDULED,
  AppointmentStatus.CONFIRMED,
]);

export interface CreateConfirmationLinkInput {
  appointmentId: string;
  createdById?: string;
  /**
   * Lo emite el recordatorio automático (DX-026), no recepción: no limpia un
   * «pide llamada» pendiente, que recepción todavía tiene que atender.
   */
  automatic?: boolean;
  /** DX-361: recepción (con sesión) deja el evento de auditoría. */
  audit?: AuditRequestContext;
}

export interface CreateConfirmationLinkResult {
  /** Texto plano del token: se entrega SOLO aquí, nunca se persiste. */
  token: string;
  expiresAt: Date;
  /** Lo que el mensaje prellenado cuenta de la cita (sin nada clínico). */
  appointment: PublicAppointmentView;
  /**
   * DX-564: idioma preferido del paciente (BCP 47; null = el de la clínica),
   * para que la web componga el mensaje de WhatsApp en su idioma.
   */
  patientLanguage: string | null;
  /** DX-564: todas las variantes de las indicaciones previas del tipo. */
  preVisitInstructions: { language: string; text: string }[];
}

/**
 * Recepción pide el enlace de confirmación de una cita. El token caduca al
 * inicio de la cita y queda atado a su hora y estado actuales: reagendarla o
 * cambiarle el estado lo deja sin efecto. Recepción reemplaza los anteriores; el automático los conserva.
 */
@Injectable()
export class CreateConfirmationLinkUseCase {
  constructor(
    @Inject(APPOINTMENT_CONFIRMATION_REPOSITORY)
    private readonly repo: AppointmentConfirmationRepository,
    private readonly tenantContext: TenantContextService,
  ) {}

  /**
   * DX-565-quater: a qué móvil se abre el wa.me de la confirmación (la regla
   * de DX-126-ter), leído ANTES de emitir: el controlador elige con él el
   * texto (la variante del responsable). Una cita de una sede no permitida es
   * 403, como al emitir; `null` si no existe (emitir dará el 404) o si la
   * sede no tiene zona válida (no hay enlace).
   */
  async whatsappRecipient(
    appointmentId: string,
  ): Promise<ConfirmationWhatsappRecipient | null> {
    const notice = await this.repo.findWhatsappNotice(appointmentId);
    if (!notice) return null;
    this.tenantContext.assertLocationAllowed(notice.locationId);
    return confirmationWhatsappRecipient(notice, new Date());
  }

  async execute(
    input: CreateConfirmationLinkInput,
  ): Promise<CreateConfirmationLinkResult> {
    // RLS: una cita de otra clínica es invisible, así que cae aquí como 404.
    const appointment = await this.repo.findAppointment(input.appointmentId);
    if (!appointment) {
      throw new NotFoundException('Cita no encontrada');
    }
    // SEC-045 (DX-089): una cita de una sede no permitida es 403, antes de
    // revocar el enlace vigente o emitir otro. El recordatorio automático
    // corre sin restricción de sedes.
    this.tenantContext.assertLocationAllowed(appointment.locationId);
    if (!CONFIRMABLE.has(appointment.status)) {
      throw new ConflictException(
        'Solo se puede pedir confirmación de una cita agendada o confirmada',
      );
    }
    const now = new Date();
    if (appointment.start.getTime() <= now.getTime()) {
      throw new BadRequestException(
        'La cita ya empezó: no tiene sentido pedir confirmación',
      );
    }

    const token = generateConfirmationToken();
    await this.repo.issue({
      appointmentId: appointment.id,
      tokenHash: hashConfirmationToken(token),
      expiresAt: appointment.start,
      appointmentStart: appointment.start,
      appointmentStatus: appointment.status,
      createdById: input.createdById,
      keepCallbackRequest: input.automatic === true,
      revokePrevious: input.automatic !== true,
      now,
      audit: input.audit,
    });

    return {
      token,
      expiresAt: appointment.start,
      appointment: toPublicAppointmentView(appointment),
      patientLanguage: appointment.patientPreferredLanguage,
      preVisitInstructions: localizedTextEntries(
        appointment.preVisitInstructions,
      ),
    };
  }
}
