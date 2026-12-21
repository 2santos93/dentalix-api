import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  AuditAction,
  AuditResourceType,
  ClinicRole,
  ExtraPermission,
} from '@prisma/client';
import {
  AUDIT_CANCELLATION_KINDS,
  AUDIT_CANCELLATION_REASONS,
  AUDIT_ORIGINS,
  AUDIT_RECALL_VIAS,
  MAX_AUDIT_CONFIG_TEXT,
  type AuditCancellation,
  type AuditOrigin,
  type AuditRecallVia,
} from '../../domain/audit-metadata';

// Forma de la respuesta de `GET /audit-events` (DX-009). Solo documenta el
// contrato en Swagger (de ahí sale el tipo del cliente web), no valida entrada.

export class AuditActorDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({
    type: String,
    nullable: true,
    description: '`null` si el usuario ya no es resoluble en esta clínica.',
  })
  fullName!: string | null;

  @ApiProperty({
    enum: ClinicRole,
    enumName: 'ClinicRole',
    nullable: true,
    description:
      'Rol con el que actuó (del token). `null` en un login fallido.',
  })
  role!: ClinicRole | null;
}

export class AuditPatientDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ example: 'Ana Gómez', description: 'Nombre y apellido' })
  fullName!: string;
}

export class AuditAppointmentSlotDto {
  @ApiProperty({ format: 'date-time' })
  start!: string;

  @ApiProperty({ format: 'date-time' })
  end!: string;

  @ApiProperty({ format: 'uuid' })
  providerId!: string;
}

export class AuditAppointmentMoveDto {
  @ApiProperty({ type: AuditAppointmentSlotDto })
  from!: AuditAppointmentSlotDto;

  @ApiProperty({ type: AuditAppointmentSlotDto })
  to!: AuditAppointmentSlotDto;

  @ApiPropertyOptional({
    enum: ['OPENING'],
    description:
      'DX-436-bis: `OPENING` = «Asignar» desde «Ocupar este hueco»; sin él, un reagendado.',
  })
  via?: 'OPENING';
}

export class AuditSearchDto {
  @ApiPropertyOptional({ example: 'LOT-AB12' })
  lot?: string;

  @ApiPropertyOptional({ example: '021.5310' })
  reference?: string;

  @ApiProperty({ example: 2 })
  rows!: number;
}

export class AuditStatusChangeDto {
  @ApiProperty({ example: 'CONFIRMED' })
  from!: string;

  @ApiProperty({ example: 'ARRIVED' })
  to!: string;
}

/** Un tramo del horario de un profesional en la auditoría (DX-233). */
export class AuditScheduleEntryDto {
  @ApiProperty({ format: 'uuid' })
  locationId!: string;

  @ApiPropertyOptional({
    minimum: 0,
    maximum: 6,
    description: 'Tramo semanal: 0 = domingo … 6 = sábado.',
  })
  weekday?: number;

  @ApiPropertyOptional({
    example: '2026-10-22',
    description: 'Excepción: fecha civil de la sede.',
  })
  date?: string;

  @ApiPropertyOptional({ minimum: 0, maximum: 1440 })
  startMinute?: number;

  @ApiPropertyOptional({ minimum: 0, maximum: 1440 })
  endMinute?: number;

  @ApiPropertyOptional({
    enum: [true],
    description: 'Excepción «no trabaja».',
  })
  off?: true;
}

export class AuditScheduleChangeDto {
  @ApiProperty({ type: [AuditScheduleEntryDto] })
  before!: AuditScheduleEntryDto[];

  @ApiProperty({ type: [AuditScheduleEntryDto] })
  after!: AuditScheduleEntryDto[];
}

export class AuditCurrencyTotalDto {
  @ApiProperty({ description: 'Código ISO 4217 de 3 letras.' })
  currency!: string;
  @ApiProperty({ description: 'Filas del archivo' }) rows!: number;
  @ApiProperty({ example: 1500000 }) amount!: number;
}

export class AuditImportBatchDto {
  @ApiProperty({ description: 'SHA-256 (hex) del archivo importado' })
  fileSha256!: string;
  @ApiPropertyOptional({ enum: ['SKIP', 'FILL_EMPTY'] })
  mode?: 'SKIP' | 'FILL_EMPTY';
  @ApiPropertyOptional() rows?: number;
  @ApiPropertyOptional() valid?: number;
  @ApiPropertyOptional() duplicates?: number;
  @ApiPropertyOptional() errors?: number;
  @ApiPropertyOptional() created?: number;
  @ApiPropertyOptional() updated?: number;
  @ApiPropertyOptional({
    description: 'DX-571: emparejados solos al importar un extracto del banco.',
  })
  matched?: number;
  @ApiPropertyOptional() undoneCreated?: number;
  @ApiPropertyOptional() undoneFilled?: number;
  @ApiPropertyOptional({
    description: 'DX-262: SHA-256 (hex) de la hoja de saldos',
  })
  balanceFileSha256?: string;
  @ApiPropertyOptional() balanceRows?: number;
  @ApiPropertyOptional() balanceErrors?: number;
  @ApiPropertyOptional() balancesCreated?: number;
  @ApiPropertyOptional({
    description:
      '«Añadir aunque ya tenga saldo migrado» marcado (DX-262, QA D1)',
  })
  balanceAddToExisting?: boolean;
  @ApiPropertyOptional({
    description:
      'Saldos no creados porque el paciente ya tenía uno vivo en esa moneda (DX-262, QA D1)',
  })
  balancesExisting?: number;
  @ApiPropertyOptional() balancesUndone?: number;
  @ApiPropertyOptional({
    type: [AuditCurrencyTotalDto],
    description:
      'DX-262: total por moneda de los saldos migrados del lote (agregado, sin convertir)',
  })
  balanceTotals?: AuditCurrencyTotalDto[];
  @ApiPropertyOptional({
    type: [AuditCurrencyTotalDto],
    description: 'DX-262: lo que retiró de verdad el deshacer, por moneda',
  })
  balanceUndoneTotals?: AuditCurrencyTotalDto[];
  @ApiPropertyOptional({
    description: 'DX-263: SHA-256 (hex) de la hoja de citas',
  })
  appointmentFileSha256?: string;
  @ApiPropertyOptional() appointmentRows?: number;
  @ApiPropertyOptional() appointmentErrors?: number;
  @ApiPropertyOptional() appointmentsPrepared?: number;
  @ApiPropertyOptional() appointmentsCreated?: number;
  @ApiPropertyOptional({
    description: 'DX-263: citas rechazadas al importar',
  })
  appointmentsFailed?: number;
  @ApiPropertyOptional() appointmentsUndone?: number;
  @ApiPropertyOptional({
    description:
      'DX-263: recordatorios automáticos de las citas del lote activados',
  })
  appointmentRemindersEnabled?: boolean;
}

/** Un lado de la atribución de un ítem realizado (DX-050). */
export class AuditAttributionSideDto {
  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  performedById!: string | null;

  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  locationId!: string | null;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  completedAt!: string | null;
}

export class AuditAttributionChangeDto {
  @ApiProperty({ type: AuditAttributionSideDto })
  before!: AuditAttributionSideDto;

  @ApiProperty({ type: AuditAttributionSideDto })
  after!: AuditAttributionSideDto;
}

/** DX-279: cancelación de una cita desde la agenda (solo códigos y números). */
export class AuditCancellationDto {
  @ApiProperty({
    enum: AUDIT_CANCELLATION_KINDS,
    enumName: 'AuditCancellationKind',
  })
  byKind!: AuditCancellation['byKind'];

  @ApiProperty({
    enum: AUDIT_CANCELLATION_REASONS,
    enumName: 'AuditCancellationReason',
    nullable: true,
  })
  reasonCode!: AuditCancellation['reasonCode'];

  @ApiProperty({ example: 300 })
  noticeMinutes!: number;

  @ApiProperty()
  lateCancellation!: boolean;
}

/** DX-562: las citas de una serie que tocó una operación. */
export class AuditAppointmentSeriesDto {
  @ApiProperty({ format: 'uuid' })
  seriesId!: string;

  @ApiProperty({ type: [String], format: 'uuid', maxItems: 26 })
  appointmentIds!: string[];

  @ApiPropertyOptional({
    type: [String],
    format: 'date-time',
    description:
      'Al crear o mover: el inicio de cada cita, en el orden de `appointmentIds`.',
  })
  dates?: string[];

  @ApiPropertyOptional({ minimum: 1, maximum: 12 })
  intervalWeeks?: number;
}

/** DX-563: el bloque familiar con el que se agendó una cita. */
export class AuditFamilyBlockDto {
  @ApiProperty({ format: 'uuid' })
  familyBlockId!: string;

  @ApiProperty({ minimum: 2, maximum: 6 })
  appointments!: number;
}

/** Un lado del cambio del nº de registro sanitario de una sede (DX-319). */
export class AuditHealthRegistrationSideDto {
  @ApiProperty({ type: String, nullable: true, maxLength: 64 })
  number!: string | null;

  @ApiProperty({ description: 'Si el nº sale en los documentos de la sede.' })
  shown!: boolean;
}

export class AuditHealthRegistrationChangeDto {
  @ApiProperty({ type: AuditHealthRegistrationSideDto })
  before!: AuditHealthRegistrationSideDto;

  @ApiProperty({ type: AuditHealthRegistrationSideDto })
  after!: AuditHealthRegistrationSideDto;
}

/** Un lado del cambio de accesos de un miembro (DX-359). */
export class AuditStaffAccessSideDto {
  @ApiPropertyOptional({ enum: ClinicRole, enumName: 'ClinicRole' })
  role?: ClinicRole;

  @ApiPropertyOptional({
    type: [String],
    format: 'uuid',
    nullable: true,
    description: 'Sedes permitidas; `null` = todas.',
  })
  locationIds?: string[] | null;

  @ApiPropertyOptional({ type: String, nullable: true, maxLength: 60 })
  professionalLicense?: string | null;

  @ApiPropertyOptional({ type: String, nullable: true, maxLength: 80 })
  professionalSpecialty?: string | null;

  @ApiPropertyOptional({
    enum: ExtraPermission,
    enumName: 'ExtraPermission',
    isArray: true,
    description: 'DX-090: permisos extra concedidos (PERMISSIONS_CHANGED).',
  })
  extraPermissions?: ExtraPermission[];
}

export class AuditStaffAccessChangeDto {
  @ApiPropertyOptional({ type: AuditStaffAccessSideDto })
  before?: AuditStaffAccessSideDto;

  @ApiPropertyOptional({ type: AuditStaffAccessSideDto })
  after?: AuditStaffAccessSideDto;
}

export class AuditExchangeRateDto {
  @ApiProperty({ description: 'ISO 4217, nunca USD.' })
  currency!: string;

  @ApiProperty({ format: 'date', example: '2026-10-29' })
  day!: string;

  @ApiProperty({
    example: '36.5',
    description: 'Unidades de la moneda por 1 USD, decimal en texto.',
  })
  rate!: string;
}

export class AuditExchangeRateBackupDto {
  @ApiProperty({
    format: 'date',
    example: '2026-10-28',
    description: 'Día civil de la tasa (el del abono en su sede).',
  })
  rateDate!: string;

  @ApiProperty({
    format: 'date',
    example: '2026-10-30',
    description:
      'Desde qué día rige la tasa manual de la clínica (posterior a rateDate).',
  })
  manualSince!: string;

  @ApiProperty({
    type: [String],
    description: 'Las monedas de la cotización (ISO 4217).',
  })
  currencies!: string[];
}

export class AuditAllocationLineDto {
  @ApiProperty({ format: 'uuid', description: 'El ítem del plan.' })
  itemId!: string;

  @ApiProperty({ example: 25.5, description: 'En la moneda del plan.' })
  amount!: number;
}

export class AuditAllocationDto {
  @ApiProperty({ description: 'ISO 4217: la moneda del plan.' })
  currency!: string;

  @ApiProperty({
    enum: ['MANUAL', 'AUTO'],
    description:
      'MANUAL: el ADMIN fijó la imputación a mano. AUTO: la devolvió al reparto automático.',
  })
  mode!: 'MANUAL' | 'AUTO';

  @ApiProperty({
    type: [AuditAllocationLineDto],
    description: 'Origen: las líneas de antes de guardar.',
  })
  before!: AuditAllocationLineDto[];

  @ApiProperty({
    type: [AuditAllocationLineDto],
    description: 'Destino: las líneas que quedaron (tras el reparto).',
  })
  after!: AuditAllocationLineDto[];
}

/** Valor de un campo de configuración (DX-360): texto de una línea, número, booleano, null o lista. */
const AUDIT_CONFIG_VALUE = {
  nullable: true,
  oneOf: [
    { type: 'string', maxLength: MAX_AUDIT_CONFIG_TEXT },
    { type: 'number' },
    { type: 'boolean' },
    {
      type: 'array',
      maxItems: 50,
      items: { oneOf: [{ type: 'string' }, { type: 'number' }] },
    },
  ],
};

/** Cambio de configuración de la clínica (DX-360). */
export class AuditConfigChangeDto {
  @ApiPropertyOptional({
    type: 'object',
    additionalProperties: AUDIT_CONFIG_VALUE,
    description: 'Valores antes del cambio (o del retiro).',
    example: { durationMinutes: 30 },
  })
  before?: Record<string, unknown>;

  @ApiPropertyOptional({
    type: 'object',
    additionalProperties: AUDIT_CONFIG_VALUE,
    description: 'Valores después del cambio (o del alta).',
    example: { durationMinutes: 45 },
  })
  after?: Record<string, unknown>;
}

/** Cambio del plazo de conservación de la historia clínica (DX-330). */
export class AuditPeriodDto {
  @ApiProperty({
    example: '2026-10-01',
    description: 'Primer día (AAAA-MM-DD), inclusive.',
  })
  from!: string;

  @ApiProperty({
    example: '2026-10-31',
    description: 'Último día (AAAA-MM-DD), inclusive.',
  })
  to!: string;
}

export class AuditRetentionTermChangeDto {
  @ApiProperty({
    enum: ['UP', 'DOWN'],
    description: 'Dirección según el plazo vigente.',
  })
  direction!: 'UP' | 'DOWN';

  @ApiProperty({
    type: 'integer',
    minimum: 0,
    description:
      'Pacientes que conservan una fecha posterior a la del plazo nuevo; 0 en una subida.',
  })
  protectedPatients!: number;

  @ApiProperty({
    type: 'integer',
    minimum: 0,
    description: 'Plazo vigente antes del cambio, en años.',
  })
  effectiveBefore!: number;

  @ApiProperty({
    type: 'integer',
    minimum: 0,
    description: 'Plazo vigente después del cambio, en años.',
  })
  effectiveAfter!: number;

  @ApiProperty({
    description: 'Una bajada que corrige una subida de hace menos de 24 horas.',
  })
  withinCorrectionWindow!: boolean;
}

export class AuditMetadataDto {
  @ApiPropertyOptional({
    type: [String],
    description: 'UPDATE: nombres de los campos enviados (nunca sus valores).',
  })
  changedFields?: string[];

  @ApiPropertyOptional({
    type: 'object',
    additionalProperties: { type: 'string' },
    description: 'Parámetros de la ruta (ids).',
  })
  params?: Record<string, string>;

  @ApiPropertyOptional({ example: 'INVALID_CREDENTIALS' })
  reason?: string;

  @ApiPropertyOptional({
    type: AuditAppointmentMoveDto,
    description:
      'DX-121: cita movida — hora y profesional antes y después (nunca datos del paciente).',
  })
  move?: AuditAppointmentMoveDto;

  @ApiPropertyOptional({
    type: AuditStatusChangeDto,
    description:
      'DX-200: paso del flujo en la clínica (`reason` PATIENT_FLOW o ARRIVAL_UNDONE): estado de la cita antes y después.',
  })
  status?: AuditStatusChangeDto;

  @ApiPropertyOptional({
    enum: AUDIT_ORIGINS,
    enumName: 'AuditOrigin',
    description:
      'DX-128: de dónde salió un cambio de canal, opt-in o baja de recordatorios (en persona, enlace, mensaje del paciente o anotado por el personal). DX-361: en la confirmación de cita por enlace, STAFF = recepción generó o reenvió el enlace; LINK = el paciente respondió desde él.',
  })
  origin?: AuditOrigin;

  @ApiPropertyOptional({
    type: AuditSearchDto,
    description:
      'DX-191: búsqueda de implantes por lote/REF — lo buscado y cuántas filas salieron.',
  })
  search?: AuditSearchDto;

  @ApiPropertyOptional({
    type: AuditStatusChangeDto,
    description:
      'DX-215: estado antes y después (p. ej. un compromiso de pago cumplido que vuelve a abierto al anular su abono). Solo códigos.',
  })
  statusChange?: AuditStatusChangeDto;

  @ApiPropertyOptional({
    type: AuditScheduleChangeDto,
    description:
      'DX-233: horario de un profesional antes y después (semanal o una excepción por fecha): sedes, días, fechas y minutos.',
  })
  scheduleChange?: AuditScheduleChangeDto;

  @ApiPropertyOptional({
    type: AuditImportBatchDto,
    description:
      'DX-107: lote de importación de pacientes — hash del archivo, modo de duplicados y totales (solo números).',
  })
  importBatch?: AuditImportBatchDto;

  @ApiPropertyOptional({
    type: AuditAttributionChangeDto,
    description:
      'DX-050: quién realizó un ítem del plan, en qué sede y cuándo, antes y después (`reason` PLAN_ITEM_ATTRIBUTION_CORRECTED o PLAN_ITEM_DONE_REVERTED). Solo ids e instantes.',
  })
  attribution?: AuditAttributionChangeDto;

  @ApiPropertyOptional({
    type: AuditCancellationDto,
    description:
      'DX-279: cita cancelada desde la agenda, en su único evento (`reason` APPOINTMENT_CANCELLED; PATIENT_FLOW si estaba en la clínica; COMPLETED_EXIT si estaba completada): quién, código del motivo, minutos de aviso y si fue tardía. Nunca el texto libre del motivo.',
  })
  cancellation?: AuditCancellationDto;

  @ApiPropertyOptional({
    type: AuditAppointmentSeriesDto,
    description:
      'DX-562: serie de citas en UN evento (`reason` APPOINTMENT_SERIES_CREATED, APPOINTMENT_SERIES_CANCELLED o APPOINTMENT_SERIES_MOVED; `resourceId` = la primera cita tocada): la serie, sus citas y, al crear o mover, sus inicios. Al cancelar, `cancellation` es la de la primera cita cancelada (la de menos aviso).',
  })
  appointmentSeries?: AuditAppointmentSeriesDto;

  @ApiPropertyOptional({
    type: AuditFamilyBlockDto,
    description:
      'DX-563: cita agendada con las de su familia (`reason` APPOINTMENT_FAMILY_BLOCK_CREATED, o APPOINTMENT_FAMILY_BLOCK_JOINED en la cita que ya existía): el bloque y cuántas citas. Un evento por cita y paciente; sin datos de los demás.',
  })
  familyBlock?: AuditFamilyBlockDto;

  @ApiPropertyOptional({
    type: AuditHealthRegistrationChangeDto,
    description:
      'DX-319: nº de registro sanitario de una sede y si sale en los documentos, antes y después (dato público de la sede, nunca de un paciente).',
  })
  healthRegistration?: AuditHealthRegistrationChangeDto;

  @ApiPropertyOptional({
    type: AuditStaffAccessChangeDto,
    description:
      'DX-359: accesos de un miembro antes y después (rol, sedes, nº de registro profesional, especialidad): solo lo que cambió, o un lado en un alta (invitación, aceptación, registro). Nunca el nombre, el email ni nada de la contraseña.',
  })
  staffAccess?: AuditStaffAccessChangeDto;

  @ApiPropertyOptional({
    type: AuditExchangeRateBackupDto,
    description:
      'DX-402: el barrido congeló en un abono (`reason` EXCHANGE_RATE_BACKUP, `origin` JOB, sin usuario) la tasa manual de un día anterior a «manual desde», como tasa de respaldo de un día sin tasa del proveedor. Solo días y monedas; ni importes ni la tasa.',
  })
  exchangeRateBackup?: AuditExchangeRateBackupDto;

  @ApiPropertyOptional({
    type: AuditExchangeRateDto,
    description:
      'DX-381: alta de una tasa de cambio manual (`resourceId` = la tasa): moneda, día y tasa. Nada del autor ni de los abonos.',
  })
  exchangeRate?: AuditExchangeRateDto;

  @ApiPropertyOptional({
    type: AuditAllocationDto,
    description:
      'DX-051/DX-399: un ADMIN reasignó la imputación de un abono (`resourceId` = el abono, `reason` PAYMENT_REALLOCATED): modo, moneda del plan y las líneas (ítem e importe) de antes y de después. Nada del paciente.',
  })
  allocation?: AuditAllocationDto;

  @ApiPropertyOptional({
    type: AuditConfigChangeDto,
    description:
      'DX-360: configuración de la clínica (sedes, horario, recordatorios, dominios, política de datos, tipos de cita, pagadores, plantillas, inventario): los campos que cambiaron con su antes y después, o un lado en un alta o un retiro. El texto libre o largo (cuerpo de una plantilla, notas, motivo) solo figura en `changedFields`; nunca secretos (token de un dominio) ni datos de pacientes.',
  })
  configChange?: AuditConfigChangeDto;

  @ApiPropertyOptional({
    type: AuditRetentionTermChangeDto,
    description:
      'DX-330: cambio del plazo de conservación de la historia clínica (`reason` CLINICAL_RECORD_RETENTION_SETTINGS): dirección, pacientes protegidos, plazos vigentes y si corrigió una subida reciente. Solo códigos y enteros.',
  })
  retentionTermChange?: AuditRetentionTermChangeDto;

  @ApiPropertyOptional({
    type: AuditPeriodDto,
    description:
      'DX-401: el período (días civiles, ambos inclusive) del resumen de recibos del paciente que se vio, imprimió o envió. Solo las dos fechas.',
  })
  period?: AuditPeriodDto;

  @ApiPropertyOptional({
    enum: AUDIT_RECALL_VIAS,
    enumName: 'AuditRecallVia',
    description:
      'DX-015-bis: por dónde se creó o cambió un recall (`PATIENT_RECALL`) fuera del PUT de la ficha: DEFAULT = «Programar recall» con el intervalo por defecto del tipo; CLINICAL_ENTRY = el intervalo fijado al registrar la evolución.',
  })
  via?: AuditRecallVia;
}

export class AuditEventDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ format: 'date-time' })
  occurredAt!: Date;

  @ApiProperty({ enum: AuditAction, enumName: 'AuditAction' })
  action!: AuditAction;

  @ApiProperty({ enum: AuditResourceType, enumName: 'AuditResourceType' })
  resourceType!: AuditResourceType;

  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  resourceId!: string | null;

  @ApiProperty({
    type: String,
    format: 'uuid',
    nullable: true,
    description: 'Sede activa de la petición; `null` = vista consolidada.',
  })
  locationId!: string | null;

  @ApiProperty({
    example: 'UTC',
    description:
      'Zona IANA de la sede del evento (o de la sede principal): la hora se ' +
      'muestra en ella.',
  })
  timeZone!: string;

  @ApiProperty({ type: AuditActorDto, nullable: true })
  actor!: AuditActorDto | null;

  @ApiProperty({ type: AuditPatientDto, nullable: true })
  patient!: AuditPatientDto | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'X-Request-Id de la petición: la enlaza con su línea de log.',
  })
  requestId!: string | null;

  @ApiProperty({ type: String, nullable: true })
  ip!: string | null;

  @ApiProperty({ type: String, nullable: true })
  userAgent!: string | null;

  @ApiProperty({ type: AuditMetadataDto })
  metadata!: AuditMetadataDto;
}

export class AuditEventsPageDto {
  @ApiProperty({ type: [AuditEventDto] })
  items!: AuditEventDto[];

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Cursor de la página siguiente; `null` en la última.',
  })
  nextCursor!: string | null;

  @ApiProperty({
    example: 'UTC',
    description:
      'Zona de la sede activa (o de la principal), para interpretar los ' +
      'días de los filtros.',
  })
  timeZone!: string;

  @ApiProperty({
    type: AuditPatientDto,
    nullable: true,
    description:
      'DX-095: el paciente del filtro `patientId` con su nombre (aunque la ' +
      'página no traiga eventos); `null` sin ese filtro o si no es de la ' +
      'clínica.',
  })
  patient!: AuditPatientDto | null;
}
