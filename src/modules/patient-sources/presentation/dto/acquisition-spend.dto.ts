import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsNumber,
  IsOptional,
  IsUUID,
  Matches,
  Max,
  Min,
  ValidateNested,
} from 'class-validator';
import { CURRENCY_CODE_MESSAGE } from '../../../../shared/money/currency-messages';
import {
  ACQUISITION_SPEND_MAX,
  ACQUISITION_SPEND_MAX_ITEMS,
  ACQUISITION_SPEND_MESSAGES,
} from '../../domain/acquisition-spend';

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;

export class AcquisitionSpendQueryDto {
  @ApiProperty({ example: '2026-10', description: 'Mes AAAA-MM.' })
  @Matches(MONTH, { message: ACQUISITION_SPEND_MESSAGES.month })
  month!: string;

  @ApiPropertyOptional({
    format: 'uuid',
    description:
      'La inversión de esa sede. Sin él, la de toda la clínica (403 a quien no ve todas las sedes).',
  })
  @IsOptional()
  @IsUUID('all', { message: 'locationId debe ser un UUID.' })
  locationId?: string;
}

export class AcquisitionSpendLineDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID('all', { message: 'sourceId debe ser un UUID.' })
  sourceId!: string;

  @ApiProperty({
    minimum: 0,
    maximum: ACQUISITION_SPEND_MAX,
    example: 300,
    description: '0 = sin inversión ese mes.',
  })
  @IsNumber(
    { allowNaN: false, allowInfinity: false, maxDecimalPlaces: 2 },
    { message: 'amount debe ser un importe con hasta 2 decimales.' },
  )
  @Min(0, { message: 'amount no puede ser negativo.' })
  @Max(ACQUISITION_SPEND_MAX, { message: 'amount es demasiado grande.' })
  amount!: number;

  @ApiProperty({ description: 'ISO 4217' })
  @Matches(/^[A-Z]{3}$/, {
    message: CURRENCY_CODE_MESSAGE,
  })
  currency!: string;
}

export class SaveAcquisitionSpendsDto {
  @ApiProperty({ example: '2026-10', description: 'Mes AAAA-MM.' })
  @Matches(MONTH, { message: ACQUISITION_SPEND_MESSAGES.month })
  month!: string;

  @ApiPropertyOptional({
    type: String,
    format: 'uuid',
    nullable: true,
    description: 'La sede; sin ella (o null), toda la clínica.',
  })
  @IsOptional()
  @IsUUID('all', { message: 'locationId debe ser un UUID.' })
  locationId?: string | null;

  @ApiProperty({
    type: [AcquisitionSpendLineDto],
    maxItems: ACQUISITION_SPEND_MAX_ITEMS,
    description:
      'Las fuentes que se guardan, cada una una sola vez. Las que no vienen se quedan como están.',
  })
  @IsArray()
  @ArrayMaxSize(ACQUISITION_SPEND_MAX_ITEMS)
  @ValidateNested({ each: true })
  @Type(() => AcquisitionSpendLineDto)
  items!: AcquisitionSpendLineDto[];
}

export class AcquisitionSpendItemDto {
  @ApiProperty({ format: 'uuid' }) sourceId!: string;
  @ApiProperty({ example: 'Instagram' }) name!: string;
  @ApiProperty() isActive!: boolean;
  @ApiProperty({
    type: Number,
    nullable: true,
    description: 'null = nada anotado ese mes.',
  })
  amount!: number | null;
  @ApiProperty({ type: String, nullable: true })
  currency!: string | null;
}

export class AcquisitionSpendMonthDto {
  @ApiProperty({ example: '2026-10' }) month!: string;
  @ApiProperty({
    type: String,
    format: 'uuid',
    nullable: true,
    description: 'null = toda la clínica.',
  })
  locationId!: string | null;
  @ApiProperty({
    description:
      'La moneda por defecto de una línea nueva: la de la sede o, sin ella, la de la principal.',
  })
  currency!: string;
  @ApiProperty({
    type: [AcquisitionSpendItemDto],
    description:
      'Las fuentes activas y las desactivadas con algo anotado ese mes.',
  })
  items!: AcquisitionSpendItemDto[];
}
