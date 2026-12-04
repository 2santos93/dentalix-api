import { Inject, Injectable } from '@nestjs/common';
import { TenantContextService } from '../../../shared/tenancy/tenant-context.service';
import { requireLocationTimeZone } from '../../../shared/locations/location-time-zone';
import { civilDateIn } from '../../../shared/time/civil-day';
import {
  WHATSAPP_REPOSITORY,
  type WhatsappRepository,
} from '../domain/ports/whatsapp-repository.port';
import {
  whatsappReplyContact,
  type WhatsappReplyContact,
} from '../domain/whatsapp-responsible';
import { WhatsappClock } from './whatsapp-clock';

/**
 * DX-126-ter: el móvil con el que se contesta «Respondió por WhatsApp» desde
 * el detalle de la cita. Lo decide la API con la regla del envío
 * (`whatsappReplyContact`), releída al momento: la web no calcula el
 * destinatario. La cita tiene que ser de una sede permitida al miembro (403,
 * SEC-045); una cita eliminada o de otra clínica, null (404).
 */
@Injectable()
export class GetWhatsappReplyContactUseCase {
  constructor(
    @Inject(WHATSAPP_REPOSITORY) private readonly repo: WhatsappRepository,
    private readonly tenantContext: TenantContextService,
    private readonly clock: WhatsappClock,
  ) {}

  async execute(appointmentId: string): Promise<WhatsappReplyContact | null> {
    const ctx = await this.repo.loadSendContext(appointmentId);
    if (!ctx || ctx.appointment.deleted) return null;
    this.tenantContext.assertLocationAllowed(ctx.appointment.locationId);
    const timeZone = requireLocationTimeZone({
      id: ctx.appointment.locationId,
      timeZone: ctx.location.timeZone,
    });
    return whatsappReplyContact({
      patient: { ...ctx.notice.patient, mobileE164: ctx.contact.mobileE164 },
      responsibles: ctx.notice.responsibles,
      majorityAge: ctx.notice.majorityAge,
      today: civilDateIn(this.clock.now(), timeZone),
      timeZone,
      majorityReview: ctx.notice.majorityReview,
    });
  }
}
