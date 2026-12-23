import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Put,
  Req,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiConflictResponse,
  ApiForbiddenResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { ClinicRole } from '@prisma/client';
import { TenantContextInterceptor } from '../../../shared/tenancy/tenant-context.interceptor';
import { TenantContextService } from '../../../shared/tenancy/tenant-context.service';
import {
  requireAuditRequestContext,
  type AuditableRequest,
} from '../../audit/presentation/audit-request-context';
import { JwtAuthGuard } from '../../auth/presentation/guards/jwt-auth.guard';
import {
  Roles,
  RolesDeniedMessage,
} from '../../auth/presentation/guards/roles.decorator';
import { RolesGuard } from '../../auth/presentation/guards/roles.guard';
import { WhatsappAssistantSettingsUseCases } from '../application/whatsapp-assistant-settings.use-cases';
import {
  UpdateWhatsappAssistantSettingsDto,
  WhatsappAssistantSettingsDto,
} from './dto/whatsapp-assistant-settings.dto';

export const WHATSAPP_ASSISTANT_FORBIDDEN_MESSAGE =
  'Solo un administrador puede ver y cambiar el asistente de WhatsApp.';

/** DX-575: Ajustes › WhatsApp › Asistente. Solo ADMIN. */
@ApiTags('whatsapp')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@UseInterceptors(TenantContextInterceptor)
@Roles(ClinicRole.ADMIN)
@RolesDeniedMessage(WHATSAPP_ASSISTANT_FORBIDDEN_MESSAGE)
@Controller('whatsapp/assistant')
export class WhatsappAssistantSettingsController {
  constructor(
    private readonly settings: WhatsappAssistantSettingsUseCases,
    private readonly tenantContext: TenantContextService,
  ) {}

  @Get()
  @ApiOperation({ summary: 'Asistente de WhatsApp de cada sede' })
  @ApiOkResponse({ type: [WhatsappAssistantSettingsDto] })
  @ApiForbiddenResponse({ description: WHATSAPP_ASSISTANT_FORBIDDEN_MESSAGE })
  list(): Promise<WhatsappAssistantSettingsDto[]> {
    return this.settings.list();
  }

  @Put(':locationId')
  @ApiOperation({
    summary: 'Reemplaza el asistente de WhatsApp de una sede',
    description:
      'Activarlo exige el canal de la clínica (409). Auditado como REMINDER_SETTINGS (WHATSAPP_ASSISTANT_SETTINGS_UPDATED) con el antes y el después, sin el texto de la bienvenida; sin evento si nada cambia.',
  })
  @ApiOkResponse({ type: WhatsappAssistantSettingsDto })
  @ApiBadRequestResponse({
    description: 'Bienvenida, opciones u horario inválidos (en español)',
  })
  @ApiConflictResponse({ description: 'La clínica no tiene canal de WhatsApp' })
  @ApiForbiddenResponse({ description: WHATSAPP_ASSISTANT_FORBIDDEN_MESSAGE })
  @ApiNotFoundResponse({ description: 'Sede no encontrada en esta clínica' })
  save(
    @Param(
      'locationId',
      new ParseUUIDPipe({
        exceptionFactory: () =>
          new BadRequestException('El identificador de la sede no es válido.'),
      }),
    )
    locationId: string,
    @Body() dto: UpdateWhatsappAssistantSettingsDto,
    @Req() req: AuditableRequest,
  ): Promise<WhatsappAssistantSettingsDto> {
    return this.settings.save(
      locationId,
      {
        enabled: dto.enabled,
        welcomeText: dto.welcomeText,
        options: dto.options,
        attentionDays: dto.attentionDays,
        attentionFromMinute: dto.attentionFromMinute,
        attentionUntilMinute: dto.attentionUntilMinute,
      },
      requireAuditRequestContext(req, this.tenantContext),
    );
  }
}
