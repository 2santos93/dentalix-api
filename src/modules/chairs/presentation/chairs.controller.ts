import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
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
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiTags,
} from '@nestjs/swagger';
import { JwtAuthGuard } from '../../auth/presentation/guards/jwt-auth.guard';
import { RolesGuard } from '../../auth/presentation/guards/roles.guard';
import {
  Roles,
  RolesDeniedMessage,
} from '../../auth/presentation/guards/roles.decorator';
import {
  APPOINTMENT_ROLES,
  CHAIR_WRITE_ROLES,
} from '../../auth/presentation/guards/clinic-role-sets';
import { TenantContextInterceptor } from '../../../shared/tenancy/tenant-context.interceptor';
import {
  requireAuditRequestContext,
  type AuditableRequest,
} from '../../audit/presentation/audit-request-context';
import type { AuditRequestContext } from '../../audit/domain/audit-request-context';
import { TenantContextService } from '../../../shared/tenancy/tenant-context.service';
import {
  CreateChairUseCase,
  ListChairsUseCase,
  ReorderChairsUseCase,
  SetChairActiveUseCase,
  CountChairUpcomingAppointmentsUseCase,
  UpdateChairUseCase,
} from '../application/use-cases/chairs.use-cases';
import type { Chair } from '../domain/entities/chair.entity';
import {
  ChairDto,
  ChairUpcomingAppointmentsDto,
  CreateChairDto,
  ListChairsQueryDto,
  ReorderChairsDto,
  UpdateChairDto,
} from './dto/chair.dto';

/** 403 en español para quien no es ADMIN (la web lo enseña tal cual). */
export const CHAIR_WRITE_FORBIDDEN_MESSAGE =
  'Solo administración gestiona los sillones.';

/**
 * Sillones (gabinetes) de cada sede (DX-211). Leerlos: los 4 roles de agenda
 * (selector del formulario de cita y columnas «Sillones» de la vista Día).
 * Crear, editar, ordenar, desactivar y reactivar: solo ADMIN. No se borran.
 *
 * DX-512: sin `@Audit`. Cada escritura deja su `audit_event` CHAIR en la
 * transacción del cambio (patrón de DX-360), con el antes y el después de
 * los campos que cambiaron (`configChange`) y la sede del sillón; si el
 * evento no se puede escribir, el cambio no se guarda. Códigos:
 * CHAIR_CREATED, CHAIR_UPDATED, CHAIR_DEACTIVATED, CHAIR_REACTIVATED y
 * CHAIR_ORDER (sin `resourceId`, con los nombres en el orden de antes y de
 * después). Una edición que no cambia nada no deja evento.
 */
@ApiTags('chairs')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@UseInterceptors(TenantContextInterceptor)
@Roles(...APPOINTMENT_ROLES)
@Controller('chairs')
export class ChairsController {
  constructor(
    private readonly listChairs: ListChairsUseCase,
    private readonly createChair: CreateChairUseCase,
    private readonly updateChair: UpdateChairUseCase,
    private readonly setChairActive: SetChairActiveUseCase,
    private readonly countUpcoming: CountChairUpcomingAppointmentsUseCase,
    private readonly reorderChairs: ReorderChairsUseCase,
    private readonly tenantContext: TenantContextService,
  ) {}

  /** Quién escribe, para el evento que guarda el repositorio (DX-512). */
  private audit(req: AuditableRequest): AuditRequestContext {
    return requireAuditRequestContext(req, this.tenantContext);
  }

  @Get()
  @ApiOkResponse({
    type: [ChairDto],
    description: 'Sillones de la sede por `sortOrder` y nombre.',
  })
  @ApiForbiddenResponse({ description: 'Sede no permitida al usuario' })
  @ApiNotFoundResponse({ description: 'Sede no encontrada en esta clínica' })
  list(@Query() query: ListChairsQueryDto): Promise<Chair[]> {
    return this.listChairs.execute({
      locationId: query.locationId,
      includeInactive: query.includeInactive,
    });
  }

  @Post()
  @Roles(...CHAIR_WRITE_ROLES)
  @RolesDeniedMessage(CHAIR_WRITE_FORBIDDEN_MESSAGE)
  @ApiCreatedResponse({ type: ChairDto })
  @ApiBadRequestResponse({
    description:
      'Nombre vacío o de más de 40, orden fuera de 0–999, o el profesional por defecto no atiende pacientes o no atiende en la sede',
  })
  @ApiNotFoundResponse({
    description: 'Sede o profesional no encontrados en esta clínica',
  })
  @ApiConflictResponse({
    description: 'Ya existe un sillón con ese nombre en la sede',
  })
  @ApiForbiddenResponse({
    description: `${CHAIR_WRITE_FORBIDDEN_MESSAGE} (o sede no permitida)`,
  })
  create(
    @Body() dto: CreateChairDto,
    @Req() req: AuditableRequest,
  ): Promise<Chair> {
    return this.createChair.execute(
      {
        locationId: dto.locationId,
        name: dto.name,
        sortOrder: dto.sortOrder,
        defaultProviderId: dto.defaultProviderId,
      },
      this.audit(req),
    );
  }

  @Put('order')
  @Roles(...CHAIR_WRITE_ROLES)
  @RolesDeniedMessage(CHAIR_WRITE_FORBIDDEN_MESSAGE)
  @ApiOkResponse({
    type: [ChairDto],
    description: 'Los sillones de la sede en el orden nuevo.',
  })
  @ApiBadRequestResponse({
    description: 'No son todos los sillones de la sede, o alguno se repite',
  })
  @ApiNotFoundResponse({ description: 'Sede no encontrada en esta clínica' })
  @ApiForbiddenResponse({
    description: `${CHAIR_WRITE_FORBIDDEN_MESSAGE} (o sede no permitida)`,
  })
  reorder(
    @Body() dto: ReorderChairsDto,
    @Req() req: AuditableRequest,
  ): Promise<Chair[]> {
    return this.reorderChairs.execute(
      { locationId: dto.locationId, chairIds: dto.chairIds },
      this.audit(req),
    );
  }

  @Patch(':id')
  @Roles(...CHAIR_WRITE_ROLES)
  @RolesDeniedMessage(CHAIR_WRITE_FORBIDDEN_MESSAGE)
  @ApiOkResponse({ type: ChairDto })
  @ApiBadRequestResponse({ description: 'Campo inválido' })
  @ApiNotFoundResponse({
    description: 'Sillón o profesional no encontrados en esta clínica',
  })
  @ApiConflictResponse({
    description: 'Ya existe un sillón con ese nombre en la sede',
  })
  @ApiForbiddenResponse({
    description: `${CHAIR_WRITE_FORBIDDEN_MESSAGE} (o sede no permitida)`,
  })
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateChairDto,
    @Req() req: AuditableRequest,
  ): Promise<Chair> {
    return this.updateChair.execute(
      id,
      {
        name: dto.name,
        sortOrder: dto.sortOrder,
        defaultProviderId: dto.defaultProviderId,
      },
      this.audit(req),
    );
  }

  @Get(':id/upcoming-appointments')
  @Roles(...CHAIR_WRITE_ROLES)
  @RolesDeniedMessage(CHAIR_WRITE_FORBIDDEN_MESSAGE)
  @ApiOkResponse({
    type: ChairUpcomingAppointmentsDto,
    description:
      'DX-111: cuántas citas futuras conserva el sillón (el aviso antes de desactivarlo).',
  })
  @ApiNotFoundResponse({ description: 'Sillón no encontrado en esta clínica' })
  @ApiForbiddenResponse({
    description: `${CHAIR_WRITE_FORBIDDEN_MESSAGE} (o sede no permitida)`,
  })
  upcomingAppointments(
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<ChairUpcomingAppointmentsDto> {
    return this.countUpcoming.execute(id);
  }

  @Post(':id/deactivate')
  @HttpCode(200)
  @Roles(...CHAIR_WRITE_ROLES)
  @RolesDeniedMessage(CHAIR_WRITE_FORBIDDEN_MESSAGE)
  @ApiOkResponse({
    type: ChairDto,
    description:
      'Desactivado (no se borra): deja de ofrecerse para citas nuevas y de salir como columna; sus citas lo conservan.',
  })
  @ApiNotFoundResponse({ description: 'Sillón no encontrado en esta clínica' })
  @ApiForbiddenResponse({
    description: `${CHAIR_WRITE_FORBIDDEN_MESSAGE} (o sede no permitida)`,
  })
  deactivate(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: AuditableRequest,
  ): Promise<Chair> {
    return this.setChairActive.execute(id, false, this.audit(req));
  }

  @Post(':id/reactivate')
  @HttpCode(200)
  @Roles(...CHAIR_WRITE_ROLES)
  @RolesDeniedMessage(CHAIR_WRITE_FORBIDDEN_MESSAGE)
  @ApiOkResponse({ type: ChairDto })
  @ApiNotFoundResponse({ description: 'Sillón no encontrado en esta clínica' })
  @ApiForbiddenResponse({
    description: `${CHAIR_WRITE_FORBIDDEN_MESSAGE} (o sede no permitida)`,
  })
  reactivate(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: AuditableRequest,
  ): Promise<Chair> {
    return this.setChairActive.execute(id, true, this.audit(req));
  }
}
