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
import { TenantContextInterceptor } from '../../../shared/tenancy/tenant-context.interceptor';
import { TenantContextService } from '../../../shared/tenancy/tenant-context.service';
import {
  requireAuditRequestContext,
  type AuditableRequest,
} from '../../audit/presentation/audit-request-context';
import { RECALL_NOTICE_SETTINGS_ROLES } from '../../auth/presentation/guards/clinic-role-sets';
import { JwtAuthGuard } from '../../auth/presentation/guards/jwt-auth.guard';
import {
  Roles,
  RolesDeniedMessage,
} from '../../auth/presentation/guards/roles.decorator';
import { RolesGuard } from '../../auth/presentation/guards/roles.guard';
import {
  ListRecallNoticeSettingsUseCase,
  RECALL_NOTICE_LOCATION_NOT_FOUND_MESSAGE,
  UpdateRecallNoticeSettingsUseCase,
} from '../application/use-cases/recall-notice-settings.use-cases';
import {
  LocationRecallNoticeSettingsDto,
  UpdateRecallNoticeSettingsDto,
} from './dto/recall-notice-settings.dto';

export const RECALL_NOTICE_SETTINGS_FORBIDDEN_MESSAGE =
  'Solo un administrador puede ver y cambiar los avisos automáticos de recall.';

/** Ajustes › Recall › Avisos automáticos (DX-391), por sede. Solo ADMIN. */
@ApiTags('recall')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@UseInterceptors(TenantContextInterceptor)
@Roles(...RECALL_NOTICE_SETTINGS_ROLES)
@RolesDeniedMessage(RECALL_NOTICE_SETTINGS_FORBIDDEN_MESSAGE)
@Controller('recall-notice-settings')
export class RecallNoticeSettingsController {
  constructor(
    private readonly list: ListRecallNoticeSettingsUseCase,
    private readonly update: UpdateRecallNoticeSettingsUseCase,
    private readonly tenantContext: TenantContextService,
  ) {}

  @Get()
  @ApiOperation({
    summary: 'Avisos automáticos de recall de cada sede',
    description:
      'Una fila por sede viva. Sin configurar: apagados, con los valores propuestos (14 días antes, el día del vencimiento y cada 60 días, hasta 6 avisos o 24 meses, de 9 a 19 en la hora de la sede).',
  })
  @ApiOkResponse({ type: [LocationRecallNoticeSettingsDto] })
  @ApiForbiddenResponse({
    description: RECALL_NOTICE_SETTINGS_FORBIDDEN_MESSAGE,
  })
  findAll(): Promise<LocationRecallNoticeSettingsDto[]> {
    return this.list.execute();
  }

  // Auditado en la transacción (UPDATE CLINIC_SETTINGS, reason
  // RECALL_NOTICE_SETTINGS_UPDATED); sin evento si nada cambia.
  @Put(':locationId')
  @ApiOperation({
    summary: 'Reemplaza los avisos automáticos de recall de una sede',
    description:
      'Rigen para los pacientes cuya sede (la de su última visita o la del recall) es esta. Por email a quien prefiere email; a quien prefiere WhatsApp, una tarea para recepción en la lista de recall. Se detienen con una cita futura de ese tipo, un «Rechaza», el recall desactivado o en pausa y el paciente archivado. Una etapa que venció hace más de 7 días no sale. Queda en la auditoría (RECALL_NOTICE_SETTINGS_UPDATED) con el antes y el después.',
  })
  @ApiOkResponse({ type: LocationRecallNoticeSettingsDto })
  @ApiBadRequestResponse({
    description:
      'Valores fuera de rango, franja que no termina después de empezar (mensaje en español) o identificador de sede no válido',
  })
  @ApiForbiddenResponse({
    description: RECALL_NOTICE_SETTINGS_FORBIDDEN_MESSAGE,
  })
  @ApiNotFoundResponse({
    description: RECALL_NOTICE_LOCATION_NOT_FOUND_MESSAGE,
  })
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
    @Body() dto: UpdateRecallNoticeSettingsDto,
    @Req() req: AuditableRequest,
  ): Promise<LocationRecallNoticeSettingsDto> {
    return this.update.execute(
      locationId,
      {
        enabled: dto.enabled,
        daysBefore: dto.daysBefore,
        repeatEveryDays: dto.repeatEveryDays,
        maxNotices: dto.maxNotices,
        maxMonthsOverdue: dto.maxMonthsOverdue,
        sendFromHour: dto.sendFromHour,
        sendUntilHour: dto.sendUntilHour,
      },
      requireAuditRequestContext(req, this.tenantContext),
    );
  }
}
