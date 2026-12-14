import {
  Controller,
  Get,
  Query,
  Res,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiConflictResponse,
  ApiForbiddenResponse,
  ApiOkResponse,
  ApiOperation,
  ApiProduces,
  ApiTags,
} from '@nestjs/swagger';
import type { Response } from 'express';
import { CSV_RESPONSE, sendCsv } from '../../../shared/csv/csv-response';
import { TenantContextInterceptor } from '../../../shared/tenancy/tenant-context.interceptor';
import { TenantContextService } from '../../../shared/tenancy/tenant-context.service';
import { Audit } from '../../audit/presentation/audit.decorator';
import { SATISFACTION_REPORT_ROLES } from '../../auth/presentation/guards/clinic-role-sets';
import { JwtAuthGuard } from '../../auth/presentation/guards/jwt-auth.guard';
import {
  Roles,
  RolesDeniedMessage,
} from '../../auth/presentation/guards/roles.decorator';
import { RolesGuard } from '../../auth/presentation/guards/roles.guard';
import { toSatisfactionCsv } from '../application/survey-report-csv';
import {
  GetSatisfactionReportUseCase,
  SURVEY_REPORT_INVALID_PERIOD_MESSAGE,
  SURVEY_REPORT_NO_TIME_ZONE_MESSAGE,
  SURVEY_REPORT_PERIOD_TOO_LONG_MESSAGE,
  type SatisfactionReport,
} from '../application/survey-report.use-case';
import {
  SatisfactionReportDto,
  SatisfactionReportQueryDto,
} from './dto/survey.dto';

export const SATISFACTION_REPORT_FORBIDDEN_MESSAGE =
  'Solo la administración ve la satisfacción de los pacientes.';

const SCOPE =
  'Encuestas enviadas en el período (día del envío en la zona de cada sede), por mes, sede y profesional de la visita: enviadas, respondidas, tasa de respuesta, promotores (9–10), pasivos (7–8), detractores (0–6) y NPS. Los comentarios van sin el nombre del paciente. Solo las sedes que ve quien consulta (DX-089).';
const BAD_REQUEST = `${SURVEY_REPORT_INVALID_PERIOD_MESSAGE} / ${SURVEY_REPORT_PERIOD_TOO_LONG_MESSAGE} / filtros inválidos`;

// «Satisfacción» (DX-171). Lleva lo que escribieron los pacientes (sin su
// nombre): auditado (VIEW) y el CSV (EXPORT). Solo ADMIN.
@ApiTags('reports')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@UseInterceptors(TenantContextInterceptor)
@Roles(...SATISFACTION_REPORT_ROLES)
@RolesDeniedMessage(SATISFACTION_REPORT_FORBIDDEN_MESSAGE)
@Controller('reports')
export class SatisfactionReportController {
  constructor(
    private readonly report: GetSatisfactionReportUseCase,
    private readonly tenantContext: TenantContextService,
  ) {}

  private run(query: SatisfactionReportQueryDto): Promise<SatisfactionReport> {
    return this.report.execute({
      from: query.from,
      to: query.to,
      locationId: query.locationId,
      providerId: query.providerId,
      allowedLocationIds: this.tenantContext.getAllowedLocationIds(),
    });
  }

  @Audit({
    action: 'VIEW',
    resource: 'PATIENT',
    reason: 'SATISFACTION_REPORT',
  })
  @Get('satisfaction')
  @ApiOperation({
    summary: 'Satisfacción: NPS, tasa de respuesta y comentarios',
    description: SCOPE,
  })
  @ApiOkResponse({ type: SatisfactionReportDto })
  @ApiBadRequestResponse({ description: BAD_REQUEST })
  @ApiForbiddenResponse({
    description: `${SATISFACTION_REPORT_FORBIDDEN_MESSAGE} / No tienes acceso a esta sede.`,
  })
  @ApiConflictResponse({ description: SURVEY_REPORT_NO_TIME_ZONE_MESSAGE })
  get(@Query() query: SatisfactionReportQueryDto): Promise<SatisfactionReport> {
    return this.run(query);
  }

  @Audit({
    action: 'EXPORT',
    resource: 'PATIENT',
    reason: 'SATISFACTION_REPORT',
  })
  @Get('satisfaction.csv')
  @ApiOperation({
    summary: 'Satisfacción en CSV (mismos filtros)',
    description: `${SCOPE} El total, por mes, por sede y por profesional, y los comentarios con su nota, día, sede y profesional. UTF-8 con BOM; celdas protegidas contra fórmulas. Auditado (EXPORT).`,
  })
  @ApiProduces('text/csv')
  @ApiOkResponse(CSV_RESPONSE)
  @ApiBadRequestResponse({ description: BAD_REQUEST })
  @ApiForbiddenResponse({
    description: `${SATISFACTION_REPORT_FORBIDDEN_MESSAGE} / No tienes acceso a esta sede.`,
  })
  @ApiConflictResponse({ description: SURVEY_REPORT_NO_TIME_ZONE_MESSAGE })
  async csv(
    @Query() query: SatisfactionReportQueryDto,
    @Res({ passthrough: true }) res: Response,
  ): Promise<string> {
    const report = await this.run(query);
    const location = report.options.locations.find(
      (l) => l.id === report.filters.locationId,
    );
    const provider = report.options.providers.find(
      (p) => p.id === report.filters.providerId,
    );
    sendCsv(res, `satisfaccion-${report.period.from}-${report.period.to}.csv`);
    return toSatisfactionCsv(report, {
      locationName: location?.name ?? null,
      providerName: report.filters.providerId ? (provider?.name ?? '') : null,
    });
  }
}
