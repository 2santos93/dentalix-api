import { ApiProperty, OmitType } from '@nestjs/swagger';
import {
  ProductionByProcedureQueryDto,
  ProductionLocationOptionDto,
  ProductionProfessionalOptionDto,
} from './production-by-procedure.dto';

export class RedosQueryDto extends OmitType(ProductionByProcedureQueryDto, [
  'category',
] as const) {}

export class RedoWaivedAmountDto {
  @ApiProperty({ description: 'Código ISO 4217 de 3 letras.' })
  currency!: string;

  @ApiProperty()
  amount!: number;
}

export class RedoFiguresDto {
  @ApiProperty({ description: 'Tratamientos realizados en el período' })
  done!: number;

  @ApiProperty({
    description:
      'De ellos, los que tienen un retratamiento registrado (en cualquier fecha)',
  })
  redone!: number;

  @ApiProperty({
    type: Number,
    nullable: true,
    description: 'Rehechos ÷ realizados, en % (1 decimal); null sin realizados',
  })
  ratePercent!: number | null;

  @ApiProperty({
    type: [RedoWaivedAmountDto],
    description:
      'Valor no cobrado de esos retratamientos, por moneda y sin convertir',
  })
  waived!: RedoWaivedAmountDto[];
}

export class RedoProfessionalRowDto extends RedoFiguresDto {
  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  professionalId!: string | null;

  @ApiProperty({ type: String, nullable: true })
  professionalName!: string | null;
}

export class RedoProcedureRowDto extends RedoFiguresDto {
  @ApiProperty({ format: 'uuid' })
  catalogItemId!: string;

  @ApiProperty({ example: 'D2740' })
  code!: string;

  @ApiProperty({ example: 'Corona' })
  label!: string;
}

export class RedosFiltersDto {
  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  locationId!: string | null;

  @ApiProperty({ type: String, nullable: true })
  locationName!: string | null;

  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  professionalId!: string | null;

  @ApiProperty({ type: String, nullable: true })
  professionalName!: string | null;
}

export class RedosOptionsDto {
  @ApiProperty({ type: [ProductionLocationOptionDto] })
  locations!: ProductionLocationOptionDto[];

  @ApiProperty({ type: [ProductionProfessionalOptionDto] })
  professionals!: ProductionProfessionalOptionDto[];
}

export class RedosReportDto {
  @ApiProperty({ example: '2026-10-01' })
  from!: string;

  @ApiProperty({ example: '2026-10-31' })
  to!: string;

  @ApiProperty({ type: RedosFiltersDto })
  filters!: RedosFiltersDto;

  @ApiProperty({ type: RedosOptionsDto })
  options!: RedosOptionsDto;

  @ApiProperty({
    type: [RedoProfessionalRowDto],
    description:
      'Por quien realizó el tratamiento ORIGINAL; solo quien tiene rehechos',
  })
  byProfessional!: RedoProfessionalRowDto[];

  @ApiProperty({
    type: [RedoProcedureRowDto],
    description: 'Por tratamiento; solo los que tienen rehechos',
  })
  byProcedure!: RedoProcedureRowDto[];

  @ApiProperty({
    type: RedoFiguresDto,
    description: 'Todo lo realizado en el período, también lo no rehecho',
  })
  total!: RedoFiguresDto;
}
