import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, Matches } from 'class-validator';
import { CURRENCY_CODE_MESSAGE } from '../../../../shared/money/currency-messages';
import { AcquisitionPeriodDto, AcquisitionQueryDto } from './acquisition.dto';

// Filtros de GET /reports/acquisition-return (DX-557): los de «Captación» y
// la moneda.
export class AcquisitionReturnQueryDto extends AcquisitionQueryDto {
  @ApiPropertyOptional({
    description:
      'Moneda del informe (ISO 4217). Sin ella, la de la sede elegida o, sin sede, la de la principal.',
  })
  @IsOptional()
  @Matches(/^[A-Z]{3}$/, {
    message: CURRENCY_CODE_MESSAGE,
  })
  currency?: string;
}

export class AcquisitionReturnFiguresDto {
  @ApiProperty({
    type: Number,
    nullable: true,
    description: 'Lo invertido; null = sin inversión anotada (o sin tasa).',
  })
  invested!: number | null;
  @ApiProperty({
    description:
      'Prospectos del período cuyo canal corresponde a la fuente. Los de WhatsApp, teléfono y web, que no dicen de dónde vienen, en «Sin dato».',
  })
  leads!: number;
  @ApiProperty() newPatients!: number;
  @ApiProperty({
    description:
      'Abonos no anulados del período de los pacientes nuevos, convertidos.',
  })
  collected!: number;
  @ApiProperty({
    type: Number,
    nullable: true,
    description:
      'Invertido ÷ pacientes nuevos. En el total, solo de las fuentes con inversión. null sin inversión, sin pacientes o si falta una tasa.',
  })
  costPerNewPatient!: number | null;
  @ApiProperty({
    type: Number,
    nullable: true,
    description:
      'Cobrado ÷ invertido (1 = se recupera lo invertido). En el total, solo de las fuentes con inversión. null sin inversión o si falta una tasa.',
  })
  returnRatio!: number | null;
  @ApiProperty({
    description:
      'Parte de lo invertido no tiene tasa guardada: no está sumada.',
  })
  spendWithoutRate!: boolean;
  @ApiProperty({
    description: 'Algún abono no tiene tasa: no está sumado.',
  })
  collectedWithoutRate!: boolean;
}

export class AcquisitionReturnRowDto extends AcquisitionReturnFiguresDto {
  @ApiProperty({
    type: String,
    format: 'uuid',
    nullable: true,
    description: 'null = «Sin dato».',
  })
  sourceId!: string | null;
  @ApiProperty({ example: 'Instagram' }) name!: string;
  @ApiProperty({ type: Boolean, nullable: true }) isActive!: boolean | null;
}

export class AcquisitionSpendMonthsDto {
  @ApiProperty({ example: '2026-10' }) from!: string;
  @ApiProperty({ example: '2026-10' }) to!: string;
}

export class AcquisitionReturnReportDto {
  @ApiProperty({ type: AcquisitionPeriodDto }) period!: AcquisitionPeriodDto;
  @ApiProperty({
    type: AcquisitionSpendMonthsDto,
    description: 'Los meses cuya inversión cuenta, enteros.',
  })
  spendMonths!: AcquisitionSpendMonthsDto;
  @ApiProperty({
    description:
      'false: el período no son meses completos y la inversión cubre más días que él.',
  })
  wholeMonths!: boolean;
  @ApiProperty({ description: 'ISO 4217' }) currency!: string;
  @ApiProperty({
    description:
      'Hay inversión de «toda la clínica» que no se incluye porque se mira una sede (o quien consulta no las ve todas).',
  })
  clinicWideExcluded!: boolean;
  @ApiProperty({ type: [AcquisitionReturnRowDto] })
  rows!: AcquisitionReturnRowDto[];
  @ApiProperty({ type: AcquisitionReturnFiguresDto })
  totals!: AcquisitionReturnFiguresDto;
}
