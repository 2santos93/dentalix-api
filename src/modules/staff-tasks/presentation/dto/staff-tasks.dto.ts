import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { ClinicRole } from '@prisma/client';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsISO8601,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  Min,
  ValidateIf,
} from 'class-validator';
import { TextMaxLength } from '../../../../shared/validation/input-limits';
import {
  STAFF_TASK_DEFAULT_PAGE_SIZE,
  STAFF_TASK_MAX_PAGE_SIZE,
} from '../../application/staff-tasks.use-cases';
import {
  STAFF_TASK_DUE_FILTERS,
  STAFF_TASK_NOTE_MAX,
  STAFF_TASK_PRIORITIES,
  STAFF_TASK_STATUSES,
  STAFF_TASK_TITLE_MAX,
  type StaffTaskDueFilter,
  type StaffTaskPriorityCode,
  type StaffTaskStatusCode,
} from '../../domain/staff-task-rules';

const CLINIC_ROLES = Object.values(ClinicRole);
const NOT_CLINICAL =
  'Es un encargo interno, no historia clínica: sin diagnósticos ni datos de salud.';
const DAY = /^\d{4}-\d{2}-\d{2}$/;

// ---------------------------------------------------------------------------
// Entradas
// ---------------------------------------------------------------------------

export class CreateStaffTaskDto {
  @ApiProperty({ maxLength: STAFF_TASK_TITLE_MAX, description: NOT_CLINICAL })
  @IsString({ message: 'Escribe qué hay que hacer.' })
  @TextMaxLength(STAFF_TASK_TITLE_MAX)
  title!: string;

  @ApiPropertyOptional({
    type: String,
    format: 'uuid',
    nullable: true,
    description:
      'Responsable: un miembro activo de la clínica con acceso a la sede. Exactamente uno de `assigneeUserId` y `assigneeRole`.',
  })
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsUUID('all', { message: 'assigneeUserId debe ser un UUID.' })
  assigneeUserId?: string | null;

  @ApiPropertyOptional({
    enum: CLINIC_ROLES,
    enumName: 'ClinicRole',
    nullable: true,
    description:
      'Responsable: un rol de la sede (cualquiera con ese rol la ve como suya).',
  })
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsIn(CLINIC_ROLES, { message: 'El rol no es válido.' })
  assigneeRole?: ClinicRole | null;

  @ApiPropertyOptional({
    type: String,
    nullable: true,
    example: '2027-02-20',
    description: 'Vencimiento: día civil (AAAA-MM-DD) en la zona de la sede.',
  })
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsString()
  @Matches(DAY, { message: 'El vencimiento debe ser una fecha (AAAA-MM-DD).' })
  dueOn?: string | null;

  @ApiPropertyOptional({
    enum: STAFF_TASK_PRIORITIES,
    enumName: 'StaffTaskPriority',
    description: 'Sin ella, NORMAL.',
  })
  @IsOptional()
  @IsIn(STAFF_TASK_PRIORITIES, { message: 'La prioridad no es válida.' })
  priority?: StaffTaskPriorityCode;

  @ApiPropertyOptional({
    format: 'uuid',
    description:
      'Sede (403 si no es de las del usuario). Con cita, la de la cita. Sin ella, la sede activa o la primera permitida.',
  })
  @IsOptional()
  @IsUUID('all', { message: 'locationId debe ser un UUID.' })
  locationId?: string;

  @ApiPropertyOptional({
    type: String,
    format: 'uuid',
    nullable: true,
    description: 'Paciente (vivo, de la clínica). Con cita, el de la cita.',
  })
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsUUID('all', { message: 'patientId debe ser un UUID.' })
  patientId?: string | null;

  @ApiPropertyOptional({
    type: String,
    format: 'uuid',
    nullable: true,
    description: 'Cita de la que sale la tarea (fija paciente y sede).',
  })
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsUUID('all', { message: 'appointmentId debe ser un UUID.' })
  appointmentId?: string | null;
}

export class UpdateStaffTaskDto {
  @ApiPropertyOptional({
    maxLength: STAFF_TASK_TITLE_MAX,
    description: NOT_CLINICAL,
  })
  @IsOptional()
  @IsString({ message: 'Escribe qué hay que hacer.' })
  @TextMaxLength(STAFF_TASK_TITLE_MAX)
  title?: string;

  @ApiPropertyOptional({
    type: String,
    format: 'uuid',
    nullable: true,
    description:
      'Cambiar el responsable: manda `assigneeUserId` o `assigneeRole` (el otro, null o ausente).',
  })
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsUUID('all', { message: 'assigneeUserId debe ser un UUID.' })
  assigneeUserId?: string | null;

  @ApiPropertyOptional({
    enum: CLINIC_ROLES,
    enumName: 'ClinicRole',
    nullable: true,
  })
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsIn(CLINIC_ROLES, { message: 'El rol no es válido.' })
  assigneeRole?: ClinicRole | null;

  @ApiPropertyOptional({
    type: String,
    nullable: true,
    example: '2027-02-20',
    description: 'AAAA-MM-DD; null quita el vencimiento.',
  })
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsString()
  @Matches(DAY, { message: 'El vencimiento debe ser una fecha (AAAA-MM-DD).' })
  dueOn?: string | null;

  @ApiPropertyOptional({
    enum: STAFF_TASK_PRIORITIES,
    enumName: 'StaffTaskPriority',
  })
  @IsOptional()
  @IsIn(STAFF_TASK_PRIORITIES, { message: 'La prioridad no es válida.' })
  priority?: StaffTaskPriorityCode;
}

export class AddStaffTaskNoteDto {
  @ApiProperty({ maxLength: STAFF_TASK_NOTE_MAX, description: NOT_CLINICAL })
  @IsString({ message: 'Escribe la nota.' })
  @TextMaxLength(STAFF_TASK_NOTE_MAX)
  body!: string;
}

export class StaffTaskScopeQueryDto {
  @ApiPropertyOptional({
    format: 'uuid',
    description:
      'Solo esta sede (403 si no es de las del usuario). Sin ella, la sede activa (X-Location-Id) o todas las que ve el usuario.',
  })
  @IsOptional()
  @IsUUID('all', { message: 'locationId debe ser un UUID.' })
  locationId?: string;
}

export class StaffTaskListQueryDto extends StaffTaskScopeQueryDto {
  @ApiPropertyOptional({
    type: Boolean,
    description: '«Mías»: asignadas a mí o a mi rol (sin persona).',
  })
  @IsOptional()
  @Transform(({ value }) => value === true || value === 'true' || value === '1')
  @IsBoolean()
  mine?: boolean;

  @ApiPropertyOptional({
    enum: STAFF_TASK_STATUSES,
    enumName: 'StaffTaskStatus',
    default: 'OPEN',
  })
  @IsOptional()
  @IsIn(STAFF_TASK_STATUSES, { message: 'El estado no es válido.' })
  status?: StaffTaskStatusCode;

  @ApiPropertyOptional({
    enum: STAFF_TASK_DUE_FILTERS,
    enumName: 'StaffTaskDueFilter',
    description:
      'Vencidas, de hoy, próximas o sin vencimiento, en el día de la sede de cada tarea.',
  })
  @IsOptional()
  @IsIn(STAFF_TASK_DUE_FILTERS, {
    message: 'El filtro de vencimiento no es válido.',
  })
  due?: StaffTaskDueFilter;

  @ApiPropertyOptional({
    format: 'uuid',
    description: 'Responsable (persona).',
  })
  @IsOptional()
  @IsUUID('all', { message: 'assigneeUserId debe ser un UUID.' })
  assigneeUserId?: string;

  @ApiPropertyOptional({ enum: CLINIC_ROLES, enumName: 'ClinicRole' })
  @IsOptional()
  @IsIn(CLINIC_ROLES, { message: 'El rol no es válido.' })
  assigneeRole?: ClinicRole;

  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID('all', { message: 'patientId debe ser un UUID.' })
  patientId?: string;

  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID('all', { message: 'appointmentId debe ser un UUID.' })
  appointmentId?: string;

  @ApiPropertyOptional({ minimum: 1, default: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'La página debe ser un número entero' })
  @Min(1, { message: 'La página empieza en 1' })
  page?: number;

  @ApiPropertyOptional({
    minimum: 1,
    maximum: STAFF_TASK_MAX_PAGE_SIZE,
    default: STAFF_TASK_DEFAULT_PAGE_SIZE,
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'El tamaño de página debe ser un número entero' })
  @Min(1, {
    message: `El tamaño de página va de 1 a ${STAFF_TASK_MAX_PAGE_SIZE}`,
  })
  @Max(STAFF_TASK_MAX_PAGE_SIZE, {
    message: `El tamaño de página va de 1 a ${STAFF_TASK_MAX_PAGE_SIZE}`,
  })
  pageSize?: number;
}

export class StaffTaskFlagsQueryDto extends StaffTaskScopeQueryDto {
  @ApiProperty({
    format: 'date-time',
    description: 'Inicio de la cita desde (incluido).',
  })
  @IsISO8601({ strict: true }, { message: 'from debe ser una fecha ISO.' })
  from!: string;

  @ApiProperty({
    format: 'date-time',
    description: 'Inicio de la cita hasta (excluido).',
  })
  @IsISO8601({ strict: true }, { message: 'to debe ser una fecha ISO.' })
  to!: string;
}

// ---------------------------------------------------------------------------
// Salidas
// ---------------------------------------------------------------------------

export class StaffTaskDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ format: 'uuid' }) locationId!: string;
  @ApiProperty() locationName!: string;
  @ApiProperty() title!: string;
  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  assigneeUserId!: string | null;
  @ApiProperty({ type: String, nullable: true }) assigneeName!: string | null;
  @ApiProperty({ enum: CLINIC_ROLES, enumName: 'ClinicRole', nullable: true })
  assigneeRole!: ClinicRole | null;
  @ApiProperty({ type: String, nullable: true, description: 'AAAA-MM-DD.' })
  dueOn!: string | null;
  @ApiProperty({
    enum: ['none', 'overdue', 'today', 'upcoming'],
    enumName: 'StaffTaskDueState',
    description: 'Respecto al día de hoy en la sede de la tarea.',
  })
  dueState!: 'none' | 'overdue' | 'today' | 'upcoming';
  @ApiProperty({ enum: STAFF_TASK_PRIORITIES, enumName: 'StaffTaskPriority' })
  priority!: StaffTaskPriorityCode;
  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  patientId!: string | null;
  @ApiProperty({ type: String, nullable: true }) patientName!: string | null;
  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  appointmentId!: string | null;
  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  appointmentStart!: string | null;
  @ApiProperty({ enum: STAFF_TASK_STATUSES, enumName: 'StaffTaskStatus' })
  status!: StaffTaskStatusCode;
  @ApiProperty({
    type: String,
    format: 'uuid',
    nullable: true,
    description:
      'null = sin autor: la abrió la encuesta de satisfacción (detractor, DX-171) o el asistente de WhatsApp (DX-575).',
  })
  createdById!: string | null;
  @ApiProperty({ type: String, nullable: true }) createdByName!: string | null;
  @ApiProperty({
    enum: ['STAFF', 'SATISFACTION_SURVEY', 'WHATSAPP_ASSISTANT'],
    enumName: 'StaffTaskOrigin',
    description:
      'STAFF = la creó alguien de la clínica; SATISFACTION_SURVEY = un paciente puntuó de 0 a 6 (DX-171); WHATSAPP_ASSISTANT = el asistente pasó la conversación a recepción (DX-575).',
  })
  origin!: 'STAFF' | 'SATISFACTION_SURVEY' | 'WHATSAPP_ASSISTANT';
  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'DX-575: número de WhatsApp (E.164) al que contestar; solo en las del asistente.',
  })
  contactPhone!: string | null;
  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'DX-575: lo que escribió esa persona, una línea por mensaje (hasta 500 caracteres).',
  })
  contactMessage!: string | null;
  @ApiProperty({ format: 'date-time' }) createdAt!: string;
  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  doneAt!: string | null;
  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  doneById!: string | null;
  @ApiProperty({ type: String, nullable: true }) doneByName!: string | null;
  @ApiProperty({
    description:
      'Retirada por la supresión de datos del paciente: sin título ni notas, ya no cambia.',
  })
  suppressed!: boolean;
  @ApiProperty() notesCount!: number;
}

export class StaffTaskNoteDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty() body!: string;
  @ApiProperty({ format: 'uuid' }) authorId!: string;
  @ApiProperty({ type: String, nullable: true }) authorName!: string | null;
  @ApiProperty({ format: 'date-time' }) createdAt!: string;
}

export class StaffTaskDetailDto extends StaffTaskDto {
  @ApiProperty({
    type: [StaffTaskNoteDto],
    description: 'En orden: la primera arriba.',
  })
  notes!: StaffTaskNoteDto[];
}

export class StaffTaskListDto {
  @ApiProperty({ type: [StaffTaskDto] }) items!: StaffTaskDto[];
  @ApiProperty() total!: number;
  @ApiProperty() page!: number;
  @ApiProperty() pageSize!: number;
}

export class StaffTaskCountDto {
  @ApiProperty({ description: 'Abiertas asignadas a mí o a mi rol.' })
  open!: number;
  @ApiProperty({ description: 'De ellas, vencidas (antes de hoy en su sede).' })
  overdue!: number;
}

export class StaffTaskAssigneeDto {
  @ApiProperty({ format: 'uuid' }) userId!: string;
  @ApiProperty() fullName!: string;
  @ApiProperty({ enum: CLINIC_ROLES, enumName: 'ClinicRole' })
  role!: ClinicRole;
}

export class StaffTaskAppointmentFlagDto {
  @ApiProperty({ format: 'uuid' }) appointmentId!: string;
  @ApiProperty({ description: 'Tareas abiertas de la cita.' }) open!: number;
}

export class StaffTaskAppointmentFlagsDto {
  @ApiProperty({ type: [StaffTaskAppointmentFlagDto] })
  items!: StaffTaskAppointmentFlagDto[];
}
