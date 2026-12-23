import { ApiProperty, ApiPropertyOptional, PartialType } from '@nestjs/swagger';
import {
  RecallContactChannel,
  RecallContactOutcome,
  RecallKind,
  RecallSource,
} from '@prisma/client';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsEnum,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  ValidateNested,
  Max,
  MaxLength,
  Min,
  ValidateIf,
} from 'class-validator';
import {
  INPUT_CODE_MAX,
  TextMaxLength,
} from '../../../../shared/validation/input-limits';
import {
  RECALL_APPOINTMENT_TYPE_ID_MESSAGE,
  RECALL_EXCLUSION_GROUP,
  RECALL_EXCLUSION_GROUP_MESSAGE,
  RECALL_TYPE_INTERVAL_MESSAGE,
  RECALL_TYPE_NAME_MAX,
  RECALL_TYPE_NAME_TOO_LONG_MESSAGE,
  RECALL_TYPE_SORT_MAX,
  RECALL_TYPE_SORT_MESSAGE,
  RECALL_TYPE_SORT_MIN,
  RECALL_TYPE_TRIGGERS_MAX,
  RECALL_TYPE_TRIGGERS_MAX_MESSAGE,
} from '../../domain/recall-type-rules';
import {
  RECALL_DEFAULT_PAGE_SIZE,
  RECALL_DISABLED_REASON_MAX,
  RECALL_MAX_PAGE_SIZE,
  RECALL_NOTE_MAX,
  type RecallAttemptOutcome,
  type RecallDueSort,
} from '../../domain/recall.entity';
import {
  RECALL_INTERVAL_MAX,
  RECALL_INTERVAL_MIN,
  RECALL_WITHIN_DAYS_MAX,
} from '../../domain/recall-rules';
import {
  RECALL_BATCH_MAX,
  RECALL_CALLBACK_MAX_DAYS,
  RECALL_HIDE_DAYS_DEFAULT,
  RECALL_HIDE_DAYS_MAX,
  RECALL_HIDE_DAYS_MIN,
  RECALL_MAX_ATTEMPTS_DEFAULT,
  RECALL_MAX_ATTEMPTS_MAX,
  RECALL_MAX_ATTEMPTS_MIN,
  RECALL_SETTINGS_HIDE_DAYS_MESSAGE,
  RECALL_BOOKING_GOAL_MESSAGE,
  RECALL_SETTINGS_MAX_ATTEMPTS_MESSAGE,
} from '../../domain/recall-cycle';

/** `?x=true|false` de la query; cualquier otra cosa la rechaza @IsBoolean. */
const queryBoolean = ({ value }: { value: unknown }) =>
  value === 'true' ? true : value === 'false' ? false : value;

/** Lo que registra una persona: sin NOTICE_SENT, que es del sistema (DX-391). */
const ATTEMPT_OUTCOMES = Object.values(RecallContactOutcome).filter(
  (o): o is RecallAttemptOutcome => o !== 'NOTICE_SENT',
);

const MAX_PAGE = 100000;
const SORTS: RecallDueSort[] = ['MOST_OVERDUE', 'LEAST_OVERDUE'];
const RECALL_STATUSES = [
  'DUE',
  'UPCOMING',
  'SCHEDULED',
  'PAUSED',
  'INACTIVE',
] as const;

// ---------------------------------------------------------------------------
// Entrada
// ---------------------------------------------------------------------------

/** Filtros comunes de la lista y de su recuento. */
export class RecallDueCountQueryDto {
  @ApiPropertyOptional({
    enum: RecallKind,
    enumName: 'RecallKind',
    description:
      'Compatibilidad: solo el tipo con esa clave (higiene o control). Mejor `recallTypeId`.',
  })
  @IsOptional()
  @IsEnum(RecallKind, { message: 'kind debe ser HYGIENE o CHECKUP.' })
  kind?: RecallKind;

  @ApiPropertyOptional({
    format: 'uuid',
    description:
      'DX-015-bis: solo un tipo de recall de la clínica (GET /recall-types)',
  })
  @IsOptional()
  @IsUUID('4', { message: 'recallTypeId debe ser un UUID.' })
  recallTypeId?: string;

  @ApiPropertyOptional({
    minimum: 0,
    maximum: RECALL_WITHIN_DAYS_MAX,
    default: 0,
    description:
      'Incluir también los que vencen en los próximos N días (0 = solo los ya vencidos)',
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'withinDays debe ser un número entero de días.' })
  @Min(0, { message: 'withinDays no puede ser negativo.' })
  @Max(RECALL_WITHIN_DAYS_MAX, {
    message: `withinDays admite hasta ${RECALL_WITHIN_DAYS_MAX} días.`,
  })
  withinDays?: number;

  @ApiPropertyOptional({
    type: Boolean,
    default: false,
    description:
      'DX-465: incluir también a los contactados que siguen ocultos (tras un intento, los días de la sede o hasta «Llamar luego»; tras «Rechaza», hasta el vencimiento siguiente). Por defecto, no.',
  })
  @IsOptional()
  @Transform(queryBoolean)
  @IsBoolean({ message: 'includeContacted debe ser true o false.' })
  includeContacted?: boolean;

  @ApiPropertyOptional({
    type: Boolean,
    default: false,
    description:
      'DX-465: true = SOLO los de intentos agotados (intentos del ciclo ≥ tope de la sede), estén ocultos o no. Por defecto salen sin ellos.',
  })
  @IsOptional()
  @Transform(queryBoolean)
  @IsBoolean({ message: 'exhausted debe ser true o false.' })
  exhausted?: boolean;

  @ApiPropertyOptional({
    type: Boolean,
    description:
      'DX-391: true = SOLO los que tienen un aviso automático por WhatsApp sin mandar (`whatsappNotice`), aunque estén ocultos, agotados o venzan en los próximos 60 días (ignora `withinDays`, `includeContacted` y `exhausted`). Por defecto, false.',
  })
  @IsOptional()
  @Transform(queryBoolean)
  @IsBoolean({ message: 'pendingNotice debe ser true o false.' })
  pendingNotice?: boolean;
}

export class RecallDueQueryDto extends RecallDueCountQueryDto {
  @ApiPropertyOptional({
    enum: SORTS,
    enumName: 'RecallDueSort',
    default: 'MOST_OVERDUE',
    description: 'Por días de vencido: los más vencidos primero o al revés',
  })
  @IsOptional()
  @IsIn(SORTS, { message: 'sort debe ser MOST_OVERDUE o LEAST_OVERDUE.' })
  sort?: RecallDueSort;

  @ApiPropertyOptional({ minimum: 1, maximum: MAX_PAGE, default: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'page debe ser un número entero.' })
  @Min(1, { message: 'page empieza en 1.' })
  @Max(MAX_PAGE, { message: `page admite hasta ${MAX_PAGE}.` })
  page?: number;

  @ApiPropertyOptional({
    minimum: 1,
    maximum: RECALL_MAX_PAGE_SIZE,
    default: RECALL_DEFAULT_PAGE_SIZE,
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'pageSize debe ser un número entero.' })
  @Min(1, { message: 'pageSize empieza en 1.' })
  @Max(RECALL_MAX_PAGE_SIZE, {
    message: `pageSize admite hasta ${RECALL_MAX_PAGE_SIZE}.`,
  })
  pageSize?: number;
}

/** D17: «Sin recall configurado», paginada. */
export class RecallUnconfiguredQueryDto {
  @ApiPropertyOptional({
    format: 'uuid',
    description:
      'Solo los pacientes cuya última cita atendida es de esta sede (tiene que estar entre las permitidas: 403 si no). Sin ella, la sede activa (X-Location-Id) o las permitidas.',
  })
  @IsOptional()
  @IsUUID('all', { message: 'locationId debe ser el id de una sede.' })
  locationId?: string;

  @ApiPropertyOptional({ minimum: 1, maximum: MAX_PAGE, default: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'page debe ser un número entero.' })
  @Min(1, { message: 'page empieza en 1.' })
  @Max(MAX_PAGE, { message: `page admite hasta ${MAX_PAGE}.` })
  page?: number;

  @ApiPropertyOptional({
    minimum: 1,
    maximum: RECALL_MAX_PAGE_SIZE,
    default: RECALL_DEFAULT_PAGE_SIZE,
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'pageSize debe ser un número entero.' })
  @Min(1, { message: 'pageSize empieza en 1.' })
  @Max(RECALL_MAX_PAGE_SIZE, {
    message: `pageSize admite hasta ${RECALL_MAX_PAGE_SIZE}.`,
  })
  pageSize?: number;
}

/** D15: «Programar recall» con el intervalo por defecto del tipo. */
export class CreateDefaultRecallDto {
  @ApiProperty({
    format: 'uuid',
    description:
      'Tipo de recall de la clínica (GET /recall-types), vivo y activo. Se usa su intervalo por defecto.',
  })
  @IsUUID('all', {
    message: 'recallTypeId debe ser el id de un tipo de recall.',
  })
  recallTypeId!: string;

  @ApiPropertyOptional({
    format: 'uuid',
    description:
      'La cita que se despide (salida del paciente). Tiene que ser de este paciente, viva y en llegada, en sillón, lista para la salida o atendida (si no, 422). Con ella, la base es el día civil de esa cita en la zona de su sede, y la sede es la suya. Sin ella, la última cita atendida del paciente (o hoy): el caso de «Sin recall configurado».',
  })
  @IsOptional()
  @IsUUID('all', { message: 'appointmentId debe ser el id de una cita.' })
  appointmentId?: string;
}

export class SetPatientRecallDto {
  @ApiProperty({
    minimum: RECALL_INTERVAL_MIN,
    maximum: RECALL_INTERVAL_MAX,
    example: 6,
    description:
      'Cada cuántos meses vuelve (p. ej. 6 = «control cada 6 meses»)',
  })
  @Type(() => Number)
  @IsInt({ message: 'intervalMonths debe ser un número entero de meses.' })
  @Min(RECALL_INTERVAL_MIN, {
    message: `El intervalo va de ${RECALL_INTERVAL_MIN} a ${RECALL_INTERVAL_MAX} meses.`,
  })
  @Max(RECALL_INTERVAL_MAX, {
    message: `El intervalo va de ${RECALL_INTERVAL_MIN} a ${RECALL_INTERVAL_MAX} meses.`,
  })
  intervalMonths!: number;

  @ApiPropertyOptional({
    format: 'date',
    example: '2026-04-10',
    description:
      'Día del último control o limpieza (AAAA-MM-DD, no futuro), fijado a mano. Por defecto: hoy en la sede al crear el recall; al editarlo, se conserva lo fijado (y la base que da un procedimiento).',
  })
  @IsOptional()
  @IsString({ message: 'lastDoneAt debe ser una fecha (AAAA-MM-DD).' })
  @TextMaxLength(INPUT_CODE_MAX)
  lastDoneAt?: string;

  @ApiPropertyOptional({
    default: true,
    description: '`false` retira el recall: deja de salir en la lista',
  })
  @IsOptional()
  @IsBoolean({ message: 'active debe ser verdadero o falso.' })
  active?: boolean;

  @ApiPropertyOptional({
    type: String,
    format: 'date',
    nullable: true,
    description:
      'Pausa hasta ese día (posterior a hoy), p. ej. «tratamiento en curso». `null` la quita.',
  })
  @IsOptional()
  @IsString({ message: 'disabledUntil debe ser una fecha (AAAA-MM-DD).' })
  @TextMaxLength(INPUT_CODE_MAX)
  disabledUntil?: string | null;

  @ApiPropertyOptional({
    type: String,
    nullable: true,
    maxLength: RECALL_DISABLED_REASON_MAX,
    description: 'Motivo corto de la pausa (sin datos clínicos)',
  })
  @IsOptional()
  @IsString({ message: 'disabledReason debe ser un texto.' })
  @MaxLength(RECALL_DISABLED_REASON_MAX, {
    message: `El motivo admite hasta ${RECALL_DISABLED_REASON_MAX} caracteres.`,
  })
  disabledReason?: string | null;
}

export class CreateRecallContactDto {
  @ApiProperty({
    enum: RecallContactChannel,
    enumName: 'RecallContactChannel',
    description: 'Llamada, enlace de WhatsApp, email o en persona',
  })
  @IsEnum(RecallContactChannel, {
    message: 'channel debe ser CALL, WHATSAPP_LINK, EMAIL o IN_PERSON.',
  })
  channel!: RecallContactChannel;

  @ApiProperty({
    enum: ATTEMPT_OUTCOMES,
    enumName: 'RecallAttemptOutcome',
    description:
      'No contesta, dejó mensaje, llamar luego, agendará, rechaza, número erróneo o agendó (con la cita)',
  })
  @IsIn(ATTEMPT_OUTCOMES, {
    message:
      'outcome debe ser NO_ANSWER, LEFT_MESSAGE, CALL_BACK, WILL_BOOK, DECLINED, WRONG_NUMBER o BOOKED.',
  })
  outcome!: RecallAttemptOutcome;

  @ApiPropertyOptional({
    type: String,
    nullable: true,
    maxLength: RECALL_NOTE_MAX,
    description:
      'Nota corta (sin datos clínicos). No se edita ni se borra: una corrección es otro contacto.',
  })
  @IsOptional()
  @IsString({ message: 'note debe ser un texto.' })
  @MaxLength(RECALL_NOTE_MAX, {
    message: `La nota admite hasta ${RECALL_NOTE_MAX} caracteres.`,
  })
  note?: string | null;

  @ApiPropertyOptional({
    type: String,
    format: 'uuid',
    nullable: true,
    description: 'La cita creada (obligatoria con BOOKED); del mismo paciente',
  })
  @IsOptional()
  @IsUUID('4', { message: 'appointmentId debe ser un UUID.' })
  appointmentId?: string | null;

  @ApiPropertyOptional({
    type: String,
    format: 'date',
    nullable: true,
    example: '2027-02-15',
    description: `DX-465: solo con CALL_BACK. Día (AAAA-MM-DD, de hoy a ${RECALL_CALLBACK_MAX_DAYS} días, en la sede del paciente) en que vuelve a la lista. Sin él, «Llamar luego» oculta los días de la sede, como los demás intentos.`,
  })
  @IsOptional()
  @IsString({ message: 'callbackOn debe ser una fecha (AAAA-MM-DD).' })
  @TextMaxLength(INPUT_CODE_MAX)
  callbackOn?: string | null;
}

/** DX-465 (D5): un recall del lote. */
export class RecallContactBatchItemDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID('all', { message: 'recallId debe ser un UUID.' })
  recallId!: string;
}

/** DX-465 (D5): el mismo intento para varios recalls de la lista. */
export class CreateRecallContactsBatchDto {
  @ApiProperty({
    type: [RecallContactBatchItemDto],
    minItems: 1,
    maxItems: RECALL_BATCH_MAX,
    description: `De 1 a ${RECALL_BATCH_MAX} recalls distintos de la lista de llamada`,
  })
  @IsArray({ message: 'items debe ser una lista.' })
  @ArrayMinSize(1, { message: 'Elige al menos un paciente de la lista.' })
  @ArrayMaxSize(RECALL_BATCH_MAX, {
    message: `Se registran hasta ${RECALL_BATCH_MAX} intentos a la vez.`,
  })
  @ValidateNested({ each: true })
  @Type(() => RecallContactBatchItemDto)
  items!: RecallContactBatchItemDto[];

  @ApiProperty({
    enum: RecallContactChannel,
    enumName: 'RecallContactChannel',
    description: 'Llamada, enlace de WhatsApp, email o en persona',
  })
  @IsEnum(RecallContactChannel, {
    message: 'channel debe ser CALL, WHATSAPP_LINK, EMAIL o IN_PERSON.',
  })
  channel!: RecallContactChannel;

  @ApiProperty({
    enum: ATTEMPT_OUTCOMES,
    enumName: 'RecallAttemptOutcome',
    description:
      'El mismo para todos. Sin BOOKED: «Agendó» se registra al crear la cita de cada paciente.',
  })
  @IsIn(ATTEMPT_OUTCOMES, {
    message:
      'outcome debe ser NO_ANSWER, LEFT_MESSAGE, CALL_BACK, WILL_BOOK, DECLINED o WRONG_NUMBER.',
  })
  outcome!: RecallAttemptOutcome;

  @ApiPropertyOptional({
    type: String,
    nullable: true,
    maxLength: RECALL_NOTE_MAX,
    description: 'Nota corta (sin datos clínicos), la misma en cada contacto',
  })
  @IsOptional()
  @IsString({ message: 'note debe ser un texto.' })
  @MaxLength(RECALL_NOTE_MAX, {
    message: `La nota admite hasta ${RECALL_NOTE_MAX} caracteres.`,
  })
  note?: string | null;

  @ApiPropertyOptional({
    type: String,
    format: 'date',
    nullable: true,
    example: '2027-02-15',
    description: `Obligatoria con CALL_BACK y solo con él: de hoy a ${RECALL_CALLBACK_MAX_DAYS} días en la sede de cada paciente.`,
  })
  @IsOptional()
  @IsString({ message: 'callbackOn debe ser una fecha (AAAA-MM-DD).' })
  @TextMaxLength(INPUT_CODE_MAX)
  callbackOn?: string | null;
}

/** DX-465 (D2): los ajustes de intentos de una sede. */
export class UpdateRecallSettingsDto {
  @ApiProperty({
    minimum: RECALL_HIDE_DAYS_MIN,
    maximum: RECALL_HIDE_DAYS_MAX,
    example: RECALL_HIDE_DAYS_DEFAULT,
    description:
      'Tras un intento, días (de la sede) que el paciente no sale en la lista por defecto',
  })
  @IsInt({ message: RECALL_SETTINGS_HIDE_DAYS_MESSAGE })
  @Min(RECALL_HIDE_DAYS_MIN, { message: RECALL_SETTINGS_HIDE_DAYS_MESSAGE })
  @Max(RECALL_HIDE_DAYS_MAX, { message: RECALL_SETTINGS_HIDE_DAYS_MESSAGE })
  hideDays!: number;

  @ApiProperty({
    minimum: RECALL_MAX_ATTEMPTS_MIN,
    maximum: RECALL_MAX_ATTEMPTS_MAX,
    example: RECALL_MAX_ATTEMPTS_DEFAULT,
    description:
      'Intentos del ciclo con los que el paciente queda en «Intentos agotados»',
  })
  @IsInt({ message: RECALL_SETTINGS_MAX_ATTEMPTS_MESSAGE })
  @Min(RECALL_MAX_ATTEMPTS_MIN, {
    message: RECALL_SETTINGS_MAX_ATTEMPTS_MESSAGE,
  })
  @Max(RECALL_MAX_ATTEMPTS_MAX, {
    message: RECALL_SETTINGS_MAX_ATTEMPTS_MESSAGE,
  })
  maxAttempts!: number;

  @ApiPropertyOptional({
    type: Number,
    nullable: true,
    minimum: 1,
    maximum: 100,
    example: 70,
    description:
      'DX-391: meta del embudo, % de los vencidos con cita. Sin enviarla se conserva la que haya; null la quita.',
  })
  @IsOptional()
  @IsInt({ message: RECALL_BOOKING_GOAL_MESSAGE })
  @Min(1, { message: RECALL_BOOKING_GOAL_MESSAGE })
  @Max(100, { message: RECALL_BOOKING_GOAL_MESSAGE })
  bookingGoalPercent?: number | null;
}

// ---------------------------------------------------------------------------
// Salida
// ---------------------------------------------------------------------------

export class RecallLastContactDto {
  @ApiProperty({ enum: RecallContactChannel, enumName: 'RecallContactChannel' })
  channel!: RecallContactChannel;

  @ApiProperty({ enum: RecallContactOutcome, enumName: 'RecallContactOutcome' })
  outcome!: RecallContactOutcome;

  @ApiProperty({ format: 'date-time' })
  createdAt!: Date;
}

/** DX-465: el último intento (= el último contacto) con la forma del intento. */
export class RecallLastAttemptDto {
  @ApiProperty({
    format: 'date-time',
    description: 'Hora del servidor del intento',
  })
  at!: Date;

  @ApiProperty({ enum: RecallContactOutcome, enumName: 'RecallContactOutcome' })
  outcome!: RecallContactOutcome;

  @ApiProperty({ enum: RecallContactChannel, enumName: 'RecallContactChannel' })
  channel!: RecallContactChannel;
}

/** DX-391: el aviso automático que recepción manda por WhatsApp. */
export class PendingWhatsAppNoticeDto {
  @ApiProperty({
    minimum: 0,
    description:
      '0 = aviso previo, 1 = el día del vencimiento, 2 o más = repeticiones',
  })
  stage!: number;

  @ApiProperty({ format: 'date-time', description: 'Desde cuándo espera' })
  since!: Date;
}

export class RecallDueItemDto {
  @ApiProperty({ format: 'uuid' })
  recallId!: string;

  @ApiProperty({ format: 'uuid' })
  patientId!: string;

  @ApiProperty()
  patientName!: string;

  @ApiProperty({
    type: String,
    nullable: true,
    description: '`null` sin teléfono o con baja de avisos (DX-128)',
  })
  patientPhone!: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'E.164 sin `+` para `https://wa.me/…` (región de la sede del paciente); `null` si no sirve o hay baja de avisos',
  })
  patientWhatsApp!: string | null;

  @ApiProperty({
    description:
      'DX-128: el paciente pidió no recibir avisos. Sigue en la lista, sin contacto.',
  })
  reminderOptedOut!: boolean;

  @ApiProperty({
    enum: RecallKind,
    enumName: 'RecallKind',
    nullable: true,
    description:
      'DEPRECADO (DX-015-bis): la clave del tipo; null en los tipos sin clave. Usar `recallTypeId`.',
  })
  kind!: RecallKind | null;

  @ApiProperty({ format: 'uuid' })
  recallTypeId!: string;

  @ApiProperty({ description: 'Nombre del tipo (p. ej. «Higiene»)' })
  recallTypeName!: string;

  @ApiProperty()
  intervalMonths!: number;

  @ApiProperty({
    format: 'date',
    description:
      'Base del vencimiento: lo fijado a mano o el último procedimiento disparador realizado',
  })
  baseDate!: string;

  @ApiProperty({ format: 'date' })
  dueAt!: string;

  @ApiProperty({
    description: 'Días desde el vencimiento (0 = vence hoy; negativo = faltan)',
  })
  daysOverdue!: number;

  @ApiProperty({
    format: 'uuid',
    description:
      'Sede del paciente: la de su última cita atendida o, sin ella, la del recall',
  })
  locationId!: string;

  @ApiProperty({ type: RecallLastContactDto, nullable: true })
  lastContact!: RecallLastContactDto | null;

  @ApiProperty({
    type: RecallLastAttemptDto,
    nullable: true,
    description:
      'DX-465: el último intento (el mismo contacto que `lastContact`)',
  })
  lastAttempt!: RecallLastAttemptDto | null;

  @ApiProperty({
    description:
      'DX-465: intentos del ciclo actual (vuelve a 0 con «Agendó», «Rechaza» o un vencimiento nuevo)',
  })
  attempts!: number;

  @ApiProperty({
    description: 'DX-465: tope de intentos de la sede del paciente',
  })
  maxAttempts!: number;

  @ApiProperty({ description: 'DX-465: attempts ≥ maxAttempts' })
  exhausted!: boolean;

  @ApiProperty({
    type: String,
    format: 'date',
    nullable: true,
    description:
      'DX-465: oculto por defecto hasta ese día de la sede (vuelve ese día); null si ya sale. Solo con `includeContacted` o `exhausted` llega una fila con valor.',
  })
  hiddenUntil!: string | null;

  @ApiProperty({
    type: String,
    format: 'date',
    nullable: true,
    description: 'DX-465: «Llamar luego» del ciclo actual',
  })
  callbackOn!: string | null;

  @ApiProperty({
    description:
      'DX-465: el teléfono está marcado para revisar («Número equivocado»)',
  })
  phoneReview!: boolean;

  @ApiProperty({
    type: PendingWhatsAppNoticeDto,
    nullable: true,
    description:
      'DX-391: el paciente prefiere WhatsApp y le toca un aviso que nadie ha mandado. Registrar un contacto lo quita. null = nada pendiente.',
  })
  whatsappNotice!: PendingWhatsAppNoticeDto | null;
}

export class RecallDuePageDto {
  @ApiProperty({ type: [RecallDueItemDto] })
  items!: RecallDueItemDto[];

  @ApiProperty()
  total!: number;

  @ApiProperty()
  page!: number;

  @ApiProperty()
  pageSize!: number;
}

/** D17: un paciente sin recall configurado. */
export class RecallUnconfiguredItemDto {
  @ApiProperty({ format: 'uuid' })
  patientId!: string;

  @ApiProperty({ example: 'María Rondón' })
  patientName!: string;

  @ApiProperty({
    type: String,
    nullable: true,
    description: '`null` sin teléfono o con baja de avisos (DX-128)',
  })
  patientPhone!: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'E.164 sin `+` para `https://wa.me/…` (región de la sede de la última visita); `null` si no sirve o hay baja de avisos',
  })
  patientWhatsApp!: string | null;

  @ApiProperty({
    description:
      'DX-128: el paciente pidió no recibir avisos. Sigue en la lista, sin contacto.',
  })
  reminderOptedOut!: boolean;

  @ApiProperty({
    format: 'date',
    example: '2027-03-15',
    description:
      'Día civil de la última cita atendida, en la zona de su sede (en los últimos 24 meses)',
  })
  lastVisitAt!: string;

  @ApiProperty({
    format: 'uuid',
    description: 'Sede de la última cita atendida: la del paciente',
  })
  lastVisitLocationId!: string;
}

export class RecallUnconfiguredPageDto {
  @ApiProperty({ type: [RecallUnconfiguredItemDto] })
  items!: RecallUnconfiguredItemDto[];

  @ApiProperty()
  total!: number;

  @ApiProperty()
  page!: number;

  @ApiProperty()
  pageSize!: number;
}

export class RecallDueCountDto {
  @ApiProperty({
    description: 'Pacientes por llamar con esos filtros (todas las páginas)',
  })
  total!: number;
}

export class RecallStaffRefDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ type: String, nullable: true })
  fullName!: string | null;
}

export class PatientRecallDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({
    enum: RecallKind,
    enumName: 'RecallKind',
    nullable: true,
    description:
      'DEPRECADO (DX-015-bis): la clave del tipo; null en los tipos sin clave. Usar `recallTypeId`.',
  })
  kind!: RecallKind | null;

  @ApiProperty({ format: 'uuid' })
  recallTypeId!: string;

  @ApiProperty({ description: 'Nombre del tipo (p. ej. «Higiene»)' })
  recallTypeName!: string;

  @ApiProperty()
  intervalMonths!: number;

  @ApiProperty({
    format: 'date',
    description:
      'Base del vencimiento: el máximo entre lo fijado a mano y el último procedimiento disparador realizado',
  })
  lastDoneAt!: string;

  @ApiProperty({
    type: String,
    format: 'date',
    nullable: true,
    description:
      'Lo fijado a mano; null si el recall nació de un procedimiento',
  })
  manualDoneAt!: string | null;

  @ApiProperty({
    type: String,
    format: 'uuid',
    nullable: true,
    description:
      'Ítem del plan realizado que da la base (si la da un procedimiento y no lo fijado)',
  })
  lastDoneItemId!: string | null;

  @ApiProperty({
    enum: RecallSource,
    enumName: 'RecallSource',
    description:
      'MANUAL: fijado a mano · PROCEDURE: lo creó un procedimiento realizado · BACKFILL: lo creó el relleno del historial',
  })
  source!: RecallSource;

  @ApiProperty({
    type: String,
    format: 'date',
    nullable: true,
    description:
      'Relleno del despliegue de DX-015-bis: si no es null, `manualDoneAt` NO lo tecleó nadie (es la última visita atendida, que entonces movía el reloj) y esto es lo que había fijado el clínico. Se vuelve null al fijarlo de nuevo.',
  })
  preBackfillDoneAt!: string | null;

  @ApiProperty()
  active!: boolean;

  @ApiProperty({ type: String, format: 'date', nullable: true })
  disabledUntil!: string | null;

  @ApiProperty({ type: String, nullable: true })
  disabledReason!: string | null;

  @ApiProperty({ format: 'uuid' })
  locationId!: string;

  @ApiProperty({ format: 'date' })
  baseDate!: string;

  @ApiProperty({
    format: 'date',
    description: 'Vencimiento guardado: base + intervalo',
  })
  dueAt!: string;

  @ApiProperty()
  daysOverdue!: number;

  @ApiProperty({
    enum: RECALL_STATUSES,
    enumName: 'RecallStatus',
    description:
      'DUE: por llamar · UPCOMING: aún no vence · SCHEDULED: ya tiene cita · PAUSED: pausado hasta una fecha · INACTIVE: retirado',
  })
  status!: (typeof RECALL_STATUSES)[number];

  @ApiProperty({ format: 'date-time' })
  updatedAt!: Date;

  @ApiProperty({ type: RecallStaffRefDto })
  updatedBy!: RecallStaffRefDto;

  @ApiProperty({ description: 'DX-465: intentos del ciclo actual' })
  attempts!: number;

  @ApiProperty({ description: 'DX-465: tope de intentos de la sede' })
  maxAttempts!: number;

  @ApiProperty({ description: 'DX-465: attempts ≥ maxAttempts' })
  exhausted!: boolean;

  @ApiProperty({
    type: String,
    format: 'date-time',
    nullable: true,
    description: 'DX-465: hora del servidor del último intento del ciclo',
  })
  lastAttemptAt!: Date | null;

  @ApiProperty({
    type: String,
    format: 'date',
    nullable: true,
    description:
      'DX-465: no sale en la lista por defecto hasta ese día de la sede; null si ya sale',
  })
  hiddenUntil!: string | null;

  @ApiProperty({
    type: String,
    format: 'date',
    nullable: true,
    description: 'DX-465: «Llamar luego» del ciclo actual',
  })
  callbackOn!: string | null;
}

export class RecallContactDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ format: 'uuid' })
  recallId!: string;

  @ApiProperty({
    enum: RecallKind,
    enumName: 'RecallKind',
    nullable: true,
    description: 'DEPRECADO (DX-015-bis): usar `recallTypeId`.',
  })
  kind!: RecallKind | null;

  @ApiProperty({ format: 'uuid' })
  recallTypeId!: string;

  @ApiProperty()
  recallTypeName!: string;

  @ApiProperty({ format: 'uuid' })
  patientId!: string;

  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  locationId!: string | null;

  @ApiProperty({ enum: RecallContactChannel, enumName: 'RecallContactChannel' })
  channel!: RecallContactChannel;

  @ApiProperty({ enum: RecallContactOutcome, enumName: 'RecallContactOutcome' })
  outcome!: RecallContactOutcome;

  @ApiProperty({ type: String, nullable: true })
  note!: string | null;

  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  appointmentId!: string | null;

  @ApiProperty({
    type: String,
    format: 'date',
    nullable: true,
    description: 'DX-465: «Llamar luego» con fecha',
  })
  callbackOn!: string | null;

  @ApiProperty({
    type: RecallStaffRefDto,
    nullable: true,
    description:
      'Quién lo registró; null en los avisos automáticos (NOTICE_SENT, DX-391)',
  })
  author!: RecallStaffRefDto | null;

  @ApiProperty({ format: 'date-time' })
  createdAt!: Date;
}

export class PatientRecallsDto {
  @ApiProperty({ type: [PatientRecallDto] })
  recalls!: PatientRecallDto[];

  @ApiProperty({
    type: [RecallContactDto],
    description: 'Historial de contactos, más recientes primero (hasta 50)',
  })
  contacts!: RecallContactDto[];

  @ApiProperty({
    type: () => RecallPhoneReviewDto,
    nullable: true,
    description:
      'DX-465: el teléfono marcado para revisar por un «Número equivocado»; null si no',
  })
  phoneReview!: RecallPhoneReviewDto | null;
}

/** DX-465 (D4): la marca de teléfono por revisar. */
export class RecallPhoneReviewDto {
  @ApiProperty({ format: 'date-time' })
  flaggedAt!: Date;

  @ApiProperty({ type: RecallStaffRefDto })
  flaggedBy!: RecallStaffRefDto;
}

/** DX-465 (D5): lo que devuelve el lote. */
export class RecallContactsBatchDto {
  @ApiProperty({
    type: [RecallContactDto],
    description: 'Un contacto por recall, en el orden del cuerpo',
  })
  contacts!: RecallContactDto[];
}

/** DX-465 (D2): los ajustes de intentos de una sede. */
export class LocationRecallSettingsDto {
  @ApiProperty({ format: 'uuid' })
  locationId!: string;

  @ApiProperty({ example: 'Sede principal' })
  locationName!: string;

  @ApiProperty({
    minimum: RECALL_HIDE_DAYS_MIN,
    maximum: RECALL_HIDE_DAYS_MAX,
    example: RECALL_HIDE_DAYS_DEFAULT,
    description: `Días de ocultación tras un intento. Sin configurar: ${RECALL_HIDE_DAYS_DEFAULT}.`,
  })
  hideDays!: number;

  @ApiProperty({
    minimum: RECALL_MAX_ATTEMPTS_MIN,
    maximum: RECALL_MAX_ATTEMPTS_MAX,
    example: RECALL_MAX_ATTEMPTS_DEFAULT,
    description: `Tope de intentos del ciclo. Sin configurar: ${RECALL_MAX_ATTEMPTS_DEFAULT}.`,
  })
  maxAttempts!: number;

  @ApiProperty({
    type: Number,
    nullable: true,
    description:
      'DX-391: meta del embudo de recall (% de vencidos con cita, 1–100); null = sin meta',
  })
  bookingGoalPercent!: number | null;

  @ApiProperty({
    type: String,
    format: 'date-time',
    nullable: true,
    description: 'null = sin configurar (valores por defecto)',
  })
  updatedAt!: Date | null;
}

/** DX-465 (D4): lo que devuelve «Ya está corregido». */
export class RecallPhoneReviewClearedDto {
  @ApiProperty({ format: 'uuid' })
  patientId!: string;

  @ApiProperty({
    description:
      'true si estaba marcado y se quitó; false si no lo estaba (nada que hacer)',
  })
  cleared!: boolean;
}

/** DX-015-bis: un procedimiento disparador de un tipo. */
export class RecallTypeTriggerDto {
  @ApiProperty({ format: 'uuid' })
  catalogItemId!: string;

  @ApiProperty({ example: 'PREV-PROFILAXIS' })
  code!: string;

  @ApiProperty({
    example: 'Profilaxis',
    description: 'Nombre del procedimiento en el catálogo de la clínica',
  })
  name!: string;
}

export class RecallTypeDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ example: 'Higiene' })
  name!: string;

  @ApiProperty({
    minimum: RECALL_INTERVAL_MIN,
    maximum: RECALL_INTERVAL_MAX,
    description: 'Intervalo de los recalls que crea un procedimiento realizado',
  })
  defaultIntervalMonths!: number;

  @ApiProperty()
  active!: boolean;

  @ApiProperty()
  sortOrder!: number;

  @ApiProperty({
    enum: RecallKind,
    enumName: 'RecallKind',
    nullable: true,
    description: 'Clave de compatibilidad (rutas `:kind`); null si no tiene',
  })
  systemKey!: RecallKind | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Tipos excluyentes entre sí (p. ej. HYGIENE_PERIO)',
  })
  exclusionGroup!: string | null;

  @ApiProperty({
    type: String,
    format: 'uuid',
    nullable: true,
    description:
      'Tipo de cita con el que se agenda un recall de este tipo (la web lo prellena en «Agendar»); null = ninguno. Es el guardado aunque ese tipo de cita se haya retirado o desactivado después: la web lo ignora si ya no está activo',
  })
  appointmentTypeId!: string | null;

  @ApiProperty({
    type: [String],
    format: 'uuid',
    description:
      'Procedimientos del catálogo cuyo DONE mueve el reloj de este tipo',
  })
  triggerCatalogItemIds!: string[];

  @ApiProperty({
    type: [RecallTypeTriggerDto],
    description:
      'Los mismos procedimientos, con su código y su nombre (en el orden de triggerCatalogItemIds)',
  })
  triggers!: RecallTypeTriggerDto[];
}

/**
 * DX-015-bis (D11): alta de un tipo de recall (ADMIN). Sin `tenantId`: sale
 * del contexto del request.
 */
export class CreateRecallTypeDto {
  @ApiProperty({ minLength: 1, maxLength: RECALL_TYPE_NAME_MAX })
  @IsString()
  @MaxLength(RECALL_TYPE_NAME_MAX, {
    message: RECALL_TYPE_NAME_TOO_LONG_MESSAGE,
  })
  name!: string;

  @ApiProperty({
    minimum: RECALL_INTERVAL_MIN,
    maximum: RECALL_INTERVAL_MAX,
    description:
      'Intervalo de los recalls que cree un procedimiento a partir de ahora (cambiarlo no mueve los que ya existen)',
  })
  @IsInt({ message: RECALL_TYPE_INTERVAL_MESSAGE })
  @Min(RECALL_INTERVAL_MIN, { message: RECALL_TYPE_INTERVAL_MESSAGE })
  @Max(RECALL_INTERVAL_MAX, { message: RECALL_TYPE_INTERVAL_MESSAGE })
  defaultIntervalMonths!: number;

  @ApiPropertyOptional({
    description:
      'Por defecto, true. false: deja de crear recalls por procedimiento; los que hay siguen en la lista',
  })
  @IsOptional()
  @IsBoolean()
  active?: boolean;

  @ApiPropertyOptional({
    minimum: RECALL_TYPE_SORT_MIN,
    maximum: RECALL_TYPE_SORT_MAX,
    description: 'Orden en las listas; por defecto, el último',
  })
  @IsOptional()
  @IsInt({ message: RECALL_TYPE_SORT_MESSAGE })
  @Min(RECALL_TYPE_SORT_MIN, { message: RECALL_TYPE_SORT_MESSAGE })
  @Max(RECALL_TYPE_SORT_MAX, { message: RECALL_TYPE_SORT_MESSAGE })
  sortOrder?: number;

  @ApiPropertyOptional({
    type: String,
    nullable: true,
    pattern: RECALL_EXCLUSION_GROUP.source,
    example: 'HYGIENE_PERIO',
    description:
      'Grupo de exclusión (D9/D13): dos recalls de un paciente de tipos del mismo grupo no están activos a la vez. null = sin exclusión',
  })
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsString({ message: RECALL_EXCLUSION_GROUP_MESSAGE })
  @Matches(RECALL_EXCLUSION_GROUP, { message: RECALL_EXCLUSION_GROUP_MESSAGE })
  exclusionGroup?: string | null;

  @ApiPropertyOptional({
    type: String,
    format: 'uuid',
    nullable: true,
    description:
      'Tipo de cita al agendar (D20): uno vivo y activo de esta clínica (si no, 422). null = ninguno (lo quita); ausente, no cambia. Volver a mandar el que ya tenía vale aunque se haya retirado o desactivado después',
  })
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsUUID('all', { message: RECALL_APPOINTMENT_TYPE_ID_MESSAGE })
  appointmentTypeId?: string | null;
}

/** D11: editar cualquier campo (solo los presentes). */
export class UpdateRecallTypeDto extends PartialType(CreateRecallTypeDto) {}

/** D12: el conjunto completo de procedimientos que disparan el tipo. */
export class SetRecallTypeTriggersDto {
  @ApiProperty({
    type: [String],
    format: 'uuid',
    maxItems: RECALL_TYPE_TRIGGERS_MAX,
    description:
      'Reemplaza los disparadores: procedimientos vivos del catálogo de la clínica (o los que el tipo ya tenía). [] los quita todos',
  })
  @IsArray()
  @ArrayMaxSize(RECALL_TYPE_TRIGGERS_MAX, {
    message: RECALL_TYPE_TRIGGERS_MAX_MESSAGE,
  })
  @IsUUID('all', {
    each: true,
    message: 'Cada procedimiento debe ser un id válido.',
  })
  catalogItemIds!: string[];
}

/** D9: el tipo del recall que sustituye al desactivado. */
export class RecallReplacementTypeDto {
  @ApiProperty({ format: 'uuid' })
  recallTypeId!: string;

  @ApiProperty({ example: 'Mantenimiento periodontal' })
  recallTypeName!: string;
}

/** D9: un recall que la exclusión desactivó al fijar otro (PUT). */
export class RecallExclusionUpdateDto {
  @ApiProperty({ format: 'uuid' })
  recallId!: string;

  @ApiProperty({ format: 'uuid' })
  recallTypeId!: string;

  @ApiProperty({ example: 'Higiene' })
  recallTypeName!: string;

  @ApiProperty({ format: 'date', description: 'Vencimiento (no cambia)' })
  dueAt!: string;

  @ApiProperty({ description: 'Siempre true (como en el PATCH del ítem)' })
  deactivated!: boolean;

  @ApiProperty({ type: RecallReplacementTypeDto })
  replacedBy!: RecallReplacementTypeDto;
}

/** Respuesta del PUT del recall: la ficha y lo que desactivó la exclusión. */
export class SetPatientRecallResultDto extends PatientRecallsDto {
  @ApiProperty({
    type: [RecallExclusionUpdateDto],
    description:
      'D9: recalls de tipos del mismo grupo de exclusión que este alta o reactivación desactivó («Recall de Higiene desactivado: lo sustituye Mantenimiento periodontal»); vacío si ninguno',
  })
  recallUpdates!: RecallExclusionUpdateDto[];
}
