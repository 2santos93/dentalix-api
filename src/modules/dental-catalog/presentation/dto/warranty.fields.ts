import { applyDecorators } from '@nestjs/common';
import { ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import {
  WARRANTY_CONDITIONS_MAX,
  WARRANTY_CONDITIONS_MESSAGE,
  WARRANTY_MONTHS_MAX,
  WARRANTY_MONTHS_MESSAGE,
} from '../../application/use-cases/create-catalog-item.use-case';

/**
 * DX-217: garantía de las altas y ediciones del catálogo. En la edición, sin
 * el campo no cambia y null la quita.
 */
export function WarrantyMonthsField(): PropertyDecorator {
  return applyDecorators(
    ApiPropertyOptional({
      type: 'integer',
      nullable: true,
      minimum: 0,
      maximum: WARRANTY_MONTHS_MAX,
      description:
        'DX-217: garantía en meses desde que se realiza el procedimiento; null o 0 = sin garantía. Con ella vigente, repetirlo no se cobra.',
    }),
    IsOptional(),
    IsInt({ message: WARRANTY_MONTHS_MESSAGE }),
    Min(0, { message: WARRANTY_MONTHS_MESSAGE }),
    Max(WARRANTY_MONTHS_MAX, { message: WARRANTY_MONTHS_MESSAGE }),
  );
}

export function WarrantyConditionsField(): PropertyDecorator {
  return applyDecorators(
    ApiPropertyOptional({
      type: String,
      nullable: true,
      maxLength: WARRANTY_CONDITIONS_MAX,
      description:
        'DX-217: condiciones de la garantía; se leen junto a su vencimiento en el plan.',
    }),
    IsOptional(),
    IsString(),
    MaxLength(WARRANTY_CONDITIONS_MAX, {
      message: WARRANTY_CONDITIONS_MESSAGE,
    }),
  );
}
