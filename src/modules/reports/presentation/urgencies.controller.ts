import {
  Controller,
  Get,
  Query,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiForbiddenResponse,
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
import { REPORT_ROLES } from '../../auth/presentation/guards/clinic-role-sets';
import { TenantContextInterceptor } from '../../../shared/tenancy/tenant-context.interceptor';
import { TenantContextService } from '../../../shared/tenancy/tenant-context.service';
import {
  GetUrgenciesUseCase,
  type UrgenciesReport,
} from '../application/use-cases/get-urgencies.use-case';
import { UrgenciesQueryDto, UrgenciesReportDto } from './dto/urgencies.dto';
import { REPORTS_FORBIDDEN_MESSAGE } from './locations-comparison.controller';

const SCOPE =
  'Urgencia atendida: cita COMPLETED que entró por «Atender sin cita» (DX-470) o de un tipo marcado HOY como urgencia, por el día civil de su inicio en la zona de la sede (DX-097). ' +
  'Señales: las anotadas al atender sin cita; su % va sobre las urgencias con alguna señal. ' +
  'Plan en 30 días: un plan del paciente presentado (o aceptado sin presentar) desde el día de la urgencia hasta el día 30 incluido, en cualquier sede; el % solo cuenta urgencias con el plazo cumplido. ' +
  'Huecos: bloques reservados que admiten algún tipo de urgencia, clasificados al terminar. Usado: lo ocupó una cita no cancelada ni en inasistencia de un tipo permitido, o de otro tipo mientras seguía reservado. Liberado: llegó a su hora de liberación sin usarse. Perdido: sin hora de liberación, pasó vacío. Los borrados no cuentan. ' +
  'Solo ADMIN; un miembro restringido (DX-089) solo ve sus sedes. Sin datos de pacientes.';

// «Urgencias» (DX-471-bis): agregados sin pacientes (sin auditoría, como
// «Comparar sedes» y «Huecos recuperados»).
@ApiTags('reports')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@UseInterceptors(TenantContextInterceptor)
@Roles(...REPORT_ROLES)
@RolesDeniedMessage(REPORTS_FORBIDDEN_MESSAGE)
@Controller('reports')
export class UrgenciesController {
  constructor(
    private readonly urgencies: GetUrgenciesUseCase,
    private readonly tenantContext: TenantContextService,
  ) {}

  @Get('urgencies')
  @ApiOperation({
    summary:
      'Urgencias por sede: atendidas, señales, plan en 30 días y huecos reservados',
    description: SCOPE,
  })
  @ApiOkResponse({ type: UrgenciesReportDto })
  @ApiBadRequestResponse({
    description: 'Período inválido o de más de 366 días',
  })
  @ApiForbiddenResponse({
    description: `${REPORTS_FORBIDDEN_MESSAGE} / sede fuera de las del usuario`,
  })
  get(@Query() query: UrgenciesQueryDto): Promise<UrgenciesReport> {
    return this.urgencies.execute({
      from: query.from,
      to: query.to,
      locationId: query.locationId,
      allowedLocationIds: this.tenantContext.getAllowedLocationIds(),
    });
  }
}
