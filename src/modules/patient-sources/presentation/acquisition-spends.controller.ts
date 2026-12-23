import {
  Body,
  Controller,
  Get,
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
import { TenantContextInterceptor } from '../../../shared/tenancy/tenant-context.interceptor';
import { TenantContextService } from '../../../shared/tenancy/tenant-context.service';
import { requireAuditRequestContext, type AuditableRequest } from '../../audit';
import { AcquisitionSpendsUseCases } from '../application/acquisition-spends.use-cases';
import {
  ACQUISITION_SPEND_MESSAGES,
  type AcquisitionSpendMonth,
} from '../domain/acquisition-spend';
import {
  AcquisitionSpendMonthDto,
  AcquisitionSpendQueryDto,
  SaveAcquisitionSpendsDto,
} from './dto/acquisition-spend.dto';

const FORBIDDEN = `${ACQUISITION_SPEND_MESSAGES.adminOnly} / No tienes acceso a esta sede.`;
const CONFLICT =
  'LOCATION_REQUIRED: la clínica no tiene ninguna sede activa. LOCATION_TIMEZONE_REQUIRED: la sede no tiene zona horaria';

// Inversión en captación (DX-557): lo que la clínica gasta cada mes en cada
// fuente, por sede o en toda la clínica. Solo ADMIN; cada cambio, con su
// evento CLINIC_SETTINGS en la misma transacción.
@ApiTags('patient-sources')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@UseInterceptors(TenantContextInterceptor)
@Roles(...ACQUISITION_SPEND_ROLES)
@RolesDeniedMessage(ACQUISITION_SPEND_MESSAGES.adminOnly)
@Controller('acquisition-spends')
export class AcquisitionSpendsController {
  constructor(
    private readonly spends: AcquisitionSpendsUseCases,
    private readonly tenantContext: TenantContextService,
  ) {}

  @Get()
  @ApiOperation({
    summary: 'Inversión en captación de un mes, por fuente (solo ADMIN)',
  })
  @ApiOkResponse({ type: AcquisitionSpendMonthDto })
  @ApiBadRequestResponse({ description: ACQUISITION_SPEND_MESSAGES.month })
  @ApiForbiddenResponse({ description: FORBIDDEN })
  @ApiConflictResponse({ description: CONFLICT })
  read(
    @Query() query: AcquisitionSpendQueryDto,
  ): Promise<AcquisitionSpendMonth> {
    return this.spends.read({
      month: query.month,
      locationId: query.locationId,
      allowedLocationIds: this.tenantContext.getAllowedLocationIds(),
    });
  }

  @Put()
  @ApiOperation({
    summary: 'Guardar la inversión en captación de un mes (solo ADMIN)',
    description:
      'Todas las líneas o ninguna. Una fuente que no viene se queda como está; importe 0 = sin inversión. Devuelve el mes ya guardado.',
  })
  @ApiOkResponse({ type: AcquisitionSpendMonthDto })
  @ApiBadRequestResponse({
    description: `${ACQUISITION_SPEND_MESSAGES.month} / ${ACQUISITION_SPEND_MESSAGES.repeated} / ${ACQUISITION_SPEND_MESSAGES.currency} / ${ACQUISITION_SPEND_MESSAGES.source}`,
  })
  @ApiForbiddenResponse({ description: FORBIDDEN })
  @ApiConflictResponse({ description: CONFLICT })
  save(
    @Body() dto: SaveAcquisitionSpendsDto,
    @Req() req: AuditableRequest,
  ): Promise<AcquisitionSpendMonth> {
    return this.spends.save(
      {
        month: dto.month,
        locationId: dto.locationId,
        allowedLocationIds: this.tenantContext.getAllowedLocationIds(),
        items: dto.items,
      },
      requireAuditRequestContext(req, this.tenantContext),
    );
  }
}
