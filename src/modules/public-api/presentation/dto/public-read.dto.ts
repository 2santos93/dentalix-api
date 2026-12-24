import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { AppointmentStatus, PaymentMethod } from '@prisma/client';
import { Type } from 'class-transformer';
import {
  IsEnum,
  IsISO8601,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { MAX_OPENINGS_RANGE_DAYS } from '../../../appointments/domain/openings';

export const DEFAULT_PAGE = 50;
const MAX_PAGE = 100;
const INSTANT = /T.*(Z|[+-]\d{2}:\d{2})$/;
const INSTANT_MESSAGE =
  'Usa una fecha con hora y zona horaria, como 2027-03-01T00:00:00-04:00.';
const CIVIL_DATE = /^\d{4}-\d{2}-\d{2}$/;
const CIVIL_DATE_MESSAGE = 'La fecha tiene que tener el formato AAAA-MM-DD';
const LOCATION_MESSAGE = 'La sede no es válida';

export class PublicApiPageQueryDto {
  @ApiPropertyOptional({
    minimum: 1,
    maximum: MAX_PAGE,
    description: `Registros por página (${DEFAULT_PAGE} si no se indica).`,
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: `\`limit\` va de 1 a ${MAX_PAGE}` })
  @Min(1, { message: `\`limit\` va de 1 a ${MAX_PAGE}` })
  @Max(MAX_PAGE, { message: `\`limit\` va de 1 a ${MAX_PAGE}` })
  limit?: number;

  @ApiPropertyOptional({
    maxLength: 200,
    description: 'El `nextCursor` de la página anterior.',
  })
  @IsOptional()
  @IsString({ message: 'El cursor no es válido.' })
  @MaxLength(200, { message: 'El cursor no es válido.' })
  cursor?: string;
}

export class PublicApiPatientsQueryDto extends PublicApiPageQueryDto {
  @ApiPropertyOptional({
    type: String,
    format: 'date-time',
    description: 'Solo los modificados desde este instante.',
  })
  @IsOptional()
  @MaxLength(40, { message: INSTANT_MESSAGE })
  @IsISO8601({ strict: true }, { message: INSTANT_MESSAGE })
  @Matches(INSTANT, { message: INSTANT_MESSAGE })
  updatedSince?: string;
}

export class PublicApiPaymentsQueryDto extends PublicApiPageQueryDto {
  @ApiPropertyOptional({
    type: String,
    format: 'date-time',
    example: '2027-03-01T00:00:00-04:00',
    description: 'Desde este instante, incluido.',
  })
  @IsOptional()
  @MaxLength(40, { message: INSTANT_MESSAGE })
  @IsISO8601({ strict: true }, { message: INSTANT_MESSAGE })
  @Matches(INSTANT, { message: INSTANT_MESSAGE })
  from?: string;

  @ApiPropertyOptional({
    type: String,
    format: 'date-time',
    example: '2027-04-01T00:00:00-04:00',
    description: 'Hasta este instante, sin incluirlo.',
  })
  @IsOptional()
  @MaxLength(40, { message: INSTANT_MESSAGE })
  @IsISO8601({ strict: true }, { message: INSTANT_MESSAGE })
  @Matches(INSTANT, { message: INSTANT_MESSAGE })
  to?: string;

  @ApiPropertyOptional({
    format: 'uuid',
    description: 'Una sede. Sin ella, todas las de la clave.',
  })
  @IsOptional()
  @IsUUID('all', { message: LOCATION_MESSAGE })
  locationId?: string;
}

export class PublicApiAppointmentsQueryDto extends PublicApiPaymentsQueryDto {
  @ApiPropertyOptional({
    enum: AppointmentStatus,
    enumName: 'AppointmentStatus',
  })
  @IsOptional()
  @IsEnum(AppointmentStatus, { message: 'El estado no es válido' })
  status?: AppointmentStatus;

  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID('all', { message: 'El paciente no es válido' })
  patientId?: string;
}

export class PublicApiAvailabilityQueryDto {
  @ApiProperty({
    format: 'uuid',
    description: 'Quien atiende (`GET /public/v1/locations`).',
  })
  @IsUUID('all', { message: 'El profesional no es válido' })
  providerId!: string;

  @ApiProperty({ format: 'uuid' })
  @IsUUID('all', { message: LOCATION_MESSAGE })
  locationId!: string;

  @ApiProperty({
    example: '2027-03-01',
    description: 'Primer día, en la zona horaria de la sede.',
  })
  @Matches(CIVIL_DATE, { message: CIVIL_DATE_MESSAGE })
  from!: string;

  @ApiProperty({
    example: '2027-03-07',
    description: `Último día, incluido. Como mucho ${MAX_OPENINGS_RANGE_DAYS} días.`,
  })
  @Matches(CIVIL_DATE, { message: CIVIL_DATE_MESSAGE })
  to!: string;

  @ApiProperty({ minimum: 5, maximum: 480, example: 30 })
  @Type(() => Number)
  @IsInt({ message: 'La duración va de 5 a 480 minutos' })
  @Min(5, { message: 'La duración va de 5 a 480 minutos' })
  @Max(480, { message: 'La duración va de 5 a 480 minutos' })
  durationMinutes!: number;
}

export class PublicApiRefDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty()
  name!: string;
}

export class PublicApiAppointmentDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ type: String, format: 'date-time' })
  start!: Date;

  @ApiProperty({ type: String, format: 'date-time' })
  end!: Date;

  @ApiProperty({ enum: AppointmentStatus, enumName: 'AppointmentStatus' })
  status!: AppointmentStatus;

  @ApiProperty({ format: 'uuid' })
  patientId!: string;

  @ApiProperty({ format: 'uuid' })
  providerId!: string;

  @ApiProperty({ type: PublicApiRefDto })
  location!: PublicApiRefDto;

  @ApiProperty({ type: PublicApiRefDto, nullable: true })
  appointmentType!: PublicApiRefDto | null;

  @ApiProperty({ type: String, format: 'date-time' })
  createdAt!: Date;

  @ApiProperty({ type: String, format: 'date-time' })
  updatedAt!: Date;
}

export class PublicApiPatientDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ description: 'Número de paciente en la clínica.' })
  patientCode!: number;

  @ApiProperty({ example: 'Ana' })
  firstName!: string;

  @ApiProperty({ example: 'Rivas' })
  lastName!: string;

  @ApiProperty({ type: String, nullable: true })
  phone!: string | null;

  @ApiProperty({ type: String, nullable: true, example: 'ana@example.com' })
  email!: string | null;

  @ApiProperty({ type: String, format: 'date-time' })
  createdAt!: Date;

  @ApiProperty({ type: String, format: 'date-time' })
  updatedAt!: Date;
}

const PAYMENT_STATUSES = ['ACTIVE', 'VOIDED'] as const;

export class PublicApiPaymentDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({
    example: '45.00',
    description: 'Texto con dos decimales, para no perder precisión.',
  })
  amount!: string;

  @ApiProperty({ description: 'Código ISO 4217.' })
  currency!: string;

  @ApiProperty({ type: String, format: 'date-time' })
  paidAt!: Date;

  @ApiProperty({
    enum: PaymentMethod,
    enumName: 'PaymentMethod',
    nullable: true,
  })
  method!: PaymentMethod | null;

  @ApiProperty({ type: PublicApiRefDto, nullable: true })
  paymentMethod!: PublicApiRefDto | null;

  @ApiProperty({
    type: String,
    format: 'uuid',
    nullable: true,
    description: 'null en una venta de productos.',
  })
  patientId!: string | null;

  @ApiProperty({ type: PublicApiRefDto })
  location!: PublicApiRefDto;

  @ApiProperty({ enum: PAYMENT_STATUSES, enumName: 'PublicApiPaymentStatus' })
  status!: (typeof PAYMENT_STATUSES)[number];

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  voidedAt!: Date | null;

  @ApiProperty({ type: String, format: 'date-time' })
  createdAt!: Date;
}

const NEXT_CURSOR = {
  type: String,
  nullable: true,
  description: 'Para pedir la página siguiente; null en la última.',
} as const;

export class PublicApiAppointmentPageDto {
  @ApiProperty({ type: [PublicApiAppointmentDto] })
  data!: PublicApiAppointmentDto[];

  @ApiProperty(NEXT_CURSOR)
  nextCursor!: string | null;
}

export class PublicApiPatientPageDto {
  @ApiProperty({ type: [PublicApiPatientDto] })
  data!: PublicApiPatientDto[];

  @ApiProperty(NEXT_CURSOR)
  nextCursor!: string | null;
}

export class PublicApiPaymentPageDto {
  @ApiProperty({ type: [PublicApiPaymentDto] })
  data!: PublicApiPaymentDto[];

  @ApiProperty(NEXT_CURSOR)
  nextCursor!: string | null;
}

export class PublicApiLocationDto extends PublicApiRefDto {
  @ApiProperty({ example: 'America/Caracas' })
  timeZone!: string;

  @ApiProperty({
    type: [PublicApiRefDto],
    description: 'Quienes atienden en la sede.',
  })
  providers!: PublicApiRefDto[];
}

export class PublicApiOpeningDto {
  @ApiProperty({ type: String, format: 'date-time' })
  start!: Date;

  @ApiProperty({ type: String, format: 'date-time' })
  end!: Date;
}

export class PublicApiAvailabilityDto {
  @ApiProperty({ example: 'America/Caracas' })
  timeZone!: string;

  @ApiProperty({ type: [PublicApiOpeningDto] })
  openings!: PublicApiOpeningDto[];

  @ApiProperty({ description: 'Hay más huecos de los que se devuelven.' })
  truncated!: boolean;
}
