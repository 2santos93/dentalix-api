import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsISO8601,
  IsNumber,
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
  STERILIZATION_DEFAULT_PAGE_SIZE,
  STERILIZATION_MAX_PAGE_SIZE,
} from '../../application/sterilization.use-cases';
import {
  BI_MAX_DAYS_MAX,
  BI_MAX_DAYS_MIN,
  CORRECTION_REASON_MAX,
  DEFAULT_SHELF_LIFE_DAYS,
  LOAD_CONTENTS_MAX,
  LOAD_DURATION_MAX_MINUTES,
  LOAD_NUMBER_MAX,
  LOAD_PACKAGES_MAX,
  LOAD_PRESSURE_MAX_BAR,
  LOAD_PROGRAM_MAX,
  LOAD_TEMPERATURE_MAX_C,
  LOAD_TEMPERATURE_MIN_C,
  PACKAGE_DESCRIPTION_MAX,
  REJECTION_REASON_MAX,
  STERILIZATION_BI_AT_CREATION,
  STERILIZATION_BI_READINGS,
  STERILIZATION_BI_RESULTS,
  STERILIZATION_CHECK_RESULTS,
  STERILIZATION_LOAD_STATUSES,
  STERILIZER_NAME_MAX,
  STERILIZER_TEXT_MAX,
  type SterilizationBiCode,
  type SterilizationBiReading,
  type SterilizationCheckCode,
  type SterilizationLoadStatusCode,
} from '../../domain/sterilization-rules';

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const NO_PATIENT_DATA =
  'El libro no lleva datos de pacientes: solo instrumental y materiales.';

const toBool = ({ value }: { value: unknown }) =>
  value === true || value === 'true' || value === '1';

// ---------------------------------------------------------------------------
// Ajuste de la clínica
// ---------------------------------------------------------------------------

export class SterilizationSettingsDto {
  @ApiProperty({
    minimum: BI_MAX_DAYS_MIN,
    maximum: BI_MAX_DAYS_MAX,
    description:
      'Días como máximo sin un indicador biológico NEGATIVO en una sede antes del aviso del libro (7 de fábrica).',
  })
  biologicalIndicatorMaxDays!: number;
}

export class UpdateSterilizationSettingsDto {
  @ApiProperty({ minimum: BI_MAX_DAYS_MIN, maximum: BI_MAX_DAYS_MAX })
  @Type(() => Number)
  @IsInt({
    message: `La frecuencia mínima del indicador biológico es de ${BI_MAX_DAYS_MIN} a ${BI_MAX_DAYS_MAX} días.`,
  })
  @Min(BI_MAX_DAYS_MIN, {
    message: `La frecuencia mínima del indicador biológico es de ${BI_MAX_DAYS_MIN} a ${BI_MAX_DAYS_MAX} días.`,
  })
  @Max(BI_MAX_DAYS_MAX, {
    message: `La frecuencia mínima del indicador biológico es de ${BI_MAX_DAYS_MIN} a ${BI_MAX_DAYS_MAX} días.`,
  })
  biologicalIndicatorMaxDays!: number;
}

// ---------------------------------------------------------------------------
// Autoclaves
// ---------------------------------------------------------------------------

export class SterilizerListQueryDto {
  @ApiPropertyOptional({
    format: 'uuid',
    description:
      'Solo esta sede (403 si no es de las del usuario). Sin ella, la sede activa (X-Location-Id) o todas las que ve el usuario.',
  })
  @IsOptional()
  @IsUUID('all', { message: 'locationId debe ser un UUID.' })
  locationId?: string;

  @ApiPropertyOptional({
    type: Boolean,
    description: 'También los desactivados (sin él, solo los activos).',
  })
  @IsOptional()
  @Transform(toBool)
  @IsBoolean()
  includeInactive?: boolean;
}

export class CreateSterilizerDto {
  @ApiPropertyOptional({
    format: 'uuid',
    description:
      'Sede del autoclave (403 si no es de las del usuario); sin ella, la sede activa o la primera permitida. No cambia después.',
  })
  @IsOptional()
  @IsUUID('all', { message: 'locationId debe ser un UUID.' })
  locationId?: string;

  @ApiProperty({ maxLength: STERILIZER_NAME_MAX, example: 'Autoclave 1' })
  @IsString({ message: 'Escribe el nombre del autoclave.' })
  @TextMaxLength(STERILIZER_NAME_MAX)
  name!: string;

  @ApiPropertyOptional({
    type: String,
    nullable: true,
    maxLength: STERILIZER_TEXT_MAX,
  })
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsString()
  @TextMaxLength(STERILIZER_TEXT_MAX)
  brand?: string | null;

  @ApiPropertyOptional({
    type: String,
    nullable: true,
    maxLength: STERILIZER_TEXT_MAX,
  })
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsString()
  @TextMaxLength(STERILIZER_TEXT_MAX)
  model?: string | null;

  @ApiPropertyOptional({
    type: String,
    nullable: true,
    maxLength: STERILIZER_TEXT_MAX,
  })
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsString()
  @TextMaxLength(STERILIZER_TEXT_MAX)
  serialNumber?: string | null;

  @ApiPropertyOptional({
    minimum: 1,
    maximum: LOAD_NUMBER_MAX,
    description:
      'Número de la próxima carga (al pasar de la planilla de papel: el autoclave ya iba por la 125). Sin él, 1.',
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'El número de la próxima carga debe ser un entero.' })
  @Min(1, { message: 'El número de la próxima carga empieza en 1.' })
  @Max(LOAD_NUMBER_MAX, {
    message: `El número de la próxima carga llega hasta ${LOAD_NUMBER_MAX}.`,
  })
  nextLoadNumber?: number;
}

export class UpdateSterilizerDto {
  @ApiPropertyOptional({ maxLength: STERILIZER_NAME_MAX })
  @IsOptional()
  @IsString({ message: 'Escribe el nombre del autoclave.' })
  @TextMaxLength(STERILIZER_NAME_MAX)
  name?: string;

  @ApiPropertyOptional({
    type: String,
    nullable: true,
    maxLength: STERILIZER_TEXT_MAX,
  })
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsString()
  @TextMaxLength(STERILIZER_TEXT_MAX)
  brand?: string | null;

  @ApiPropertyOptional({
    type: String,
    nullable: true,
    maxLength: STERILIZER_TEXT_MAX,
  })
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsString()
  @TextMaxLength(STERILIZER_TEXT_MAX)
  model?: string | null;

  @ApiPropertyOptional({
    type: String,
    nullable: true,
    maxLength: STERILIZER_TEXT_MAX,
  })
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsString()
  @TextMaxLength(STERILIZER_TEXT_MAX)
  serialNumber?: string | null;

  @ApiPropertyOptional({
    description:
      'false = desactivado (no registra cargas nuevas; el libro lo conserva). true = reactivado.',
  })
  @IsOptional()
  @IsBoolean({ message: 'active debe ser verdadero o falso.' })
  active?: boolean;

  @ApiPropertyOptional({
    minimum: 1,
    maximum: LOAD_NUMBER_MAX,
    description:
      'Número de la próxima carga: solo sube (no se reutiliza un número).',
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'El número de la próxima carga debe ser un entero.' })
  @Min(1, { message: 'El número de la próxima carga empieza en 1.' })
  @Max(LOAD_NUMBER_MAX, {
    message: `El número de la próxima carga llega hasta ${LOAD_NUMBER_MAX}.`,
  })
  nextLoadNumber?: number;
}

export class SterilizerDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ format: 'uuid' }) locationId!: string;
  @ApiProperty() locationName!: string;
  @ApiProperty({
    example: 'A1',
    description: 'Código del autoclave en la sede.',
  })
  code!: string;
  @ApiProperty({
    example: 'S1-A1',
    description: 'Comienzo del código de sus cargas (S<sede>-A<autoclave>).',
  })
  codePrefix!: string;
  @ApiProperty({ description: 'Nº del autoclave en la sede (1–999, fijo).' })
  number!: number;
  @ApiProperty() name!: string;
  @ApiProperty({ type: String, nullable: true }) brand!: string | null;
  @ApiProperty({ type: String, nullable: true }) model!: string | null;
  @ApiProperty({ type: String, nullable: true }) serialNumber!: string | null;
  @ApiProperty() active!: boolean;
  @ApiProperty({ description: 'Número que llevará la próxima carga.' })
  nextLoadNumber!: number;
  @ApiProperty({ format: 'date-time' }) createdAt!: string;
  @ApiProperty({ format: 'date-time' }) updatedAt!: string;
}

// ---------------------------------------------------------------------------
// Cargas
// ---------------------------------------------------------------------------

export class LoadListQueryDto {
  @ApiPropertyOptional({
    format: 'uuid',
    description:
      'Solo esta sede (403 si no es de las del usuario). Sin ella, la sede activa (X-Location-Id) o todas las que ve el usuario.',
  })
  @IsOptional()
  @IsUUID('all', { message: 'locationId debe ser un UUID.' })
  locationId?: string;

  @ApiPropertyOptional({ format: 'uuid', description: 'Solo este autoclave.' })
  @IsOptional()
  @IsUUID('all', { message: 'sterilizerId debe ser un UUID.' })
  sterilizerId?: string;

  @ApiPropertyOptional({
    enum: STERILIZATION_LOAD_STATUSES,
    enumName: 'SterilizationLoadStatus',
  })
  @IsOptional()
  @IsIn(STERILIZATION_LOAD_STATUSES, { message: 'El estado no es válido.' })
  status?: SterilizationLoadStatusCode;

  @ApiPropertyOptional({
    example: '2027-02-01',
    description:
      'Desde el día (AAAA-MM-DD, en la zona de la sede de la carga).',
  })
  @IsOptional()
  @Matches(DAY, { message: 'from debe ser una fecha (AAAA-MM-DD).' })
  from?: string;

  @ApiPropertyOptional({
    example: '2027-02-28',
    description: 'Hasta el día (incluido).',
  })
  @IsOptional()
  @Matches(DAY, { message: 'to debe ser una fecha (AAAA-MM-DD).' })
  to?: string;

  @ApiPropertyOptional({ minimum: 1, default: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'La página debe ser un número entero' })
  @Min(1, { message: 'La página empieza en 1' })
  page?: number;

  @ApiPropertyOptional({
    minimum: 1,
    maximum: STERILIZATION_MAX_PAGE_SIZE,
    default: STERILIZATION_DEFAULT_PAGE_SIZE,
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'El tamaño de página debe ser un número entero' })
  @Min(1, {
    message: `El tamaño de página va de 1 a ${STERILIZATION_MAX_PAGE_SIZE}`,
  })
  @Max(STERILIZATION_MAX_PAGE_SIZE, {
    message: `El tamaño de página va de 1 a ${STERILIZATION_MAX_PAGE_SIZE}`,
  })
  pageSize?: number;
}

export class LoadExportQueryDto {
  @ApiProperty({
    enum: ['csv', 'pdf'],
    description: 'CSV (todas las columnas) o PDF imprimible.',
  })
  @IsIn(['csv', 'pdf'], { message: 'El formato debe ser csv o pdf.' })
  format!: 'csv' | 'pdf';

  @ApiProperty({
    example: '2027-02-01',
    description: 'Desde el día (AAAA-MM-DD, zona de la sede).',
  })
  @Matches(DAY, { message: 'from debe ser una fecha (AAAA-MM-DD).' })
  from!: string;

  @ApiProperty({
    example: '2027-02-28',
    description: 'Hasta el día (incluido; como mucho 400 días).',
  })
  @Matches(DAY, { message: 'to debe ser una fecha (AAAA-MM-DD).' })
  to!: string;

  @ApiPropertyOptional({
    format: 'uuid',
    description:
      'Sede del libro (403 si no es de las del usuario). Sin ella, la sede activa (X-Location-Id); sin ninguna, 400.',
  })
  @IsOptional()
  @IsUUID('all', { message: 'locationId debe ser un UUID.' })
  locationId?: string;

  @ApiPropertyOptional({ format: 'uuid', description: 'Solo este autoclave.' })
  @IsOptional()
  @IsUUID('all', { message: 'sterilizerId debe ser un UUID.' })
  sterilizerId?: string;
}

export class CreateLoadDto {
  @ApiProperty({
    format: 'uuid',
    description: 'Autoclave (activo) de la carga.',
  })
  @IsUUID('all', { message: 'sterilizerId debe ser un UUID.' })
  sterilizerId!: string;

  @ApiProperty({
    format: 'date-time',
    description: 'Inicio del ciclo (ISO 8601 con zona). No en el futuro.',
  })
  @IsISO8601(
    { strict: true },
    { message: 'startedAt debe ser una fecha y hora ISO.' },
  )
  startedAt!: string;

  @ApiProperty({
    maxLength: LOAD_PROGRAM_MAX,
    example: '134 °C · 4 min (envuelto)',
  })
  @IsString({ message: 'Escribe el programa del ciclo.' })
  @TextMaxLength(LOAD_PROGRAM_MAX)
  program!: string;

  @ApiProperty({
    minimum: 0.1,
    maximum: LOAD_DURATION_MAX_MINUTES,
    description: 'Tiempo de esterilización (min, un decimal).',
  })
  @Type(() => Number)
  @IsNumber(
    { maxDecimalPlaces: 1 },
    { message: 'El tiempo debe ser un número con un decimal como mucho.' },
  )
  @Min(0.1, {
    message: `El tiempo va de 0,1 a ${LOAD_DURATION_MAX_MINUTES} minutos.`,
  })
  @Max(LOAD_DURATION_MAX_MINUTES, {
    message: `El tiempo va de 0,1 a ${LOAD_DURATION_MAX_MINUTES} minutos.`,
  })
  durationMinutes!: number;

  @ApiProperty({
    minimum: LOAD_TEMPERATURE_MIN_C,
    maximum: LOAD_TEMPERATURE_MAX_C,
    description: 'Temperatura (°C, un decimal).',
  })
  @Type(() => Number)
  @IsNumber(
    { maxDecimalPlaces: 1 },
    { message: 'La temperatura debe ser un número con un decimal como mucho.' },
  )
  @Min(LOAD_TEMPERATURE_MIN_C, {
    message: `La temperatura va de ${LOAD_TEMPERATURE_MIN_C} a ${LOAD_TEMPERATURE_MAX_C} °C.`,
  })
  @Max(LOAD_TEMPERATURE_MAX_C, {
    message: `La temperatura va de ${LOAD_TEMPERATURE_MIN_C} a ${LOAD_TEMPERATURE_MAX_C} °C.`,
  })
  temperatureC!: number;

  @ApiPropertyOptional({
    type: Number,
    nullable: true,
    minimum: 0,
    maximum: LOAD_PRESSURE_MAX_BAR,
    description: 'Presión (bar, dos decimales). Opcional.',
  })
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @Type(() => Number)
  @IsNumber(
    { maxDecimalPlaces: 2 },
    { message: 'La presión debe ser un número con dos decimales como mucho.' },
  )
  @Min(0, { message: `La presión va de 0 a ${LOAD_PRESSURE_MAX_BAR} bar.` })
  @Max(LOAD_PRESSURE_MAX_BAR, {
    message: `La presión va de 0 a ${LOAD_PRESSURE_MAX_BAR} bar.`,
  })
  pressureBar?: number | null;

  @ApiProperty({
    enum: STERILIZATION_CHECK_RESULTS,
    enumName: 'SterilizationCheckResult',
    description:
      'Parámetros físicos del ciclo (los del registro del equipo). FAIL deja la carga REJECTED.',
  })
  @IsIn(STERILIZATION_CHECK_RESULTS, {
    message: 'El resultado de los parámetros físicos no es válido.',
  })
  physicalResult!: SterilizationCheckCode;

  @ApiProperty({
    enum: STERILIZATION_CHECK_RESULTS,
    enumName: 'SterilizationCheckResult',
    description: 'Indicador químico. FAIL deja la carga REJECTED.',
  })
  @IsIn(STERILIZATION_CHECK_RESULTS, {
    message: 'El resultado del indicador químico no es válido.',
  })
  chemicalResult!: SterilizationCheckCode;

  @ApiPropertyOptional({
    enum: STERILIZATION_BI_AT_CREATION,
    description:
      'Indicador biológico: NOT_RUN (no va en esta carga) o PENDING (en incubación). Sin él, NOT_RUN. La lectura va después (POST …/biological-result).',
  })
  @IsOptional()
  @IsIn(STERILIZATION_BI_AT_CREATION, {
    message: 'El indicador biológico al registrar es NOT_RUN o PENDING.',
  })
  biologicalResult?: 'NOT_RUN' | 'PENDING';

  @ApiPropertyOptional({
    description:
      'Lleva implantables (no se libera sin biológico NEGATIVE). Sin él, false.',
  })
  @IsOptional()
  @IsBoolean({ message: 'containsImplants debe ser verdadero o falso.' })
  containsImplants?: boolean;

  @ApiProperty({ minimum: 1, maximum: LOAD_PACKAGES_MAX })
  @Type(() => Number)
  @IsInt({ message: 'El número de paquetes debe ser un entero.' })
  @Min(1, { message: `El número de paquetes va de 1 a ${LOAD_PACKAGES_MAX}.` })
  @Max(LOAD_PACKAGES_MAX, {
    message: `El número de paquetes va de 1 a ${LOAD_PACKAGES_MAX}.`,
  })
  packageCount!: number;

  @ApiProperty({
    maxLength: LOAD_CONTENTS_MAX,
    description: `Contenido de los paquetes. ${NO_PATIENT_DATA}`,
  })
  @IsString({ message: 'Describe el contenido de los paquetes.' })
  @TextMaxLength(LOAD_CONTENTS_MAX)
  contents!: string;

  @ApiPropertyOptional({
    type: String,
    nullable: true,
    example: '2027-03-21',
    description: `Vencimiento del paquete (AAAA-MM-DD): desde el día del ciclo hasta un año. Sin él, el día del ciclo + ${DEFAULT_SHELF_LIFE_DAYS} días.`,
  })
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @Matches(DAY, { message: 'El vencimiento debe ser una fecha (AAAA-MM-DD).' })
  expiresOn?: string | null;
}

export class RejectLoadDto {
  @ApiProperty({
    maxLength: REJECTION_REASON_MAX,
    description: NO_PATIENT_DATA,
  })
  @IsString({ message: 'Escribe el motivo del rechazo.' })
  @TextMaxLength(REJECTION_REASON_MAX)
  reason!: string;
}

export class BiologicalResultDto {
  @ApiProperty({
    enum: STERILIZATION_BI_READINGS,
    description: 'Lectura del indicador biológico.',
  })
  @IsIn(STERILIZATION_BI_READINGS, {
    message: 'El resultado del biológico es NEGATIVE o POSITIVE.',
  })
  result!: SterilizationBiReading;

  @ApiPropertyOptional({
    type: String,
    nullable: true,
    maxLength: CORRECTION_REASON_MAX,
    description:
      'Obligatorio si ya había lectura (corrección). Queda en el evento de auditoría.',
  })
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsString()
  @TextMaxLength(CORRECTION_REASON_MAX)
  correctionReason?: string | null;
}

export class LoadReleaseBlockerDto {
  @ApiProperty({ example: 'LOAD_IMPLANTS_NEED_NEGATIVE_BI' }) code!: string;
  @ApiProperty() message!: string;
}

export class LoadDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({
    example: 'S1-A1-125',
    description: 'Código de la etiqueta (S<sede>-A<autoclave>-<nº de carga>).',
  })
  code!: string;
  @ApiProperty({ format: 'uuid' }) locationId!: string;
  @ApiProperty() locationName!: string;
  @ApiProperty({
    example: 'America/Caracas',
    description: 'Zona IANA de la sede.',
  })
  timeZone!: string;
  @ApiProperty({ format: 'uuid' }) sterilizerId!: string;
  @ApiProperty() sterilizerName!: string;
  @ApiProperty({ example: 'A1' }) sterilizerCode!: string;
  @ApiProperty({ description: 'Correlativo por autoclave.' })
  loadNumber!: number;
  @ApiProperty({ format: 'date-time' }) startedAt!: string;
  @ApiProperty() program!: string;
  @ApiProperty() durationMinutes!: number;
  @ApiProperty() temperatureC!: number;
  @ApiProperty({ type: Number, nullable: true }) pressureBar!: number | null;
  @ApiProperty({
    enum: STERILIZATION_CHECK_RESULTS,
    enumName: 'SterilizationCheckResult',
  })
  physicalResult!: SterilizationCheckCode;
  @ApiProperty({
    enum: STERILIZATION_CHECK_RESULTS,
    enumName: 'SterilizationCheckResult',
  })
  chemicalResult!: SterilizationCheckCode;
  @ApiProperty({
    enum: STERILIZATION_BI_RESULTS,
    enumName: 'SterilizationBiResult',
  })
  biologicalResult!: SterilizationBiCode;
  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  biologicalResultAt!: string | null;
  @ApiProperty({ type: String, nullable: true }) biologicalResultByName!:
    string | null;
  @ApiProperty() containsImplants!: boolean;
  @ApiProperty() packageCount!: number;
  @ApiProperty() contents!: string;
  @ApiProperty({
    example: '2027-03-21',
    description: 'Vencimiento del paquete (AAAA-MM-DD).',
  })
  expiresOn!: string;
  @ApiProperty({ description: 'Hoy (en la sede) es posterior al vencimiento.' })
  expired!: boolean;
  @ApiProperty({
    enum: STERILIZATION_LOAD_STATUSES,
    enumName: 'SterilizationLoadStatus',
  })
  status!: SterilizationLoadStatusCode;
  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  decidedAt!: string | null;
  @ApiProperty({ type: String, nullable: true }) decidedByName!: string | null;
  @ApiProperty({ type: String, nullable: true }) rejectionReason!:
    string | null;
  @ApiProperty({
    format: 'uuid',
    description: 'Responsable: quien la registró.',
  })
  createdById!: string;
  @ApiProperty({ type: String, nullable: true }) createdByName!: string | null;
  @ApiProperty({ format: 'date-time' }) createdAt!: string;
  @ApiProperty({ description: 'Paquetes de la carga anotados en citas.' })
  usesCount!: number;
  @ApiProperty({ description: 'En cuarentena y ya se puede liberar.' })
  releasable!: boolean;
  @ApiProperty({
    type: LoadReleaseBlockerDto,
    nullable: true,
    description:
      'En cuarentena sin poder liberarse: por qué (código y mensaje).',
  })
  releaseBlocker!: LoadReleaseBlockerDto | null;
}

export class BiWarningDto {
  @ApiProperty({ format: 'uuid' }) locationId!: string;
  @ApiProperty() locationName!: string;
  @ApiProperty({
    description:
      'La sede pasó más de `maxDays` días sin un biológico NEGATIVO (o, sin ninguno, desde su primera carga).',
  })
  overdue!: boolean;
  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  lastNegativeAt!: string | null;
  @ApiProperty({ type: Number, nullable: true }) daysWithoutNegative!:
    number | null;
  @ApiProperty() maxDays!: number;
}

export class LoadListDto {
  @ApiProperty({ type: [LoadDto], description: 'Lo último primero.' })
  items!: LoadDto[];
  @ApiProperty() total!: number;
  @ApiProperty() page!: number;
  @ApiProperty() pageSize!: number;
  @ApiProperty({
    type: [BiWarningDto],
    description: 'Una por sede consultada con autoclaves activos.',
  })
  biWarnings!: BiWarningDto[];
}

// ---------------------------------------------------------------------------
// Paquetes usados y afectados
// ---------------------------------------------------------------------------

export class RegisterPackageUseDto {
  @ApiProperty({
    format: 'uuid',
    description: 'La cita (fija el paciente y la sede).',
  })
  @IsUUID('all', { message: 'appointmentId debe ser un UUID.' })
  appointmentId!: string;

  @ApiProperty({
    example: 'S1-A1-125',
    description:
      'Código de la etiqueta, escrito o escaneado. De la sede de la cita (otra sede u otra clínica: 404).',
  })
  @IsString({ message: 'Escribe o escanea el código de la etiqueta.' })
  @TextMaxLength(40)
  code!: string;

  @ApiPropertyOptional({
    type: String,
    nullable: true,
    maxLength: PACKAGE_DESCRIPTION_MAX,
    example: 'Kit de exodoncia',
  })
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsString()
  @TextMaxLength(PACKAGE_DESCRIPTION_MAX)
  packageDescription?: string | null;
}

export class PackageUsesQueryDto {
  @ApiPropertyOptional({ format: 'uuid', description: 'Los de esta cita.' })
  @IsOptional()
  @IsUUID('all', { message: 'appointmentId debe ser un UUID.' })
  appointmentId?: string;

  @ApiPropertyOptional({
    format: 'uuid',
    description: 'Los de este paciente (todas sus citas).',
  })
  @IsOptional()
  @IsUUID('all', { message: 'patientId debe ser un UUID.' })
  patientId?: string;
}

export class PackageUseDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ format: 'uuid' }) loadId!: string;
  @ApiProperty({ example: 'S1-A1-125' }) code!: string;
  @ApiProperty({ example: 125 }) loadNumber!: number;
  @ApiProperty({
    format: 'date-time',
    description: 'Inicio del ciclo de la carga.',
  })
  loadStartedAt!: string;
  @ApiProperty({
    enum: STERILIZATION_LOAD_STATUSES,
    enumName: 'SterilizationLoadStatus',
    description:
      'Estado ACTUAL de la carga (un biológico positivo posterior la rechaza).',
  })
  loadStatus!: SterilizationLoadStatusCode;
  @ApiProperty({
    enum: STERILIZATION_BI_RESULTS,
    enumName: 'SterilizationBiResult',
  })
  loadBiologicalResult!: SterilizationBiCode;
  @ApiProperty() sterilizerName!: string;
  @ApiProperty({ example: 'America/Caracas' }) timeZone!: string;
  @ApiProperty({ type: String, nullable: true }) packageDescription!:
    string | null;
  @ApiProperty({ format: 'uuid' }) appointmentId!: string;
  @ApiProperty({ format: 'date-time' }) appointmentStart!: string;
  @ApiProperty({ format: 'uuid' }) patientId!: string;
  @ApiProperty({ format: 'uuid' }) createdById!: string;
  @ApiProperty({ type: String, nullable: true }) createdByName!: string | null;
  @ApiProperty({ format: 'date-time' }) createdAt!: string;
}

export class PackageUseListDto {
  @ApiProperty({
    type: [PackageUseDto],
    description: 'Por la cita más reciente primero.',
  })
  items!: PackageUseDto[];
}

export class AffectedUseDto extends PackageUseDto {
  @ApiProperty() patientName!: string;
  @ApiProperty({
    description: 'Paciente archivado o fusionado: hay que localizarlo igual.',
  })
  patientArchived!: boolean;
  @ApiProperty({ type: String, nullable: true }) patientPhone!: string | null;
}

export class AffectedWindowDto {
  @ApiProperty({
    type: Number,
    nullable: true,
    description:
      'Último biológico NEGATIVO anterior (excluido); null = desde la primera carga.',
  })
  afterLoadNumber!: number | null;
  @ApiProperty({
    type: Number,
    nullable: true,
    description: 'Siguiente biológico NEGATIVO (excluido); null = hasta hoy.',
  })
  beforeLoadNumber!: number | null;
}

export class AffectedDto {
  @ApiProperty({ type: LoadDto }) load!: LoadDto;
  @ApiProperty({ type: AffectedWindowDto }) window!: AffectedWindowDto;
  @ApiProperty() patientsCount!: number;
  @ApiProperty() appointmentsCount!: number;
  @ApiProperty({
    type: [AffectedUseDto],
    description: 'Por la fecha de la cita.',
  })
  items!: AffectedUseDto[];
}
