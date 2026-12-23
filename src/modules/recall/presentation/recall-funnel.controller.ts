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
  ApiForbiddenResponse,
  ApiOkResponse,
  ApiOperation,
  ApiProduces,
  ApiTags,
} from '@nestjs/swagger';
import type { Response } from 'express';
import { TenantContextInterceptor } from '../../../shared/tenancy/tenant-context.interceptor';
import { TenantContextService } from '../../../shared/tenancy/tenant-context.service';
import { Audit } from '../../audit/presentation/audit.decorator';
import { REPORT_ROLES } from '../../auth/presentation/guards/clinic-role-sets';
import { JwtAuthGuard } from '../../auth/presentation/guards/jwt-auth.guard';
import {
  Roles,
  RolesDeniedMessage,
} from '../../auth/presentation/guards/roles.decorator';
import { RolesGuard } from '../../auth/presentation/guards/roles.guard';
import { toRecallFunnelCsv } from '../application/recall-funnel-csv';
import {
  GetRecallFunnelUseCase,
  type RecallFunnelReport,
} from '../application/use-cases/get-recall-funnel.use-case';
import {
  RecallFunnelQueryDto,
  RecallFunnelReportDto,
} from './dto/recall-funnel.dto';

export const RECALL_FUNNEL_FORBIDDEN_MESSAGE =
  'Solo la administración ve el embudo de recall.';

const SCOPE =
  'De los controles que VENCIERON en el período (y ya llegaron en la sede del paciente), cuántos se contactaron, reservaron y vinieron, y la tasa de prerreserva. ' +
  'Cada vencimiento cuenta lo ocurrido entre el control que lo abrió y el siguiente. Contactado: un intento o un aviso automático. ' +
  'Reservado: una cita no cancelada del tipo enlazado al recall (cualquiera si no tiene). Atendido: esa cita, completada. ' +
  'Fuera: recalls inactivos o en pausa y pacientes archivados. Los controles hechos antes de esta versión no dejaron historia y no cuentan. ' +
  'Solo ADMIN; un miembro restringido (DX-089) solo ve sus sedes. Sin datos de pacientes.';
const BAD_REQUEST = 'Período inválido o de más de 366 días';
const FORBIDDEN = `${RECALL_FUNNEL_FORBIDDEN_MESSAGE} / sede fuera de las del usuario`;

/**
 * Embudo de recall (DX-391). La pantalla son agregados sin pacientes (sin
 * auditoría, como «Huecos recuperados»); el CSV se audita (EXPORT).
 */
@ApiTags('recall')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@UseInterceptors(TenantContextInterceptor)
@Roles(...REPORT_ROLES)
@RolesDeniedMessage(RECALL_FUNNEL_FORBIDDEN_MESSAGE)
@Controller('recall')
export class RecallFunnelController {
  constructor(
    private readonly funnel: GetRecallFunnelUseCase,
    private readonly tenantContext: TenantContextService,
  ) {}

  private run(query: RecallFunnelQueryDto): Promise<RecallFunnelReport> {
    return this.funnel.execute({
      from: query.from,
      to: query.to,
      locationId: query.locationId,
      recallTypeId: query.typeId,
      providerId: query.providerId,
      allowedLocationIds: this.tenantContext.getAllowedLocationIds(),
    });
  }

  @Get('funnel')
  @ApiOperation({
    summary: 'Embudo de recall: vencidos, contactados, reservados y atendidos',
    description: SCOPE,
  })
  @ApiOkResponse({ type: RecallFunnelReportDto })
  @ApiBadRequestResponse({ description: BAD_REQUEST })
  @ApiForbiddenResponse({ description: FORBIDDEN })
  get(@Query() query: RecallFunnelQueryDto): Promise<RecallFunnelReport> {
    return this.run(query);
  }

  @Audit({
    action: 'EXPORT',
    resource: 'PATIENT_RECALL',
    reason: 'RECALL_FUNNEL_REPORT',
  })
  @Get('funnel.csv')
  @ApiOperation({
    summary: 'Embudo de recall en CSV (mismos filtros, auditado)',
    description: `${SCOPE} Solo agregados: el total, una fila por tipo y una por profesional. UTF-8 con BOM; celdas protegidas contra fórmulas. Cada descarga queda en auditoría (EXPORT).`,
  })
  @ApiProduces('text/csv')
  @ApiOkResponse({
    description: 'Fichero CSV',
    content: { 'text/csv': { schema: { type: 'string' } } },
  })
  @ApiBadRequestResponse({ description: BAD_REQUEST })
  @ApiForbiddenResponse({ description: FORBIDDEN })
  async csv(
    @Query() query: RecallFunnelQueryDto,
    @Res({ passthrough: true }) res: Response,
  ): Promise<string> {
    const report = await this.run(query);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="embudo-recall-${report.from}-${report.to}.csv"`,
    );
    res.setHeader('Cache-Control', 'no-store');
    return toRecallFunnelCsv(report);
  }
}
