import {
  BadRequestException,
  Controller,
  Get,
  HttpCode,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiForbiddenResponse,
  ApiNoContentResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { JwtAuthGuard } from '../../auth/presentation/guards/jwt-auth.guard';
import { RolesGuard } from '../../auth/presentation/guards/roles.guard';
import { Roles } from '../../auth/presentation/guards/roles.decorator';
import { APPOINTMENT_ROLES } from '../../auth/presentation/guards/clinic-role-sets';
import { TenantContextInterceptor } from '../../../shared/tenancy/tenant-context.interceptor';
import { TenantContextService } from '../../../shared/tenancy/tenant-context.service';
import {
  requireAuditRequestContext,
  type AuditableRequest,
} from '../../audit/presentation/audit-request-context';
import { ResolveWhatsappReplyUseCase } from '../application/resolve-whatsapp-reply.use-case';
import { GetWhatsappReplyContactUseCase } from '../application/get-whatsapp-reply-contact.use-case';
import { WhatsappReplyContactDto } from './dto/whatsapp-reply-contact.dto';

export const WHATSAPP_REPLY_APPOINTMENT_NOT_FOUND =
  'La cita no existe en esta clínica.';

const appointmentIdPipe = () =>
  new ParseUUIDPipe({
    exceptionFactory: () =>
      new BadRequestException('El identificador de la cita no es válido.'),
  });

/**
 * DX-126-bis: botón «Atendida» del aviso «Respondió por WhatsApp» en el
 * detalle de la cita. DX-126-ter: y el móvil con el que se le contesta. Los
 * mismos roles que gestionan la cita y su aviso «Llamarme»
 * (APPOINTMENT_ROLES) y en una sede permitida al miembro.
 */
@ApiTags('whatsapp')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@UseInterceptors(TenantContextInterceptor)
@Roles(...APPOINTMENT_ROLES)
@Controller('appointments')
export class WhatsappReplyController {
  constructor(
    private readonly resolve: ResolveWhatsappReplyUseCase,
    private readonly contact: GetWhatsappReplyContactUseCase,
    private readonly tenantContext: TenantContextService,
  ) {}

  @Get(':id/whatsapp-reply/contact')
  @ApiOperation({
    summary:
      'Móvil con el que se contesta la respuesta por WhatsApp de la cita',
    description:
      'DX-126-ter: el MISMO móvil al que va el recordatorio por WhatsApp (regla de destinatario de DX-203): el del responsable de avisos si lo hay, si no el del paciente. Sin móvil válido, `phoneE164` es null y `missing` dice por qué. Solo lectura, sin auditoría.',
  })
  @ApiOkResponse({ type: WhatsappReplyContactDto })
  @ApiBadRequestResponse({ description: 'Id de cita no válido' })
  @ApiForbiddenResponse({
    description: 'Rol sin agenda o cita de una sede no permitida',
  })
  @ApiNotFoundResponse({ description: WHATSAPP_REPLY_APPOINTMENT_NOT_FOUND })
  async replyContact(
    @Param('id', appointmentIdPipe()) id: string,
  ): Promise<WhatsappReplyContactDto> {
    const contact = await this.contact.execute(id);
    if (!contact) {
      throw new NotFoundException(WHATSAPP_REPLY_APPOINTMENT_NOT_FOUND);
    }
    return {
      recipientKind: contact.recipientKind,
      name: contact.name,
      phoneE164: contact.mobileE164,
      missing: contact.missing,
    };
  }

  @Post(':id/whatsapp-reply/resolve')
  @HttpCode(204)
  @ApiOperation({
    summary: 'Marca «Atendida» la respuesta por WhatsApp de la cita',
    description:
      'Quita «Respondió por WhatsApp» (fecha y texto) sin cambiar el estado de la cita. Auditado (UPDATE APPOINTMENT, WHATSAPP_REPLY_RESOLVED, sin el texto). Idempotente: sin aviso pendiente también responde 204.',
  })
  @ApiNoContentResponse()
  @ApiBadRequestResponse({ description: 'Id de cita no válido' })
  @ApiForbiddenResponse({
    description: 'Rol sin agenda o cita de una sede no permitida',
  })
  @ApiNotFoundResponse({ description: WHATSAPP_REPLY_APPOINTMENT_NOT_FOUND })
  async resolveReply(
    @Param('id', appointmentIdPipe()) id: string,
    @Req() req: AuditableRequest,
  ): Promise<void> {
    const outcome = await this.resolve.execute(
      id,
      requireAuditRequestContext(req, this.tenantContext),
    );
    if (outcome === 'NOT_FOUND') {
      throw new NotFoundException(WHATSAPP_REPLY_APPOINTMENT_NOT_FOUND);
    }
  }
}
