import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Req,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiCreatedResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiTags,
} from '@nestjs/swagger';
import { ClinicRole } from '@prisma/client';
import {
  CreateLocationDto,
  LocationDto,
  UpdateLocationDto,
} from './dto/location.dto';
import {
  CreateLocationUseCase,
  ListLocationsUseCase,
  UpdateLocationUseCase,
} from '../application/use-cases/manage-locations.use-cases';
import type { Location } from '../domain/ports/location-repository.port';
import { JwtAuthGuard } from '../../auth/presentation/guards/jwt-auth.guard';
import { RolesGuard } from '../../auth/presentation/guards/roles.guard';
import { Roles } from '../../auth/presentation/guards/roles.decorator';
import { PATIENT_ROLES } from '../../auth/presentation/guards/clinic-role-sets';
import { TenantContextInterceptor } from '../../../shared/tenancy/tenant-context.interceptor';
import {
  requireAuditRequestContext,
  type AuditableRequest,
} from '../../audit/presentation/audit-request-context';
import { TenantContextService } from '../../../shared/tenancy/tenant-context.service';
import {
  withPhoneInternational,
  type WithPhoneInternational,
} from '../../../shared/phone/with-phone-international';

type LocationOutput = WithPhoneInternational<Location>;

/**
 * DX-387: el teléfono de cada sede se lee con SU región por defecto, que ya
 * viene en la fila: ninguna consulta más.
 */
const present = (location: Location): LocationOutput =>
  withPhoneInternational(location, location.defaultPhoneRegion);

/**
 * Sedes de la clínica. LEER lo puede todo el mundo (cualquier rol necesita
 * saber en qué sede está trabajando), pero CREAR/EDITAR es solo de gestión
 * (ADMIN) — misma lógica que el catálogo.
 */
@ApiTags('locations')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@UseInterceptors(TenantContextInterceptor)
@Roles(...PATIENT_ROLES)
@Controller('locations')
export class LocationsController {
  constructor(
    private readonly listLocations: ListLocationsUseCase,
    private readonly createLocation: CreateLocationUseCase,
    private readonly updateLocation: UpdateLocationUseCase,
    private readonly tenantContext: TenantContextService,
  ) {}

  @Get()
  @ApiOkResponse({ type: [LocationDto] })
  async list(): Promise<LocationOutput[]> {
    return (await this.listLocations.execute()).map(present);
  }

  // DX-360: auditado en la transacción del alta (CREATE LOCATION,
  // LOCATION_CREATED) con nombre, país, valores regionales y teléfono.
  @Post()
  @Roles(ClinicRole.ADMIN)
  @ApiOperation({
    summary: 'Crea una sede',
    description:
      'Queda en la auditoría (LOCATION_CREATED) con su nombre, país, moneda, zona, formato, reloj, teléfono y región telefónica por defecto (defaultPhoneRegion); nunca la dirección.',
  })
  @ApiCreatedResponse({ type: LocationDto })
  async create(
    @Body() dto: CreateLocationDto,
    @Req() req: AuditableRequest,
  ): Promise<LocationOutput> {
    return present(
      await this.createLocation.execute(
        dto,
        requireAuditRequestContext(req, this.tenantContext),
      ),
    );
  }

  // DX-512: auditado en la transacción de la edición (UPDATE LOCATION,
  // LOCATION_UPDATED) con el antes y el después de lo que cambió; sin @Audit
  // (un solo evento). Sin evento si la edición no cambia nada.
  @Patch(':id')
  @Roles(ClinicRole.ADMIN)
  @ApiOperation({
    summary: 'Edita una sede',
    description:
      'Queda en la auditoría (LOCATION_UPDATED), en la misma transacción, con los campos que cambiaron y su antes y después (nombre, país, teléfono, región telefónica, activa, moneda, zona, formato, reloj y nombres de documento); de la dirección, solo que cambió; el nº de registro sanitario, en healthRegistration.',
  })
  @ApiOkResponse({ type: LocationDto })
  @ApiBadRequestResponse({ description: 'Id que no es UUID' })
  @ApiParam({ name: 'id', format: 'uuid' })
  async update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateLocationDto,
    @Req() req: AuditableRequest,
  ): Promise<LocationOutput> {
    return present(
      await this.updateLocation.execute(
        id,
        dto,
        requireAuditRequestContext(req, this.tenantContext),
      ),
    );
  }
}
