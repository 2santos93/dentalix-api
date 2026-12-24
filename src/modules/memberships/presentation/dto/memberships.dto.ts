import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { MembershipChargeKind, MembershipInterval } from '@prisma/client';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsEnum,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { CURRENCY_CODE_MESSAGE } from '../../../../shared/money/currency-messages';
import {
  IsNonNegativeMoney,
  IsPositiveMoney,
  MONEY_MAX,
} from '../../../../shared/validation/bounded-decimal';
import {
  MEMBERSHIP_BENEFITS_MAX,
  MEMBERSHIP_GRACE_MAX,
  MEMBERSHIP_NAME_MAX,
  MEMBERSHIP_QUANTITY_MAX,
  MEMBERSHIP_REASON_MAX,
  MEMBERSHIP_REASON_MIN,
  MEMBERSHIP_TERM_MAX,
} from '../../domain/membership-rules';

const trimmed = Transform(({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value,
);
const NAME_MESSAGE = `El nombre del plan debe tener entre 1 y ${MEMBERSHIP_NAME_MAX} caracteres.`;
const QUANTITY_MESSAGE = `La cantidad por año debe ser un número entero entre 1 y ${MEMBERSHIP_QUANTITY_MAX}.`;
const PERCENT_MESSAGE =
  'El descuento debe estar entre 0 y 100, con 2 decimales como mucho.';
const TERM_MESSAGE = `La permanencia mínima debe estar entre 0 y ${MEMBERSHIP_TERM_MAX} meses.`;
const GRACE_MESSAGE = `Los días de gracia deben estar entre 0 y ${MEMBERSHIP_GRACE_MAX}.`;
const REASON_MESSAGE = `El motivo debe tener entre ${MEMBERSHIP_REASON_MIN} y ${MEMBERSHIP_REASON_MAX} caracteres.`;
const DAY = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const MONTH = /^20\d{2}-(0[1-9]|1[0-2])$/;
const STATUSES = ['ACTIVE', 'PAST_DUE', 'ENDED'] as const;

export class MembershipBenefitInputDto {
  @ApiProperty({ format: 'uuid', description: 'Prestación del catálogo' })
  @IsUUID('all', { message: 'La prestación no es válida.' })
  catalogItemId!: string;

  @ApiProperty({
    type: 'integer',
    minimum: 1,
    maximum: MEMBERSHIP_QUANTITY_MAX,
  })
  @IsInt({ message: QUANTITY_MESSAGE })
  @Min(1, { message: QUANTITY_MESSAGE })
  @Max(MEMBERSHIP_QUANTITY_MAX, { message: QUANTITY_MESSAGE })
  quantityPerYear!: number;
}

/** El plan entero: el alta y la edición llevan los mismos campos. */
export class SaveMembershipPlanDto {
  @ApiProperty({ minLength: 1, maxLength: MEMBERSHIP_NAME_MAX })
  @trimmed
  @IsString({ message: NAME_MESSAGE })
  @MinLength(1, { message: NAME_MESSAGE })
  @MaxLength(MEMBERSHIP_NAME_MAX, { message: NAME_MESSAGE })
  name!: string;

  @ApiProperty({
    description: 'Código ISO 4217 de 3 letras. Con socios, no cambia.',
  })
  @IsString({ message: CURRENCY_CODE_MESSAGE })
  @Matches(/^[A-Z]{3}$/, { message: CURRENCY_CODE_MESSAGE })
  currency!: string;

  @ApiProperty({
    enum: MembershipInterval,
    enumName: 'MembershipInterval',
    description: 'Con socios, no cambia.',
  })
  @IsEnum(MembershipInterval, { message: 'La periodicidad no es válida.' })
  interval!: MembershipInterval;

  @ApiProperty({
    maximum: MONEY_MAX,
    description: 'Cuota de cada periodo, mayor que 0. Con socios, no cambia.',
  })
  @IsPositiveMoney()
  fee!: number;

  @ApiProperty({ minimum: 0, maximum: MONEY_MAX, description: '0 = sin ella' })
  @IsNonNegativeMoney()
  signupFee!: number;

  @ApiProperty({ type: 'integer', minimum: 0, maximum: MEMBERSHIP_TERM_MAX })
  @IsInt({ message: TERM_MESSAGE })
  @Min(0, { message: TERM_MESSAGE })
  @Max(MEMBERSHIP_TERM_MAX, { message: TERM_MESSAGE })
  minimumTermMonths!: number;

  @ApiProperty({
    minimum: 0,
    maximum: 100,
    description:
      'Descuento general en lo que no está incluido. No se aplica a las prestaciones que no admiten descuentos.',
  })
  @IsNumber({ maxDecimalPlaces: 2 }, { message: PERCENT_MESSAGE })
  @Min(0, { message: PERCENT_MESSAGE })
  @Max(100, { message: PERCENT_MESSAGE })
  discountPercent!: number;

  @ApiProperty({
    type: 'integer',
    minimum: 0,
    maximum: MEMBERSHIP_GRACE_MAX,
    description:
      'Días completos tras el vencimiento de una cuota antes de contar como en mora.',
  })
  @IsInt({ message: GRACE_MESSAGE })
  @Min(0, { message: GRACE_MESSAGE })
  @Max(MEMBERSHIP_GRACE_MAX, { message: GRACE_MESSAGE })
  graceDays!: number;

  @ApiProperty({ description: 'Desactivado no admite socios nuevos.' })
  @IsBoolean({ message: 'Indica si el plan está activo.' })
  active!: boolean;

  @ApiProperty({
    type: [MembershipBenefitInputDto],
    maxItems: MEMBERSHIP_BENEFITS_MAX,
    description:
      'Prestaciones incluidas cada año. Cambiarlas solo afecta a las altas nuevas.',
  })
  @IsArray({ message: 'Las prestaciones incluidas no son válidas.' })
  @ArrayMaxSize(MEMBERSHIP_BENEFITS_MAX, {
    message: `Un plan admite ${MEMBERSHIP_BENEFITS_MAX} prestaciones incluidas como mucho.`,
  })
  @ValidateNested({ each: true })
  @Type(() => MembershipBenefitInputDto)
  benefits!: MembershipBenefitInputDto[];
}

export class ListMembershipPlansQueryDto {
  @ApiPropertyOptional({ description: 'Con `true`, también los desactivados.' })
  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    value === 'true' ? true : value === 'false' ? false : value,
  )
  @IsBoolean({ message: 'includeInactive debe ser true o false.' })
  includeInactive?: boolean;
}

export class MembershipPlanBenefitDto {
  @ApiProperty({ format: 'uuid' }) catalogItemId!: string;
  @ApiProperty({ example: 'Limpieza dental' }) label!: string;
  @ApiProperty({ type: 'integer' }) quantityPerYear!: number;
}

export class MembershipPlanDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ example: 'Sonrisa al día' }) name!: string;
  @ApiProperty() currency!: string;
  @ApiProperty({ enum: MembershipInterval, enumName: 'MembershipInterval' })
  interval!: MembershipInterval;
  @ApiProperty() fee!: number;
  @ApiProperty() signupFee!: number;
  @ApiProperty({ type: 'integer' }) minimumTermMonths!: number;
  @ApiProperty() discountPercent!: number;
  @ApiProperty({ type: 'integer' }) graceDays!: number;
  @ApiProperty() active!: boolean;
  @ApiProperty({
    description:
      'Tuvo o tiene socios: su cuota, moneda y periodicidad ya no cambian.',
  })
  hasMembers!: boolean;
  @ApiProperty({ type: 'integer', description: 'Socios hoy' })
  activeMembers!: number;
  @ApiProperty({ type: [MembershipPlanBenefitDto] })
  benefits!: MembershipPlanBenefitDto[];
}

export class EnrollPatientMembershipDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID('all', { message: 'El plan no es válido.' })
  planId!: string;
}

export class EndPatientMembershipDto {
  @ApiPropertyOptional({
    description:
      'Primer día sin plan (AAAA-MM-DD, día de la sede del alta). Sin él, hoy.',
  })
  @IsOptional()
  @IsString({ message: 'La fecha de baja no es válida.' })
  @Matches(DAY, { message: 'La fecha de baja no es válida.' })
  endsOn?: string;

  @ApiPropertyOptional({
    minLength: MEMBERSHIP_REASON_MIN,
    maxLength: MEMBERSHIP_REASON_MAX,
    description: 'Obligatorio en una baja anticipada.',
  })
  @IsOptional()
  @trimmed
  @IsString({ message: REASON_MESSAGE })
  @MinLength(MEMBERSHIP_REASON_MIN, { message: REASON_MESSAGE })
  @MaxLength(MEMBERSHIP_REASON_MAX, { message: REASON_MESSAGE })
  reason?: string;
}

export class VoidMembershipChargeDto {
  @ApiProperty({
    minLength: MEMBERSHIP_REASON_MIN,
    maxLength: MEMBERSHIP_REASON_MAX,
  })
  @trimmed
  @IsString({ message: REASON_MESSAGE })
  @MinLength(MEMBERSHIP_REASON_MIN, { message: REASON_MESSAGE })
  @MaxLength(MEMBERSHIP_REASON_MAX, { message: REASON_MESSAGE })
  reason!: string;
}

export class PatientMembershipBenefitDto extends MembershipPlanBenefitDto {
  @ApiProperty({ type: 'integer', description: 'Lo que queda este año' })
  remaining!: number;
}

export class PatientMembershipChargeDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ enum: MembershipChargeKind, enumName: 'MembershipChargeKind' })
  kind!: MembershipChargeKind;
  @ApiProperty({ type: 'integer', description: '0 = la primera' })
  sequence!: number;
  @ApiProperty({ example: '2027-03-10' }) dueOn!: string;
  @ApiProperty() amount!: number;
  @ApiProperty({ description: 'Lo que falta por pagar' }) balance!: number;
  @ApiProperty({ type: Date, nullable: true }) voidedAt!: Date | null;
  @ApiProperty({ type: String, nullable: true }) voidReason!: string | null;
}

export class PatientMembershipDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ format: 'uuid' }) patientId!: string;
  @ApiProperty({ format: 'uuid' }) planId!: string;
  @ApiProperty({ example: 'Sonrisa al día' }) planName!: string;
  @ApiProperty({ format: 'uuid' }) locationId!: string;
  @ApiProperty() locationName!: string;
  @ApiProperty({
    format: 'uuid',
    description: 'Plan de tratamiento donde se cobran sus cuotas',
  })
  feePlanId!: string;
  @ApiProperty() currency!: string;
  @ApiProperty({ enum: MembershipInterval, enumName: 'MembershipInterval' })
  interval!: MembershipInterval;
  @ApiProperty() fee!: number;
  @ApiProperty() signupFee!: number;
  @ApiProperty() discountPercent!: number;
  @ApiProperty({ type: 'integer' }) graceDays!: number;
  @ApiProperty({
    enum: STATUSES,
    enumName: 'MembershipStatus',
    description:
      'En mora (`PAST_DUE`) no se aplican ni las prestaciones incluidas ni el descuento; al pagar vuelve sola a `ACTIVE`.',
  })
  status!: (typeof STATUSES)[number];
  @ApiProperty({ example: '2027-03-10' }) startsOn!: string;
  @ApiProperty({ example: '2027-09-10' }) minimumTermEndsOn!: string;
  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Primer día sin plan',
  })
  endsOn!: string | null;
  @ApiProperty({ type: String, nullable: true }) endReason!: string | null;
  @ApiProperty() earlyEnd!: boolean;
  @ApiProperty({ type: String, nullable: true }) nextFeeDueOn!: string | null;
  @ApiProperty({ example: '2028-03-10' }) benefitsRenewOn!: string;
  @ApiProperty({ description: 'Lo que falta por pagar de sus cuotas' })
  balance!: number;
  @ApiProperty({ type: [PatientMembershipBenefitDto] })
  benefits!: PatientMembershipBenefitDto[];
  @ApiProperty({ type: [PatientMembershipChargeDto] })
  charges!: PatientMembershipChargeDto[];
}

/** Marca de la agenda y de «En clínica»; null si no es socio. */
export class MembershipFlagDto {
  @ApiProperty({ example: 'Sonrisa al día' }) planName!: string;
  @ApiProperty({ enum: ['ACTIVE', 'PAST_DUE'] })
  status!: 'ACTIVE' | 'PAST_DUE';
}

export class MembershipReportQueryDto {
  @ApiPropertyOptional({ description: 'AAAA-MM. Sin él, el mes en curso.' })
  @IsOptional()
  @IsString({ message: 'El mes no es válido.' })
  @Matches(MONTH, { message: 'El mes no es válido.' })
  month?: string;
}

export class MembershipReportRowDto {
  @ApiProperty({ format: 'uuid' }) locationId!: string;
  @ApiProperty() locationName!: string;
  @ApiProperty() currency!: string;
  @ApiProperty({
    type: 'integer',
    description: 'Socios al cierre del mes (hoy, en el mes en curso)',
  })
  active!: number;
  @ApiProperty({ type: 'integer', description: 'De ellos, en mora ahora' })
  pastDue!: number;
  @ApiProperty({ type: 'integer' }) joined!: number;
  @ApiProperty({ type: 'integer' }) left!: number;
  @ApiProperty({
    description: 'Cuotas de los activos llevadas a un mes (la anual, entre 12)',
  })
  monthlyRecurring!: number;
}

export class MembershipReportDto {
  @ApiProperty({ example: '2027-03' }) month!: string;
  @ApiProperty({
    type: [MembershipReportRowDto],
    description: 'Una fila por sede y moneda',
  })
  rows!: MembershipReportRowDto[];
}
