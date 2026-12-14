import { applyDecorators } from '@nestjs/common';
import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsDivisibleBy, IsInt, IsOptional, Max, Min } from 'class-validator';
import {
  CATALOG_DURATION_MAX,
  CATALOG_DURATION_MESSAGE,
  CATALOG_DURATION_MIN,
  CATALOG_DURATION_STEP,
} from '../../application/use-cases/create-catalog-item.use-case';

/**
 * DX-283-bis: `durationMinutes` de las altas y ediciones del catálogo. null
 * (o sin el campo en el alta) = sin duración; en la edición, sin el campo no
 * cambia y null la quita.
 */
export function DurationMinutesField(): PropertyDecorator {
  return applyDecorators(
    ApiPropertyOptional({
      type: 'integer',
      nullable: true,
      minimum: CATALOG_DURATION_MIN,
      maximum: CATALOG_DURATION_MAX,
      multipleOf: CATALOG_DURATION_STEP,
      description:
        'DX-283-bis: duración del procedimiento en minutos (múltiplo de 5 entre 5 y 480); null = sin duración. «Agendar visita» suma la de los ítems de la visita para sugerir la del hueco.',
    }),
    IsOptional(),
    IsInt({ message: CATALOG_DURATION_MESSAGE }),
    Min(CATALOG_DURATION_MIN, { message: CATALOG_DURATION_MESSAGE }),
    Max(CATALOG_DURATION_MAX, { message: CATALOG_DURATION_MESSAGE }),
    IsDivisibleBy(CATALOG_DURATION_STEP, {
      message: CATALOG_DURATION_MESSAGE,
    }),
  );
}
