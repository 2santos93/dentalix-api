import {
  BadRequestException,
  Controller,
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

export const WHATSAPP_REPLY_APPOINTMENT_NOT_FOUND =
  'La cita no existe en esta clínica.';

/**
 * DX-126-bis: botón «Atendida» del aviso «Respondió por WhatsApp» en el
 * detalle de la cita. Los mismos roles que gestionan la cita y su aviso
 * «Llamarme» (APPOINTMENT_ROLES) y en una sede permitida al miembro.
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
    private readonly tenantContext: TenantContextService,
  ) {}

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
    @Param(
      'id',
      new ParseUUIDPipe({
        exceptionFactory: () =>
          new BadRequestException('El identificador de la cita no es válido.'),
      }),
    )
    id: string,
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
