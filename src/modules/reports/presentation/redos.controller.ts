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
import { REDO_REPORT_ROLES } from '../../auth/presentation/guards/clinic-role-sets';
import { JwtAuthGuard } from '../../auth/presentation/guards/jwt-auth.guard';
import {
  Roles,
  RolesDeniedMessage,
} from '../../auth/presentation/guards/roles.decorator';
import { RolesGuard } from '../../auth/presentation/guards/roles.guard';
import { toRedosCsv } from '../application/redos-csv';
import {
  GetRedosUseCase,
  type RedosView,
} from '../application/use-cases/get-redos.use-case';
import { RedosQueryDto, RedosReportDto } from './dto/redos.dto';

export const REDO_REPORT_FORBIDDEN_MESSAGE =
  'Solo la administración ve el informe de retratamientos.';

const SCOPE =
  'De los tratamientos REALIZADOS en el período (días civiles de la sede donde se realizaron), los que tienen un retratamiento registrado, en cualquier fecha y en un plan que no esté cancelado ni rechazado. Cuentan para quien realizó el original. El valor no cobrado va por moneda, sin convertir. Sin datos de pacientes.';
const BAD_REQUEST = 'Período inválido o de más de 24 meses';
const FORBIDDEN = `${REDO_REPORT_FORBIDDEN_MESSAGE} / sede fuera de las del usuario`;

/** DX-217: «Retratamientos». Solo agregados, sin pacientes: sin auditoría. */
@ApiTags('reports')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@UseInterceptors(TenantContextInterceptor)
@Roles(...REDO_REPORT_ROLES)
@RolesDeniedMessage(REDO_REPORT_FORBIDDEN_MESSAGE)
@Controller('reports')
export class RedosController {
  constructor(
    private readonly redos: GetRedosUseCase,
    private readonly tenantContext: TenantContextService,
  ) {}

  private report(query: RedosQueryDto): Promise<RedosView> {
    return this.redos.execute({
      from: query.from,
      to: query.to,
      locationId: query.locationId,
      professionalId: query.professionalId,
      allowedLocationIds: this.tenantContext.getAllowedLocationIds(),
    });
  }

  @Get('redos')
  @ApiOperation({
    summary: 'Retratamientos por profesional y por tratamiento',
    description: SCOPE,
  })
  @ApiOkResponse({ type: RedosReportDto })
  @ApiBadRequestResponse({ description: BAD_REQUEST })
  @ApiForbiddenResponse({ description: FORBIDDEN })
  get(@Query() query: RedosQueryDto): Promise<RedosView> {
    return this.report(query);
  }

  @Get('redos.csv')
  @ApiOperation({
    summary: 'Retratamientos en CSV (mismos filtros)',
    description: `${SCOPE} UTF-8 con BOM; celdas protegidas contra fórmulas.`,
  })
  @ApiProduces('text/csv')
  @ApiOkResponse({
    description: 'Fichero CSV',
    content: { 'text/csv': { schema: { type: 'string' } } },
  })
  @ApiBadRequestResponse({ description: BAD_REQUEST })
  @ApiForbiddenResponse({ description: FORBIDDEN })
  async csv(
    @Query() query: RedosQueryDto,
    @Res({ passthrough: true }) res: Response,
  ): Promise<string> {
    const report = await this.report(query);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="retratamientos-${report.from}-${report.to}.csv"`,
    );
    res.setHeader('Cache-Control', 'no-store');
    return toRedosCsv(report);
  }
}
