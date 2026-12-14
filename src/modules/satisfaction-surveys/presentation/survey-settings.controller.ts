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
import { JwtAuthGuard } from '../../auth/presentation/guards/jwt-auth.guard';
import { RolesGuard } from '../../auth/presentation/guards/roles.guard';
import {
  Roles,
  RolesDeniedMessage,
} from '../../auth/presentation/guards/roles.decorator';
import { SATISFACTION_SURVEY_SETTINGS_ROLES } from '../../auth/presentation/guards/clinic-role-sets';
import { TenantContextInterceptor } from '../../../shared/tenancy/tenant-context.interceptor';
import { TenantContextService } from '../../../shared/tenancy/tenant-context.service';
import {
  requireAuditRequestContext,
  type AuditableRequest,
} from '../../audit/presentation/audit-request-context';
import {
  ListSurveySettingsUseCase,
  SURVEY_LOCATION_NOT_FOUND_MESSAGE,
  UpdateSurveySettingsUseCase,
} from '../application/survey-settings.use-cases';
import {
  LocationSurveySettingsDto,
  UpdateSurveySettingsDto,
} from './dto/survey.dto';

export const SURVEY_SETTINGS_FORBIDDEN_MESSAGE =
  'Solo un administrador puede ver y cambiar la encuesta de satisfacción.';

/**
 * Ajustes › Encuesta de satisfacción (DX-171): por sede. Solo ADMIN, para
 * leer y para escribir.
 */
@ApiTags('satisfaction-surveys')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@UseInterceptors(TenantContextInterceptor)
@Roles(...SATISFACTION_SURVEY_SETTINGS_ROLES)
@RolesDeniedMessage(SURVEY_SETTINGS_FORBIDDEN_MESSAGE)
@Controller('satisfaction-survey-settings')
export class SurveySettingsController {
  constructor(
    private readonly list: ListSurveySettingsUseCase,
    private readonly update: UpdateSurveySettingsUseCase,
    private readonly tenantContext: TenantContextService,
  ) {}

  @Get()
  @ApiOperation({
    summary: 'Ajustes de la encuesta de satisfacción de cada sede',
    description:
      'Una fila por sede viva. Sin configurar: apagada, por email y WhatsApp, 2 horas tras completar la cita, 30 días entre encuestas al mismo paciente, de 9 a 19 (hora de la sede) y sin enlace de reseña.',
  })
  @ApiOkResponse({ type: [LocationSurveySettingsDto] })
  @ApiForbiddenResponse({ description: SURVEY_SETTINGS_FORBIDDEN_MESSAGE })
  findAll(): Promise<LocationSurveySettingsDto[]> {
    return this.list.execute();
  }

  // Auditado en la transacción (UPDATE CLINIC_SETTINGS, reason
  // SATISFACTION_SURVEY_SETTINGS_UPDATED) con el antes y el después; sin
  // evento si nada cambia.
  @Put(':locationId')
  @ApiOperation({
    summary: 'Reemplaza los ajustes de la encuesta de una sede',
    description:
      'Queda en la auditoría (SATISFACTION_SURVEY_SETTINGS_UPDATED) con el antes y el después. Al activarla, solo las citas completadas desde ese momento reciben la encuesta. La encuesta solo lleva el nombre de la clínica y el día de la visita: nada clínico.',
  })
  @ApiOkResponse({ type: LocationSurveySettingsDto })
  @ApiBadRequestResponse({
    description:
      'Valores fuera de rango (mensaje en español): horas 1–72, intervalo 0–365 días, franja 0–23 a 1–24 con el final después del inicio, al menos un canal si está activa, enlace https sin espacios',
  })
  @ApiForbiddenResponse({ description: SURVEY_SETTINGS_FORBIDDEN_MESSAGE })
  @ApiNotFoundResponse({ description: SURVEY_LOCATION_NOT_FOUND_MESSAGE })
  @ApiConflictResponse({
    description:
      'LOCATION_TIMEZONE_REQUIRED: la sede no tiene zona horaria (no hay franja)',
  })
  replace(
    @Param(
      'locationId',
      new ParseUUIDPipe({
        exceptionFactory: () =>
          new BadRequestException('El identificador de la sede no es válido.'),
      }),
    )
    locationId: string,
    @Body() dto: UpdateSurveySettingsDto,
    @Req() req: AuditableRequest,
  ): Promise<LocationSurveySettingsDto> {
    return this.update.execute(
      locationId,
      {
        enabled: dto.enabled,
        emailEnabled: dto.emailEnabled,
        whatsappEnabled: dto.whatsappEnabled,
        delayHours: dto.delayHours,
        minIntervalDays: dto.minIntervalDays,
        sendFromHour: dto.sendFromHour,
        sendUntilHour: dto.sendUntilHour,
        reviewUrl: dto.reviewUrl ?? null,
      },
      requireAuditRequestContext(req, this.tenantContext),
    );
  }
}
