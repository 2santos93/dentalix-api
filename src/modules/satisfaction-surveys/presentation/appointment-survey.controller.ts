import {
  Controller,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiConflictResponse,
  ApiForbiddenResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import type { AuthenticatedHttpRequest } from '../../../shared/auth/authenticated-request';
import { TenantContextInterceptor } from '../../../shared/tenancy/tenant-context.interceptor';
import { Audit } from '../../audit/presentation/audit.decorator';
import { APPOINTMENT_ROLES } from '../../auth/presentation/guards/clinic-role-sets';
import { JwtAuthGuard } from '../../auth/presentation/guards/jwt-auth.guard';
import { Roles } from '../../auth/presentation/guards/roles.decorator';
import { RolesGuard } from '../../auth/presentation/guards/roles.guard';
import {
  APPOINTMENT_NOT_FOUND_MESSAGE,
  GetAppointmentSurveyUseCase,
  SendSurveyWhatsAppUseCase,
  SURVEY_NO_LINK_HOST_MESSAGE,
  SURVEY_NO_PHONE_MESSAGE,
  SURVEY_NOT_PENDING_MESSAGE,
  SURVEY_OPTED_OUT_MESSAGE,
} from '../application/appointment-survey.use-cases';
import { AppointmentSurveyDto, SurveyWhatsAppLinkDto } from './dto/survey.dto';

/**
 * La encuesta de satisfacción de una cita (DX-171), para su ficha en la
 * agenda: el estado (sin la nota ni el comentario) y, si va por WhatsApp, el
 * wa.me que manda recepción.
 */
@ApiTags('satisfaction-surveys')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@UseInterceptors(TenantContextInterceptor)
@Roles(...APPOINTMENT_ROLES)
@ApiNotFoundResponse({ description: APPOINTMENT_NOT_FOUND_MESSAGE })
@ApiForbiddenResponse({ description: 'No tienes acceso a esta sede.' })
@Controller('appointments/:id/satisfaction-survey')
export class AppointmentSurveyController {
  constructor(
    private readonly status: GetAppointmentSurveyUseCase,
    private readonly sendWhatsApp: SendSurveyWhatsAppUseCase,
  ) {}

  @Get()
  @ApiOperation({
    summary: 'Estado de la encuesta de satisfacción de la cita',
    description:
      'NONE, SENT, PENDING_WHATSAPP o SKIPPED (con el motivo), el destino enmascarado y si ya se respondió. Nunca la nota ni el comentario.',
  })
  @ApiOkResponse({ type: AppointmentSurveyDto })
  get(@Param('id', ParseUUIDPipe) id: string): Promise<AppointmentSurveyDto> {
    return this.status.execute(id);
  }

  @Audit({
    action: 'UPDATE',
    resource: 'APPOINTMENT',
    resourceId: { param: 'id' },
    patient: { response: 'patientId' },
    reason: 'SATISFACTION_SURVEY_WHATSAPP_SENT',
  })
  @Post('whatsapp')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Manda la encuesta por WhatsApp (wa.me)',
    description:
      'Devuelve el móvil y el texto prellenado con el enlace firmado de la encuesta. La primera vez la marca enviada (el enlace vale 7 días desde ahí); las siguientes devuelven el mismo wa.me sin cambiar nada. Auditado (UPDATE APPOINTMENT, SATISFACTION_SURVEY_WHATSAPP_SENT), sin el enlace ni el texto.',
  })
  @ApiOkResponse({ type: SurveyWhatsAppLinkDto })
  @ApiConflictResponse({
    description: `${SURVEY_NOT_PENDING_MESSAGE} / ${SURVEY_OPTED_OUT_MESSAGE} / ${SURVEY_NO_PHONE_MESSAGE} / ${SURVEY_NO_LINK_HOST_MESSAGE}`,
  })
  whatsapp(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: AuthenticatedHttpRequest,
  ): Promise<SurveyWhatsAppLinkDto> {
    return this.sendWhatsApp.execute(id, req.user.sub);
  }
}
