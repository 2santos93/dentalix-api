import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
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
  ApiOperation,
  ApiParam,
  ApiTags,
} from '@nestjs/swagger';
import { JwtAuthGuard } from '../../../shared/auth/jwt-auth.guard';
import { RolesGuard } from '../../../shared/auth/roles.guard';
import { Roles } from '../../../shared/auth/roles.decorator';
import { STAFF_TASK_ROLES } from '../../../shared/auth/clinic-role-sets';
import { Audit } from '../../audit/presentation/audit.decorator';
import { requireAuditRequestContext } from '../../audit/presentation/audit-request-context';
import { TenantContextInterceptor } from '../../../shared/tenancy/tenant-context.interceptor';
import { TenantContextService } from '../../../shared/tenancy/tenant-context.service';
import type { TenantAuthenticatedHttpRequest } from '../../../shared/auth/authenticated-request';
import {
  StaffTasksUseCases,
  type StaffTaskDetail,
  type StaffTaskList,
  type StaffTaskView,
} from '../application/staff-tasks.use-cases';
import { STAFF_TASK_MESSAGES } from '../domain/staff-task-rules';
import type {
  StaffTaskAssigneeOption,
  StaffTaskCount,
  StaffTaskNoteRow,
} from '../domain/staff-task-repository.port';
import {
  AddStaffTaskNoteDto,
  CreateStaffTaskDto,
  StaffTaskAppointmentFlagsDto,
  StaffTaskAssigneeDto,
  StaffTaskCountDto,
  StaffTaskDetailDto,
  StaffTaskDto,
  StaffTaskFlagsQueryDto,
  StaffTaskListDto,
  StaffTaskListQueryDto,
  StaffTaskNoteDto,
  StaffTaskScopeQueryDto,
  UpdateStaffTaskDto,
} from './dto/staff-tasks.dto';
import { CurrentUser } from '../../../shared/auth/current-user.decorator';
import type { TenantJwtPayload } from '../../../shared/crypto/token.service';

const SCOPE =
  'Solo las sedes del usuario (DX-089: la pedida, la de la cabecera o las permitidas) y, si la tarea es de un paciente, con el paciente vivo (la regla de la ficha).';
const LOCATION_FORBIDDEN = 'Sede fuera de las del usuario';

/**
 * «Tareas» (DX-201): encargos internos entre el personal dentro de
 * «Pendientes». Los cuatro roles las crean, las ven, las anotan y las cierran;
 * cada escritura queda en la auditoría (sin el título ni las notas).
 */
@ApiTags('tasks')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@UseInterceptors(TenantContextInterceptor)
@Roles(...STAFF_TASK_ROLES)
@Controller('tasks')
export class StaffTasksController {
  constructor(
    private readonly tasks: StaffTasksUseCases,
    private readonly tenantContext: TenantContextService,
  ) {}

  // Lleva títulos y nombres de pacientes: queda auditada (VIEW).
  @Audit({ action: 'VIEW', resource: 'STAFF_TASK', reason: 'STAFF_TASK_LIST' })
  @Get()
  @ApiOperation({
    summary: 'Bandeja de tareas',
    description:
      `Mías (\`mine\`), todas de la sede o completadas (\`status=DONE\`), con filtros por responsable, vencimiento, paciente y cita. ${SCOPE} ` +
      'Abiertas: primero lo vencido y lo que antes vence (sin fecha al final), la prioridad alta antes; completadas: la última cerrada primero. ' +
      'Deja un `audit_event` VIEW STAFF_TASK (STAFF_TASK_LIST).',
  })
  @ApiOkResponse({ type: StaffTaskListDto })
  @ApiBadRequestResponse({ description: 'Filtros o paginación inválidos' })
  @ApiForbiddenResponse({ description: LOCATION_FORBIDDEN })
  list(
    @Query() dto: StaffTaskListQueryDto,
    @CurrentUser() user: TenantJwtPayload,
  ): Promise<StaffTaskList> {
    return this.tasks.list(dto, { userId: user.sub, role: user.role });
  }

  @Get('count')
  @ApiOperation({
    summary: 'Contador de la cabecera: mis tareas abiertas',
    description: `Abiertas asignadas a mí o a mi rol y, de ellas, las vencidas. Solo números (sin auditoría). ${SCOPE}`,
  })
  @ApiOkResponse({ type: StaffTaskCountDto })
  @ApiForbiddenResponse({ description: LOCATION_FORBIDDEN })
  count(
    @Query() dto: StaffTaskScopeQueryDto,
    @CurrentUser() user: TenantJwtPayload,
  ): Promise<StaffTaskCount> {
    return this.tasks.countMine(dto, {
      userId: user.sub,
      role: user.role,
    });
  }

  @Get('appointment-flags')
  @ApiOperation({
    summary: 'Citas con tareas abiertas (icono de la agenda)',
    description: `Citas cuyo inicio cae en [from, to) (como mucho 45 días) con al menos una tarea abierta, y cuántas. Solo ids y números (sin auditoría). ${SCOPE}`,
  })
  @ApiOkResponse({ type: StaffTaskAppointmentFlagsDto })
  @ApiBadRequestResponse({ description: 'Rango inválido' })
  @ApiForbiddenResponse({ description: LOCATION_FORBIDDEN })
  appointmentFlags(
    @Query() dto: StaffTaskFlagsQueryDto,
  ): Promise<{ items: { appointmentId: string; open: number }[] }> {
    return this.tasks.appointmentFlags({
      from: new Date(dto.from),
      to: new Date(dto.to),
      locationId: dto.locationId,
    });
  }

  @Get('assignees')
  @ApiOperation({
    summary: 'Responsables posibles',
    description:
      'Miembros activos de la clínica que pueden trabajar en la sede (la pedida o la de la cabecera; sin ninguna, todos), por nombre.',
  })
  @ApiOkResponse({ type: [StaffTaskAssigneeDto] })
  @ApiForbiddenResponse({ description: LOCATION_FORBIDDEN })
  assignees(
    @Query() dto: StaffTaskScopeQueryDto,
  ): Promise<StaffTaskAssigneeOption[]> {
    return this.tasks.assignees(dto);
  }

  @Post()
  @ApiOperation({
    summary: 'Nueva tarea',
    description:
      'Título, responsable (persona o rol), sede, vencimiento y prioridad; paciente o cita opcionales (la cita fija el paciente y la sede). ' +
      'Nace abierta. Deja un `audit_event` CREATE STAFF_TASK (STAFF_TASK_CREATED, sin el título).',
  })
  @ApiCreatedResponse({ type: StaffTaskDto })
  @ApiBadRequestResponse({
    description:
      'Título vacío o largo, sin responsable o con los dos, responsable no válido o fecha inválida',
  })
  @ApiForbiddenResponse({ description: LOCATION_FORBIDDEN })
  @ApiNotFoundResponse({ description: 'Paciente o cita no encontrados' })
  create(
    @Body() dto: CreateStaffTaskDto,
    @Req() req: TenantAuthenticatedHttpRequest,
  ): Promise<StaffTaskView> {
    return this.tasks.create(
      dto,
      { userId: req.user.sub, role: req.user.role },
      requireAuditRequestContext(req, this.tenantContext),
    );
  }

  @Audit({
    action: 'VIEW',
    resource: 'STAFF_TASK',
    resourceId: { param: 'id' },
    patient: { response: 'patientId' },
    reason: 'STAFF_TASK_VIEWED',
  })
  @Get(':id')
  @ApiOperation({
    summary: 'Detalle de una tarea con su hilo de notas',
    description: `${SCOPE} Deja un \`audit_event\` VIEW STAFF_TASK (STAFF_TASK_VIEWED).`,
  })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiOkResponse({ type: StaffTaskDetailDto })
  @ApiForbiddenResponse({ description: LOCATION_FORBIDDEN })
  @ApiNotFoundResponse({ description: STAFF_TASK_MESSAGES.notFound })
  get(@Param('id', ParseUUIDPipe) id: string): Promise<StaffTaskDetail> {
    return this.tasks.get(id);
  }

  @Patch(':id')
  @ApiOperation({
    summary: 'Editar una tarea abierta',
    description:
      'Título, responsable, vencimiento o prioridad. Cerrada: 409 (se reabre antes). Deja un `audit_event` UPDATE STAFF_TASK (STAFF_TASK_UPDATED, con los nombres de los campos).',
  })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiOkResponse({ type: StaffTaskDto })
  @ApiBadRequestResponse({
    description: 'Nada que cambiar o valores inválidos',
  })
  @ApiForbiddenResponse({ description: LOCATION_FORBIDDEN })
  @ApiNotFoundResponse({ description: STAFF_TASK_MESSAGES.notFound })
  @ApiConflictResponse({ description: STAFF_TASK_MESSAGES.closed })
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateStaffTaskDto,
    @Req() req: TenantAuthenticatedHttpRequest,
  ): Promise<StaffTaskView> {
    return this.tasks.update(
      id,
      dto,
      requireAuditRequestContext(req, this.tenantContext),
    );
  }

  @Post(':id/notes')
  @ApiOperation({
    summary: 'Añadir una nota al hilo',
    description:
      'Las notas no se editan ni se borran. Abierta o cerrada. Deja un `audit_event` UPDATE STAFF_TASK (STAFF_TASK_NOTE_ADDED, sin el texto).',
  })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiCreatedResponse({ type: StaffTaskNoteDto })
  @ApiBadRequestResponse({
    description: 'Nota vacía o de más de 1000 caracteres',
  })
  @ApiForbiddenResponse({ description: LOCATION_FORBIDDEN })
  @ApiNotFoundResponse({ description: STAFF_TASK_MESSAGES.notFound })
  @ApiConflictResponse({ description: STAFF_TASK_MESSAGES.suppressed })
  addNote(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AddStaffTaskNoteDto,
    @Req() req: TenantAuthenticatedHttpRequest,
  ): Promise<StaffTaskNoteRow> {
    return this.tasks.addNote(
      id,
      dto.body,
      requireAuditRequestContext(req, this.tenantContext),
    );
  }

  @Post(':id/done')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Cerrar una tarea',
    description:
      'Queda quién (la sesión) y cuándo (la hora de la BD). Deja un `audit_event` UPDATE STAFF_TASK (STAFF_TASK_DONE, OPEN → DONE).',
  })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiOkResponse({ type: StaffTaskDto })
  @ApiForbiddenResponse({ description: LOCATION_FORBIDDEN })
  @ApiNotFoundResponse({ description: STAFF_TASK_MESSAGES.notFound })
  @ApiConflictResponse({ description: STAFF_TASK_MESSAGES.alreadyDone })
  done(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: TenantAuthenticatedHttpRequest,
  ): Promise<StaffTaskView> {
    return this.tasks.setStatus(
      id,
      'DONE',
      requireAuditRequestContext(req, this.tenantContext),
    );
  }

  @Post(':id/reopen')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Reabrir una tarea cerrada',
    description:
      'Borra el cierre. Deja un `audit_event` UPDATE STAFF_TASK (STAFF_TASK_REOPENED, DONE → OPEN).',
  })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiOkResponse({ type: StaffTaskDto })
  @ApiForbiddenResponse({ description: LOCATION_FORBIDDEN })
  @ApiNotFoundResponse({ description: STAFF_TASK_MESSAGES.notFound })
  @ApiConflictResponse({ description: STAFF_TASK_MESSAGES.alreadyOpen })
  reopen(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: TenantAuthenticatedHttpRequest,
  ): Promise<StaffTaskView> {
    return this.tasks.setStatus(
      id,
      'OPEN',
      requireAuditRequestContext(req, this.tenantContext),
    );
  }
}
