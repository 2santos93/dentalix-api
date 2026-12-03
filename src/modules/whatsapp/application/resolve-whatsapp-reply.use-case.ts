import { Inject, Injectable, Logger } from '@nestjs/common';
import { TenantContextService } from '../../../shared/tenancy/tenant-context.service';
import type { AuditRequestContext } from '../../audit/domain/audit-request-context';
import {
  WHATSAPP_REPOSITORY,
  type WhatsappRepository,
} from '../domain/ports/whatsapp-repository.port';

/**
 * DX-126-bis: «Atendida». Quita el aviso «Respondió por WhatsApp» de la cita
 * (fecha y texto) sin cambiar su estado, auditado en la misma transacción.
 * La cita tiene que ser de una sede permitida al miembro (403, SEC-045).
 */
@Injectable()
export class ResolveWhatsappReplyUseCase {
  private readonly logger = new Logger('WhatsApp');

  constructor(
    @Inject(WHATSAPP_REPOSITORY) private readonly repo: WhatsappRepository,
    private readonly tenantContext: TenantContextService,
  ) {}

  async execute(
    appointmentId: string,
    audit: AuditRequestContext,
  ): Promise<'RESOLVED' | 'NONE' | 'NOT_FOUND'> {
    const outcome = await this.repo.resolveTextReply(
      appointmentId,
      audit,
      (locationId) => this.tenantContext.assertLocationAllowed(locationId),
    );
    this.logger.log({ event: 'whatsapp.reply_resolved', outcome });
    return outcome;
  }
}
