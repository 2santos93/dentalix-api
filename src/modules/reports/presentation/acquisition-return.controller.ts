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
  ApiConflictResponse,
  ApiForbiddenResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { ACQUISITION_SPEND_ROLES } from '../../../shared/auth/clinic-role-sets';
import { JwtAuthGuard } from '../../../shared/auth/jwt-auth.guard';
import {
  Roles,
  RolesDeniedMessage,
} from '../../../shared/auth/roles.decorator';
import { RolesGuard } from '../../../shared/auth/roles.guard';
import { UNKNOWN_CURRENCY_MESSAGE } from '../../../shared/money/currency-messages';
import { TenantContextInterceptor } from '../../../shared/tenancy/tenant-context.interceptor';
import { TenantContextService } from '../../../shared/tenancy/tenant-context.service';
import {
  GetAcquisitionReturnUseCase,
  type AcquisitionReturnReport,
} from '../application/use-cases/get-acquisition-return.use-case';
import {
  ACQUISITION_INVALID_PERIOD_MESSAGE,
  ACQUISITION_PERIOD_TOO_LONG_MESSAGE,
} from '../application/use-cases/get-acquisition.use-case';
import {
  AcquisitionReturnQueryDto,
  AcquisitionReturnReportDto,
} from './dto/acquisition-return.dto';

export const ACQUISITION_RETURN_FORBIDDEN_MESSAGE =
  'Solo la administración ve la inversión en captación y su retorno.';

// DX-557: cuánto se invirtió en cada fuente, cuánto costó cada paciente nuevo
// y cuánto se cobró por lo invertido. Solo ADMIN. Sin datos de pacientes.
@ApiTags('reports')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@UseInterceptors(TenantContextInterceptor)
@Roles(...ACQUISITION_SPEND_ROLES)
@RolesDeniedMessage(ACQUISITION_RETURN_FORBIDDEN_MESSAGE)
@Controller('reports')
export class AcquisitionReturnController {
  constructor(
    private readonly report: GetAcquisitionReturnUseCase,
    private readonly tenantContext: TenantContextService,
  ) {}

  @Get('acquisition-return')
  @ApiOperation({
    summary: 'Retorno de la captación por fuente (solo ADMIN)',
    description:
      'Los pacientes nuevos y sus abonos son los de `GET /reports/acquisition`, en UNA moneda: cada abono con su tasa congelada o la guardada de su día; la inversión de un mes, con la guardada más reciente de su última semana (hasta hoy en el mes en curso). Lo que no tiene tasa no se suma y se avisa. La inversión es mensual: cuenta entera la de cada mes que toca el período. Nunca se pide una tasa al proveedor.',
  })
  @ApiOkResponse({ type: AcquisitionReturnReportDto })
  @ApiBadRequestResponse({
    description: `${ACQUISITION_INVALID_PERIOD_MESSAGE} / ${ACQUISITION_PERIOD_TOO_LONG_MESSAGE} / ${UNKNOWN_CURRENCY_MESSAGE}`,
  })
  @ApiForbiddenResponse({
    description: `${ACQUISITION_RETURN_FORBIDDEN_MESSAGE} / No tienes acceso a esta sede.`,
  })
  @ApiConflictResponse({
    description:
      'LOCATION_TIMEZONE_REQUIRED: una sede con abonos no tiene zona horaria. LOCATION_REQUIRED: la clínica no tiene ninguna sede activa',
  })
  get(
    @Query() query: AcquisitionReturnQueryDto,
  ): Promise<AcquisitionReturnReport> {
    return this.report.execute({
      from: query.from,
      to: query.to,
      locationId: query.locationId,
      currency: query.currency,
      allowedLocationIds: this.tenantContext.getAllowedLocationIds(),
    });
  }
}
