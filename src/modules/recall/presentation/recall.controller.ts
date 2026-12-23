import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  Req,
  Res,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiConflictResponse,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiHeader,
  ApiNoContentResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiTags,
  ApiUnprocessableEntityResponse,
} from '@nestjs/swagger';
import { ClinicRole, RecallKind } from '@prisma/client';
import type { Response } from 'express';
import { RateLimit } from '../../../shared/security/rate-limit.decorator';
import { RECALL_LIST_FORBIDDEN_MESSAGE } from '../domain/recall-access';
import { JwtAuthGuard } from '../../auth/presentation/guards/jwt-auth.guard';
import { RolesGuard } from '../../auth/presentation/guards/roles.guard';
import {
  Roles,
  RolesDeniedMessage,
} from '../../auth/presentation/guards/roles.decorator';
import {
  APPOINTMENT_ROLES,
  PATIENT_ROLES,
  RECALL_DEFAULT_ROLES,
  RECALL_INTERVAL_ROLES,
  RECALL_LIST_ROLES,
  RECALL_TYPE_WRITE_ROLES,
} from '../../auth/presentation/guards/clinic-role-sets';
import { TenantContextInterceptor } from '../../../shared/tenancy/tenant-context.interceptor';
import { TenantContextService } from '../../../shared/tenancy/tenant-context.service';
import {
  auditRequestContext,
  requireAuditRequestContext,
  type AuditableRequest,
} from '../../audit/presentation/audit-request-context';
import {
  CreateRecallTypeUseCase,
  RetireRecallTypeUseCase,
  SetRecallTypeTriggersUseCase,
  UpdateRecallTypeUseCase,
} from '../application/use-cases/recall-types.use-cases';
import { RECALL_APPOINTMENT_TYPE_INVALID_MESSAGE } from '../domain/recall-type-rules';
import { Audit } from '../../audit/presentation/audit.decorator';
import {
  ClearPhoneReviewUseCase,
  CreateDefaultRecallUseCase,
  CreateRecallContactUseCase,
  CreateRecallContactsBatchUseCase,
  GetPatientRecallsUseCase,
  ListRecallSettingsUseCase,
  RECALL_SETTINGS_LOCATION_NOT_FOUND_MESSAGE,
  UpdateRecallSettingsUseCase,
  ListDueRecallsUseCase,
  ListRecallTypesUseCase,
  ListUnconfiguredRecallsUseCase,
  SetPatientRecallUseCase,
} from '../application/use-cases/recall.use-cases';
import type {
  LocationRecallSettingsView,
  PatientRecalls,
  RecallContactView,
  RecallDuePage,
  RecallTypeView,
  RecallUnconfiguredPage,
  SetPatientRecallResult,
} from '../domain/recall.entity';
import {
  CreateDefaultRecallDto,
  CreateRecallContactDto,
  CreateRecallContactsBatchDto,
  LocationRecallSettingsDto,
  RecallPhoneReviewClearedDto,
  RecallContactsBatchDto,
  UpdateRecallSettingsDto,
  CreateRecallTypeDto,
  PatientRecallsDto,
  RecallContactDto,
  RecallDueCountDto,
  RecallDueCountQueryDto,
  RecallDuePageDto,
  RecallDueQueryDto,
  RecallTypeDto,
  RecallUnconfiguredPageDto,
  RecallUnconfiguredQueryDto,
  SetPatientRecallDto,
  SetPatientRecallResultDto,
  SetRecallTypeTriggersDto,
  UpdateRecallTypeDto,
} from './dto/recall.dto';
import type { TenantAuthenticatedHttpRequest } from '../../../shared/auth/authenticated-request';

export { RECALL_LIST_FORBIDDEN_MESSAGE };
export const RECALL_INTERVAL_FORBIDDEN_MESSAGE =
  'Solo el personal clínico fija o pausa el recall de un paciente.';
export const RECALL_DEFAULT_FORBIDDEN_MESSAGE =
  'Tu rol no programa recalls de pacientes.';
export const RECALL_TYPE_WRITE_FORBIDDEN_MESSAGE =
  'Solo administración gestiona los tipos de recall de la clínica.';

export const RECALL_SETTINGS_FORBIDDEN_MESSAGE =
  'Solo un administrador puede ver y cambiar los intentos de recall de las sedes.';
export const PHONE_REVIEW_FORBIDDEN_MESSAGE =
  'Tu rol no corrige los datos de contacto del paciente.';

const LOCATION_HEADER = {
  name: 'X-Location-Id',
  required: false,
  description:
    'Sede activa: los pacientes cuya sede (la de su última cita atendida o, sin ella, la del recall) es esta; sin ella, las sedes permitidas (vista consolidada)',
};

/**
 * Lista de llamada de recall (DX-015). ADMIN y RECEPTION (403 en español para
 * el resto). Sin PATCH ni DELETE de contactos A PROPÓSITO: son append-only
 * (también en la BD). La auditoría lleva quién y qué, nunca la nota.
 */
@ApiTags('recall')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@UseInterceptors(TenantContextInterceptor)
@Roles(...RECALL_LIST_ROLES)
@RolesDeniedMessage(RECALL_LIST_FORBIDDEN_MESSAGE)
@Controller('recall')
export class RecallController {
  constructor(
    private readonly listDue: ListDueRecallsUseCase,
    private readonly listUnconfigured: ListUnconfiguredRecallsUseCase,
    private readonly createContact: CreateRecallContactUseCase,
    private readonly createBatch: CreateRecallContactsBatchUseCase,
    private readonly tenantContext: TenantContextService,
  ) {}

  // Como la de vencidos: muchos pacientes con teléfonos; el evento no lleva
  // paciente y el `reason` la distingue.
  @Audit({
    action: 'VIEW',
    resource: 'PATIENT_RECALL',
    reason: 'RECALL_UNCONFIGURED',
  })
  @Get('unconfigured')
  @ApiOperation({
    summary: 'Sin recall configurado: atendidos sin recall ni cita',
    description:
      'DX-015-bis (D17): pacientes vivos con al menos una cita atendida en los últimos 24 meses (antes de «hoy» en su sede), sin ningún recall activo de un tipo vivo y sin cita futura agendada o confirmada ni una en curso. La sede del paciente es la de su última cita atendida. Orden: la última visita más reciente primero, después el apellido.',
  })
  @ApiHeader(LOCATION_HEADER)
  @ApiOkResponse({ type: RecallUnconfiguredPageDto })
  @ApiBadRequestResponse({
    description: 'page, pageSize o locationId inválidos',
  })
  @ApiForbiddenResponse({
    description: `${RECALL_LIST_FORBIDDEN_MESSAGE} O 403 LOCATION_NOT_ALLOWED: locationId de una sede no permitida.`,
  })
  unconfigured(
    @Query() query: RecallUnconfiguredQueryDto,
  ): Promise<RecallUnconfiguredPage> {
    return this.listUnconfigured.execute({
      locationId: query.locationId,
      page: query.page,
      pageSize: query.pageSize,
    });
  }

  // Lista de muchos pacientes con teléfonos: el evento no lleva paciente,
  // pero queda quién la consultó (mismo criterio que pending-follow-up).
  @Audit({ action: 'VIEW', resource: 'PATIENT_RECALL' })
  @Get('due')
  @ApiOperation({
    summary: 'Lista de llamada: pacientes con el control vencido y sin cita',
    description:
      'Recalls activos vencidos (o que vencen en ≤ withinDays) cuyo paciente no tiene cita futura agendada o confirmada ni una en curso, en cualquier sede; sin pausa vigente ni paciente archivado. Vencimiento (guardado) = MAX(último control fijado a mano, último procedimiento disparador del tipo realizado) + intervalo; una cita atendida sin ese procedimiento ya no lo mueve (DX-015-bis). Ordenada por días de vencido. DX-465: por defecto sin los contactados que siguen ocultos (tras un intento, los días de la sede del paciente desde el día del intento, o hasta «Llamar luego»; tras «Rechaza», hasta el vencimiento siguiente) ni los de intentos agotados (intentos del ciclo ≥ tope de la sede); `includeContacted` y `exhausted` los muestran. DX-391: `pendingNotice` trae solo los que tienen un aviso automático por enviar a mano (wa.me). Cada fila con sus intentos, el último, hasta cuándo está oculta y si el teléfono está por revisar.',
  })
  @ApiHeader(LOCATION_HEADER)
  @ApiOkResponse({ type: RecallDuePageDto })
  @ApiForbiddenResponse({ description: RECALL_LIST_FORBIDDEN_MESSAGE })
  list(@Query() query: RecallDueQueryDto): Promise<RecallDuePage> {
    return this.listDue.execute({
      kind: query.kind,
      recallTypeId: query.recallTypeId,
      withinDays: query.withinDays,
      sort: query.sort,
      page: query.page,
      pageSize: query.pageSize,
      includeContacted: query.includeContacted,
      exhausted: query.exhausted,
      pendingNotice: query.pendingNotice,
    });
  }

  // «Mi día» y el menú: solo el número, sin pacientes ni teléfonos, así que no
  // lleva @Audit (mismo criterio que GET /closing-queue/count).
  @Get('due/count')
  @ApiOperation({ summary: 'Cuántos pacientes hay por llamar (recall)' })
  @ApiHeader(LOCATION_HEADER)
  @ApiOkResponse({ type: RecallDueCountDto })
  @ApiForbiddenResponse({ description: RECALL_LIST_FORBIDDEN_MESSAGE })
  async count(
    @Query() query: RecallDueCountQueryDto,
  ): Promise<RecallDueCountDto> {
    const page = await this.listDue.execute({
      kind: query.kind,
      recallTypeId: query.recallTypeId,
      withinDays: query.withinDays,
      includeContacted: query.includeContacted,
      exhausted: query.exhausted,
      pendingNotice: query.pendingNotice,
      page: 1,
      pageSize: 1,
    });
    return { total: page.total };
  }

  @Audit({
    action: 'CREATE',
    resource: 'RECALL_CONTACT',
    resourceId: { response: 'id' },
    patient: { response: 'patientId' },
  })
  @Post(':recallId/contacts')
  @ApiOperation({
    summary: 'Registrar un contacto de recall (append-only)',
    description:
      'Canal, desenlace y una nota corta (≤ 280, sin datos clínicos). «Agendó» (BOOKED) exige la cita creada, del mismo paciente. No se edita ni se borra: una corrección es otro contacto. DX-465: es el intento y deja el estado del ciclo en la misma transacción: cuenta (salvo «Rechaza» y «Agendó», que lo cierran), oculta al paciente los días de su sede (o hasta `callbackOn` con «Llamar luego»; tras «Rechaza», hasta el vencimiento siguiente) y «Número equivocado» marca su teléfono para revisar. Un «Agendó» de una cita que ya lo tiene en este recall (lo registra el servidor al crear la cita) responde 200 con el existente, sin otra alta ni otro evento.',
  })
  @ApiHeader({
    name: 'X-Location-Id',
    required: false,
    description:
      'No decide nada: se autoriza y se sella con la sede del paciente (la de la lista), no con la activa.',
  })
  @ApiCreatedResponse({ type: RecallContactDto })
  @ApiOkResponse({
    type: RecallContactDto,
    description:
      'DX-465: «Agendó» de una cita que ya lo tenía en este recall: el existente',
  })
  @ApiBadRequestResponse({
    description:
      'Canal o desenlace inválidos, nota de más de 280, BOOKED sin cita o cita de otro paciente; `callbackOn` con otro desenlace que CALL_BACK, no válida, anterior a hoy o a más de 90 días (en la sede del paciente)',
  })
  @ApiForbiddenResponse({
    description: `${RECALL_LIST_FORBIDDEN_MESSAGE} O 403 LOCATION_NOT_ALLOWED: el paciente es de una sede no permitida.`,
  })
  @ApiNotFoundResponse({ description: 'Recall de otra clínica o inexistente' })
  @ApiConflictResponse({
    description:
      'LOCATION_TIMEZONE_REQUIRED: con `callbackOn`, la sede del paciente no tiene zona horaria',
  })
  async contact(
    @Param('recallId', ParseUUIDPipe) recallId: string,
    @Body() dto: CreateRecallContactDto,
    @Req() req: TenantAuthenticatedHttpRequest,
    @Res({ passthrough: true }) res: Response,
  ): Promise<RecallContactView> {
    const { contact, replayed } = await this.createContact.execute(
      recallId,
      {
        channel: dto.channel,
        outcome: dto.outcome,
        note: dto.note,
        appointmentId: dto.appointmentId,
        callbackOn: dto.callbackOn,
      },
      req.user.sub,
    );
    if (replayed) {
      req.skipAudit = true;
      res.status(200);
    }
    return contact;
  }

  // Auditado en la transacción: un CREATE RECALL_CONTACT por contacto (con su
  // paciente y sin la nota, como el suelto), reason RECALL_CONTACT_BATCH.
  @Post('contacts/batch')
  @RateLimit('recall-batch')
  @ApiOperation({
    summary: 'Registrar el mismo intento para varios pacientes de la lista',
    description: `DX-465 (D5): de 1 a 50 recalls distintos con el mismo canal, desenlace, nota y (con CALL_BACK, obligatoria) \`callbackOn\`. Sin BOOKED. Todo o nada en UNA transacción: mismos permisos y sede que el registro suelto, por recall. Cada contacto deja su estado del ciclo como el suelto y su evento de auditoría.`,
  })
  @ApiCreatedResponse({ type: RecallContactsBatchDto })
  @ApiBadRequestResponse({
    description:
      'Lista vacía, de más de 50 o con un recall repetido; BOOKED; CALL_BACK sin `callbackOn` o `callbackOn` con otro desenlace, no válida, anterior a hoy o a más de 90 días en la sede de algún paciente; nota de más de 280',
  })
  @ApiForbiddenResponse({
    description: `${RECALL_LIST_FORBIDDEN_MESSAGE} O 403 LOCATION_NOT_ALLOWED: algún paciente es de una sede no permitida (no se registra ninguno).`,
  })
  @ApiNotFoundResponse({
    description:
      'Algún recall no existe en esta clínica (`recallIds` con los que faltan); no se registra ninguno',
  })
  @ApiConflictResponse({
    description:
      'LOCATION_TIMEZONE_REQUIRED: con `callbackOn`, la sede de algún paciente no tiene zona horaria',
  })
  async batch(
    @Body() dto: CreateRecallContactsBatchDto,
    @Req() req: TenantAuthenticatedHttpRequest,
  ): Promise<RecallContactsBatchDto> {
    const contacts = await this.createBatch.execute(
      {
        recallIds: dto.items.map((i) => i.recallId),
        channel: dto.channel,
        outcome: dto.outcome,
        note: dto.note,
        callbackOn: dto.callbackOn,
      },
      req.user.sub,
      requireAuditRequestContext(req, this.tenantContext),
    );
    return { contacts };
  }
}

/**
 * DX-465 (D2) · Ajustes › Recall: días de ocultación tras un intento y tope
 * de intentos, por sede. Solo ADMIN, para leer y para escribir (molde de
 * DX-561). La lista ya trae el tope de cada fila: recepción no necesita leer
 * esto.
 */
@ApiTags('recall')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@UseInterceptors(TenantContextInterceptor)
@Roles(ClinicRole.ADMIN)
@RolesDeniedMessage(RECALL_SETTINGS_FORBIDDEN_MESSAGE)
@Controller('recall-settings')
export class RecallSettingsController {
  constructor(
    private readonly list: ListRecallSettingsUseCase,
    private readonly update: UpdateRecallSettingsUseCase,
    private readonly tenantContext: TenantContextService,
  ) {}

  @Get()
  @ApiOperation({
    summary: 'Intentos de recall de cada sede',
    description:
      'Una fila por sede viva. Sin configurar: 7 días de ocultación y 3 intentos.',
  })
  @ApiOkResponse({ type: [LocationRecallSettingsDto] })
  @ApiForbiddenResponse({ description: RECALL_SETTINGS_FORBIDDEN_MESSAGE })
  findAll(): Promise<LocationRecallSettingsView[]> {
    return this.list.execute();
  }

  // Auditado en la transacción (UPDATE CLINIC_SETTINGS, reason
  // RECALL_SETTINGS_UPDATED) con el antes y el después; sin evento si nada
  // cambia.
  @Put(':locationId')
  @ApiOperation({
    summary: 'Reemplaza los intentos de recall de una sede',
    description:
      'Días de ocultación (1–90), tope de intentos (1–10) y, si se envía, la meta del embudo de recall (1–100 %; null la quita). Se aplican al instante en la lista (se evalúan al leer). Queda en la auditoría (RECALL_SETTINGS_UPDATED) con el antes y el después, en esa sede; guardar lo mismo no deja evento.',
  })
  @ApiOkResponse({ type: LocationRecallSettingsDto })
  @ApiBadRequestResponse({
    description:
      'Días de 1 a 90, tope de 1 a 10 o meta de 1 a 100 (mensaje en español); identificador de sede no válido',
  })
  @ApiForbiddenResponse({ description: RECALL_SETTINGS_FORBIDDEN_MESSAGE })
  @ApiNotFoundResponse({
    description: RECALL_SETTINGS_LOCATION_NOT_FOUND_MESSAGE,
  })
  replace(
    @Param(
      'locationId',
      new ParseUUIDPipe({
        exceptionFactory: () =>
          new BadRequestException('El identificador de la sede no es válido.'),
      }),
    )
    locationId: string,
    @Body() dto: UpdateRecallSettingsDto,
    @Req() req: AuditableRequest,
  ): Promise<LocationRecallSettingsView> {
    return this.update.execute(
      locationId,
      {
        hideDays: dto.hideDays,
        maxAttempts: dto.maxAttempts,
        bookingGoalPercent: dto.bookingGoalPercent,
      },
      requireAuditRequestContext(req, this.tenantContext),
    );
  }
}

/**
 * DX-465 (D4) · «Ya está corregido»: quita la marca de teléfono por revisar
 * que dejó un «Número equivocado». Los cuatro roles que editan al paciente.
 */
@ApiTags('recall')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@UseInterceptors(TenantContextInterceptor)
@Roles(...PATIENT_ROLES)
@RolesDeniedMessage(PHONE_REVIEW_FORBIDDEN_MESSAGE)
@Controller('patients/:id/phone-review')
export class PatientPhoneReviewController {
  constructor(
    private readonly clear: ClearPhoneReviewUseCase,
    private readonly tenantContext: TenantContextService,
  ) {}

  // Auditado en la transacción (UPDATE PATIENT, reason PHONE_REVIEW_CLEARED)
  // solo si había marca.
  @Post('clear')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Quitar la marca de teléfono por revisar',
    description:
      'DX-465: sin cambiar el número (p. ej. se confirmó que es correcto). Cambiar el teléfono la quita sola. Idempotente: sin marca, `cleared: false` y sin evento.',
  })
  @ApiOkResponse({ type: RecallPhoneReviewClearedDto })
  @ApiForbiddenResponse({ description: PHONE_REVIEW_FORBIDDEN_MESSAGE })
  @ApiNotFoundResponse({
    description: 'Paciente de otra clínica o inexistente',
  })
  clearReview(
    @Param('id', ParseUUIDPipe) patientId: string,
    @Req() req: AuditableRequest,
  ): Promise<RecallPhoneReviewClearedDto> {
    return this.clear.execute(
      patientId,
      requireAuditRequestContext(req, this.tenantContext),
    );
  }
}

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * `:kind` de la ruta: la clave del enum en mayúsculas o minúsculas
 * (compatibilidad, DX-015) o, desde DX-015-bis, el id de un tipo de la clínica.
 */
function parseTypeRef(
  value: string,
): { systemKey: RecallKind } | { id: string } {
  if (UUID_PATTERN.test(value)) return { id: value.toLowerCase() };
  const kind = value.toUpperCase();
  if (kind === RecallKind.HYGIENE || kind === RecallKind.CHECKUP) {
    return { systemKey: kind };
  }
  throw new BadRequestException(
    'El tipo de recall debe ser HYGIENE, CHECKUP o el id de un tipo de la clínica.',
  );
}

/**
 * DX-015-bis: los tipos de recall de la clínica (Higiene, Control,
 * Mantenimiento periodontal y los que añada en Ajustes). Lectura para los
 * cuatro roles que ven la ficha; sin datos de pacientes, así que sin @Audit.
 * Porción 2 (D11–D14): crear, editar, retirar y fijar los disparadores, solo
 * ADMIN (como los tipos de cita); cada escritura deja su evento RECALL_TYPE
 * desde el repositorio, en la transacción del cambio.
 */
@ApiTags('recall')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@UseInterceptors(TenantContextInterceptor)
@Controller('recall-types')
export class RecallTypesController {
  constructor(
    private readonly listTypes: ListRecallTypesUseCase,
    private readonly createType: CreateRecallTypeUseCase,
    private readonly updateType: UpdateRecallTypeUseCase,
    private readonly retireType: RetireRecallTypeUseCase,
    private readonly setTriggers: SetRecallTypeTriggersUseCase,
    private readonly tenantContext: TenantContextService,
  ) {}

  @Roles(...APPOINTMENT_ROLES)
  @Get()
  @ApiOperation({
    summary: 'Tipos de recall de la clínica',
    description:
      'Vivos (activos o no), por su orden: nombre, intervalo por defecto, activo, orden, clave de compatibilidad (HYGIENE/CHECKUP), grupo de exclusión y los procedimientos del catálogo cuyo DONE mueve su reloj (con su código y su nombre).',
  })
  @ApiOkResponse({ type: [RecallTypeDto] })
  list(): Promise<RecallTypeView[]> {
    return this.listTypes.execute();
  }

  @Post()
  @Roles(...RECALL_TYPE_WRITE_ROLES)
  @RolesDeniedMessage(RECALL_TYPE_WRITE_FORBIDDEN_MESSAGE)
  @ApiOperation({
    summary: 'Crear un tipo de recall',
    description:
      'Nombre 1–60 (único entre los vivos sin distinguir mayúsculas), intervalo por defecto 1–36 meses, activo, orden (por defecto, el último), grupo de exclusión y tipo de cita al agendar opcionales. Sin disparadores: se fijan con PUT /recall-types/:id/triggers.',
  })
  @ApiCreatedResponse({ type: RecallTypeDto })
  @ApiBadRequestResponse({
    description: 'Nombre vacío o largo, intervalo, orden o grupo inválidos',
  })
  @ApiConflictResponse({ description: 'Ya existe un tipo con ese nombre' })
  @ApiUnprocessableEntityResponse({
    description: RECALL_APPOINTMENT_TYPE_INVALID_MESSAGE,
  })
  @ApiForbiddenResponse({ description: RECALL_TYPE_WRITE_FORBIDDEN_MESSAGE })
  create(
    @Body() dto: CreateRecallTypeDto,
    @Req() req: AuditableRequest,
  ): Promise<RecallTypeView> {
    return this.createType.execute(
      {
        name: dto.name,
        defaultIntervalMonths: dto.defaultIntervalMonths,
        active: dto.active,
        sortOrder: dto.sortOrder,
        exclusionGroup: dto.exclusionGroup,
        appointmentTypeId: dto.appointmentTypeId,
      },
      this.audit(req),
    );
  }

  @Patch(':id')
  @Roles(...RECALL_TYPE_WRITE_ROLES)
  @RolesDeniedMessage(RECALL_TYPE_WRITE_FORBIDDEN_MESSAGE)
  @ApiOperation({
    summary: 'Editar un tipo de recall',
    description:
      'Cualquier campo. Cambiar el intervalo por defecto NO cambia los recalls que ya existen: solo los que se creen después. Desactivarlo deja de crear recalls por procedimiento; los que hay siguen. Cambiar el grupo de exclusión no desactiva nada por sí solo: se aplica en el siguiente DONE o PUT del paciente. El tipo de cita al agendar tiene que ser uno vivo y activo de la clínica (null lo quita).',
  })
  @ApiOkResponse({ type: RecallTypeDto })
  @ApiBadRequestResponse({ description: 'Campo inválido' })
  @ApiNotFoundResponse({ description: 'Tipo no encontrado en esta clínica' })
  @ApiConflictResponse({ description: 'Ya existe un tipo con ese nombre' })
  @ApiUnprocessableEntityResponse({
    description: RECALL_APPOINTMENT_TYPE_INVALID_MESSAGE,
  })
  @ApiForbiddenResponse({ description: RECALL_TYPE_WRITE_FORBIDDEN_MESSAGE })
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateRecallTypeDto,
    @Req() req: AuditableRequest,
  ): Promise<RecallTypeView> {
    return this.updateType.execute(
      id,
      {
        name: dto.name,
        defaultIntervalMonths: dto.defaultIntervalMonths,
        active: dto.active,
        sortOrder: dto.sortOrder,
        exclusionGroup: dto.exclusionGroup,
        appointmentTypeId: dto.appointmentTypeId,
      },
      this.audit(req),
    );
  }

  @Delete(':id')
  @HttpCode(204)
  @Roles(...RECALL_TYPE_WRITE_ROLES)
  @RolesDeniedMessage(RECALL_TYPE_WRITE_FORBIDDEN_MESSAGE)
  @ApiOperation({
    summary: 'Retirar un tipo de recall (borrado lógico)',
    description:
      'Sus recalls se conservan pero dejan de salir en la lista y en la ficha. Higiene y Control (con clave del enum) no se retiran: se desactivan (409).',
  })
  @ApiNoContentResponse({ description: 'Retirado' })
  @ApiNotFoundResponse({ description: 'Tipo no encontrado en esta clínica' })
  @ApiConflictResponse({
    description: 'Es un tipo del sistema (Higiene, Control): solo se desactiva',
  })
  @ApiForbiddenResponse({ description: RECALL_TYPE_WRITE_FORBIDDEN_MESSAGE })
  async remove(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: AuditableRequest,
  ): Promise<void> {
    await this.retireType.execute(id, this.audit(req));
  }

  @Put(':id/triggers')
  @Roles(...RECALL_TYPE_WRITE_ROLES)
  @RolesDeniedMessage(RECALL_TYPE_WRITE_FORBIDDEN_MESSAGE)
  @ApiOperation({
    summary: 'Fijar los procedimientos que disparan un tipo',
    description:
      'Reemplaza el conjunto. Solo procedimientos vivos del catálogo de la clínica (o los que el tipo ya tenía); uno puede disparar varios tipos.',
  })
  @ApiOkResponse({ type: RecallTypeDto })
  @ApiBadRequestResponse({ description: 'Lista inválida o de más de 50' })
  @ApiNotFoundResponse({ description: 'Tipo no encontrado en esta clínica' })
  @ApiUnprocessableEntityResponse({
    description:
      'Algún id no es un procedimiento vivo del catálogo de esta clínica',
  })
  @ApiForbiddenResponse({ description: RECALL_TYPE_WRITE_FORBIDDEN_MESSAGE })
  triggers(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SetRecallTypeTriggersDto,
    @Req() req: AuditableRequest,
  ): Promise<RecallTypeView> {
    return this.setTriggers.execute(id, dto.catalogItemIds, this.audit(req));
  }

  /** Quién escribe, para el evento que el repositorio guarda (D14). */
  private audit(req: AuditableRequest) {
    return requireAuditRequestContext(req, this.tenantContext);
  }
}

/**
 * Recall en la ficha del paciente (DX-015): leerlo (los cuatro roles, sin
 * datos clínicos) y fijarlo o pausarlo (CLINICAL_ROLES, con audit_event).
 */
@ApiTags('recall')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@UseInterceptors(TenantContextInterceptor)
@Controller('patients/:id/recalls')
export class PatientRecallsController {
  constructor(
    private readonly getRecalls: GetPatientRecallsUseCase,
    private readonly setRecall: SetPatientRecallUseCase,
    private readonly createDefault: CreateDefaultRecallUseCase,
    private readonly tenantContext: TenantContextService,
  ) {}

  // Sin @Audit: el evento del alta (PATIENT_RECALL/UPDATE, `via: 'DEFAULT'`)
  // y los de la exclusión van en la transacción del repositorio.
  @Roles(...RECALL_DEFAULT_ROLES)
  @RolesDeniedMessage(RECALL_DEFAULT_FORBIDDEN_MESSAGE)
  @Post('default')
  @ApiOperation({
    summary: 'Programar el recall de un tipo con su intervalo por defecto',
    description:
      'DX-015-bis (D15): solo crea. Intervalo = el por defecto del tipo (Ajustes › Recall). Base: con `appointmentId` (la cita que se despide en la salida), el día civil de esa cita en la zona de su sede (y esa sede); sin él, el de la última cita atendida del paciente; sin ninguna, hoy en la sede activa. `source` MANUAL. D9: si el tipo tiene grupo de exclusión, desactiva los demás recalls activos del paciente de ese grupo (`recallUpdates`). También recepción; elegir otro intervalo, editarlo o reactivarlo es el PUT clínico.',
  })
  @ApiHeader({
    name: 'X-Location-Id',
    required: false,
    description:
      'Sede activa: solo cuenta si el paciente no tiene ninguna cita atendida (sede y «hoy» del recall).',
  })
  @ApiCreatedResponse({ type: SetPatientRecallResultDto })
  @ApiBadRequestResponse({ description: 'recallTypeId inválido' })
  @ApiForbiddenResponse({ description: RECALL_DEFAULT_FORBIDDEN_MESSAGE })
  @ApiNotFoundResponse({
    description: 'Paciente de otra clínica o inexistente',
  })
  @ApiConflictResponse({
    description:
      'El paciente ya tiene un recall de ese tipo (también uno inactivo); o la sede de su última cita no tiene zona horaria (LOCATION_TIMEZONE_REQUIRED)',
  })
  @ApiUnprocessableEntityResponse({
    description:
      'Tipo de recall inexistente en esta clínica, retirado o desactivado; o `appointmentId` que no es una cita viva de este paciente en llegada, en sillón, lista para la salida o atendida',
  })
  createDefaultRecall(
    @Param('id', ParseUUIDPipe) patientId: string,
    @Body() dto: CreateDefaultRecallDto,
    @Req() req: TenantAuthenticatedHttpRequest,
  ): Promise<SetPatientRecallResult> {
    return this.createDefault.execute(
      patientId,
      dto.recallTypeId,
      req.user.sub,
      // DX-360: detrás del RolesGuard siempre hay sesión de clínica; sin
      // ella es un error de programación, nunca un alta sin auditar.
      requireAuditRequestContext(req, this.tenantContext),
      dto.appointmentId,
    );
  }

  @Roles(...APPOINTMENT_ROLES)
  @Audit({
    action: 'VIEW',
    resource: 'PATIENT_RECALL',
    patient: { param: 'id' },
  })
  @Get()
  @ApiOperation({
    summary: 'Recalls del paciente y su historial de contactos',
    description:
      'Cada recall (uno por tipo) con su vencimiento y estado: DUE, UPCOMING, SCHEDULED (ya tiene cita), PAUSED o INACTIVE.',
  })
  @ApiOkResponse({ type: PatientRecallsDto })
  @ApiNotFoundResponse({
    description: 'Paciente de otra clínica o inexistente',
  })
  list(@Param('id', ParseUUIDPipe) patientId: string): Promise<PatientRecalls> {
    return this.getRecalls.execute(patientId);
  }

  @Roles(...RECALL_INTERVAL_ROLES)
  @RolesDeniedMessage(RECALL_INTERVAL_FORBIDDEN_MESSAGE)
  @Audit({
    action: 'UPDATE',
    resource: 'PATIENT_RECALL',
    patient: { param: 'id' },
  })
  @Put(':kind')
  @ApiOperation({
    summary: 'Fijar (o cambiar, pausar, retirar) el recall de un tipo',
    description:
      '«Control cada 6 meses»: intervalo (1–36 meses), día del último control (por defecto hoy en la sede), pausa hasta un día con motivo, o `active: false` para retirarlo. Un recall por paciente y tipo. DX-015-bis: lo fijado queda como `manualDoneAt`; la base es el máximo con el último procedimiento disparador realizado. D9: dar de alta o reactivar el recall de un tipo con grupo de exclusión desactiva los demás recalls activos del paciente de ese grupo (`recallUpdates`).',
  })
  @ApiParam({
    name: 'kind',
    type: String,
    description:
      'HYGIENE o CHECKUP (compatibilidad) o el id de un tipo de la clínica (GET /recall-types)',
  })
  @ApiHeader({
    name: 'X-Location-Id',
    required: false,
    description: 'Sede activa: la del recall nuevo y la de «hoy».',
  })
  @ApiOkResponse({ type: SetPatientRecallResultDto })
  @ApiBadRequestResponse({
    description: 'Intervalo, fechas o motivo inválidos',
  })
  @ApiForbiddenResponse({ description: RECALL_INTERVAL_FORBIDDEN_MESSAGE })
  @ApiNotFoundResponse({
    description:
      'Paciente de otra clínica o inexistente; tipo de recall que no existe en esta clínica',
  })
  set(
    @Param('id', ParseUUIDPipe) patientId: string,
    @Param('kind') kind: string,
    @Body() dto: SetPatientRecallDto,
    @Req() req: TenantAuthenticatedHttpRequest,
  ): Promise<SetPatientRecallResult> {
    return this.setRecall.execute(
      patientId,
      parseTypeRef(kind),
      {
        intervalMonths: dto.intervalMonths,
        lastDoneAt: dto.lastDoneAt,
        active: dto.active,
        disabledUntil: dto.disabledUntil,
        disabledReason: dto.disabledReason,
      },
      req.user.sub,
      // D14: la desactivación por exclusión se audita en la transacción.
      auditRequestContext(req, this.tenantContext),
    );
  }
}
