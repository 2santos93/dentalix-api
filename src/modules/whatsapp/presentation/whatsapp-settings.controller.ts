import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Put,
  Query,
  Req,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiConflictResponse,
  ApiForbiddenResponse,
  ApiNoContentResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { ClinicRole } from '@prisma/client';
import { JwtAuthGuard } from '../../auth/presentation/guards/jwt-auth.guard';
import { RolesGuard } from '../../auth/presentation/guards/roles.guard';
import {
  Roles,
  RolesDeniedMessage,
} from '../../auth/presentation/guards/roles.decorator';
import { TenantContextInterceptor } from '../../../shared/tenancy/tenant-context.interceptor';
import { TenantContextService } from '../../../shared/tenancy/tenant-context.service';
import {
  requireAuditRequestContext,
  type AuditableRequest,
} from '../../audit/presentation/audit-request-context';
import { WhatsappSettingsUseCases } from '../application/whatsapp-settings.use-cases';
import { monthlyCapReached } from '../domain/whatsapp-reminder-decision';
import {
  LocationWhatsappSettingsDto,
  UpdateLocationWhatsappSettingsDto,
  UpdateWhatsappChannelDto,
  WhatsappChannelDto,
  WhatsappLocationStatsDto,
  WhatsappMessagePageDto,
  WhatsappMessagesQueryDto,
} from './dto/whatsapp-settings.dto';

export const WHATSAPP_SETTINGS_FORBIDDEN_MESSAGE =
  'Solo un administrador puede ver y cambiar los recordatorios por WhatsApp.';

/**
 * DX-126: Ajustes › Recordatorios › WhatsApp. El canal de la clínica (número,
 * plantilla y credenciales cifradas que nunca se devuelven), el WhatsApp de
 * cada sede y el panel «Mensajes» del mes. Solo ADMIN, como los recordatorios
 * por email (DX-026).
 */
@ApiTags('whatsapp')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@UseInterceptors(TenantContextInterceptor)
@Roles(ClinicRole.ADMIN)
@RolesDeniedMessage(WHATSAPP_SETTINGS_FORBIDDEN_MESSAGE)
@Controller('whatsapp')
export class WhatsappSettingsController {
  constructor(
    private readonly settings: WhatsappSettingsUseCases,
    private readonly tenantContext: TenantContextService,
  ) {}

  @Get('channel')
  @ApiOperation({
    summary: 'El canal de WhatsApp de la clínica (sin secretos)',
  })
  @ApiOkResponse({ type: WhatsappChannelDto })
  @ApiForbiddenResponse({ description: WHATSAPP_SETTINGS_FORBIDDEN_MESSAGE })
  getChannel(): Promise<WhatsappChannelDto> {
    return this.settings.getChannel();
  }

  @Put('channel')
  @ApiOperation({
    summary: 'Da de alta o cambia el canal de WhatsApp de la clínica',
    description:
      'Los secretos (token de acceso, app secret, verify token) se guardan cifrados y nunca se devuelven; al editar, el que no se manda se conserva. Queda en la auditoría (CLINIC_SETTINGS, WHATSAPP_CHANNEL_UPDATED) con los nombres de los campos cambiados, nunca sus valores secretos.',
  })
  @ApiOkResponse({ type: WhatsappChannelDto })
  @ApiBadRequestResponse({
    description: 'Datos del canal inválidos (mensaje en español)',
  })
  @ApiConflictResponse({
    description: 'El número o el verify token ya los usa otra clínica',
  })
  @ApiForbiddenResponse({ description: WHATSAPP_SETTINGS_FORBIDDEN_MESSAGE })
  saveChannel(
    @Body() dto: UpdateWhatsappChannelDto,
    @Req() req: AuditableRequest,
  ): Promise<WhatsappChannelDto> {
    return this.settings.saveChannel(
      {
        phoneNumberId: dto.phoneNumberId.trim(),
        businessAccountId: dto.businessAccountId?.trim() || null,
        displayPhone: dto.displayPhone?.trim() || null,
        templateName: dto.templateName.trim(),
        templateLanguage: dto.templateLanguage?.trim() || null,
        utilityRateUsd: dto.utilityRateUsd?.trim() || null,
        ...(dto.accessToken !== undefined
          ? { accessToken: dto.accessToken.trim() }
          : {}),
        ...(dto.appSecret !== undefined
          ? { appSecret: dto.appSecret.trim() }
          : {}),
        ...(dto.verifyToken !== undefined
          ? { verifyToken: dto.verifyToken.trim() }
          : {}),
      },
      requireAuditRequestContext(req, this.tenantContext),
    );
  }

  @Delete('channel')
  @HttpCode(204)
  @ApiOperation({
    summary: 'Quita el canal de WhatsApp de la clínica',
    description:
      'Borra las credenciales; ningún recordatorio por WhatsApp vuelve a salir. Auditado (WHATSAPP_CHANNEL_REMOVED).',
  })
  @ApiNoContentResponse()
  @ApiNotFoundResponse({ description: 'La clínica no tiene canal' })
  @ApiForbiddenResponse({ description: WHATSAPP_SETTINGS_FORBIDDEN_MESSAGE })
  async removeChannel(@Req() req: AuditableRequest): Promise<void> {
    await this.settings.removeChannel(
      requireAuditRequestContext(req, this.tenantContext),
    );
  }

  @Get('locations')
  @ApiOperation({ summary: 'WhatsApp de cada sede' })
  @ApiOkResponse({ type: [LocationWhatsappSettingsDto] })
  @ApiForbiddenResponse({ description: WHATSAPP_SETTINGS_FORBIDDEN_MESSAGE })
  listLocations(): Promise<LocationWhatsappSettingsDto[]> {
    return this.settings.listLocations();
  }

  @Put('locations/:locationId')
  @ApiOperation({
    summary: 'Reemplaza el WhatsApp de una sede',
    description:
      'Activo, antelaciones (por defecto 48 y 2 h) y tope mensual. Activarlo exige el canal de la clínica (409). Auditado como REMINDER_SETTINGS (WHATSAPP_REMINDER_SETTINGS_UPDATED) con el antes y el después; sin evento si nada cambia.',
  })
  @ApiOkResponse({ type: LocationWhatsappSettingsDto })
  @ApiBadRequestResponse({
    description: 'Antelaciones o tope inválidos (mensaje en español)',
  })
  @ApiConflictResponse({ description: 'La clínica no tiene canal de WhatsApp' })
  @ApiForbiddenResponse({ description: WHATSAPP_SETTINGS_FORBIDDEN_MESSAGE })
  @ApiNotFoundResponse({ description: 'Sede no encontrada en esta clínica' })
  saveLocation(
    @Param(
      'locationId',
      new ParseUUIDPipe({
        exceptionFactory: () =>
          new BadRequestException('El identificador de la sede no es válido.'),
      }),
    )
    locationId: string,
    @Body() dto: UpdateLocationWhatsappSettingsDto,
    @Req() req: AuditableRequest,
  ): Promise<LocationWhatsappSettingsDto> {
    return this.settings.saveLocation(
      locationId,
      {
        enabled: dto.enabled,
        leadHours: dto.leadHours,
        monthlyCap: dto.monthlyCap,
      },
      requireAuditRequestContext(req, this.tenantContext),
    );
  }

  @Get('stats')
  @ApiOperation({
    summary: 'Panel «Mensajes»: el mes de cada sede',
    description:
      'Enviados, entregados, leídos, fallidos, no enviados por el tope y coste estimado (USD) del mes civil de cada sede, y si llegó a su tope.',
  })
  @ApiOkResponse({ type: [WhatsappLocationStatsDto] })
  @ApiForbiddenResponse({ description: WHATSAPP_SETTINGS_FORBIDDEN_MESSAGE })
  async stats(): Promise<WhatsappLocationStatsDto[]> {
    const rows = await this.settings.monthStats();
    return rows.map((r) => ({
      ...r,
      capReached: monthlyCapReached(r.sent + r.pending, r.monthlyCap),
      costCurrency: 'USD' as const,
    }));
  }

  @Get('messages')
  @ApiOperation({
    summary: 'Panel «Mensajes»: el detalle del mes de una sede',
    description:
      'DX-126-bis: cada mensaje del mes civil de la sede, más reciente primero, 20 por página: fecha, cita, teléfono enmascarado, estado y motivo en español. Nunca el hash del teléfono ni el contenido.',
  })
  @ApiOkResponse({ type: WhatsappMessagePageDto })
  @ApiBadRequestResponse({ description: 'Sede o página no válidas' })
  @ApiForbiddenResponse({ description: WHATSAPP_SETTINGS_FORBIDDEN_MESSAGE })
  @ApiNotFoundResponse({ description: 'Sede no encontrada en esta clínica' })
  messages(
    @Query() query: WhatsappMessagesQueryDto,
  ): Promise<WhatsappMessagePageDto> {
    return this.settings.listMessages(query.locationId, query.page ?? 1);
  }
}
