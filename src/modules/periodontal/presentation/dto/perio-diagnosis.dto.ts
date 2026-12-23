import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  PerioCondition,
  PerioExtent,
  PerioGrade,
  PerioStage,
} from '@prisma/client';
import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsDefined,
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import {
  BONE_LOSS_PERCENT_MAX,
  PerioDiabetes,
  PerioDiagnosisCaution,
  PerioDiagnosisMissing,
  PerioDiagnosisOutcome,
  PerioGradeCriterionCode,
  PerioSmoking,
  PerioStageCriterionCode,
  TEETH_LOST_MAX,
} from '../../domain/perio-diagnosis';
import {
  PERIO_DIAGNOSIS_MESSAGES,
  PERIO_DIAGNOSIS_REASON,
} from '../../application/use-cases/perio-diagnosis.use-cases';

const notNull = (_: object, value: unknown) => value !== null;
const BONE_LOSS_MESSAGE = `La pérdida ósea debe ser un entero entre 0 y ${BONE_LOSS_PERCENT_MAX} %, o null si no se sabe`;
const TEETH_LOST_MESSAGE = `Los dientes perdidos por periodontitis deben ser un entero entre 0 y ${TEETH_LOST_MAX}, o null si no se sabe`;

/**
 * Lo que el examen no sabe y contesta el profesional. Todos los campos van
 * siempre; `null` = sin dato (se pide, no se supone).
 */
export class PerioDiagnosisInputsDto {
  @ApiProperty({
    type: Number,
    nullable: true,
    minimum: 0,
    maximum: BONE_LOSS_PERCENT_MAX,
    description:
      'Pérdida ósea radiográfica del diente más afectado, en % de la longitud de la raíz',
  })
  @ValidateIf(notNull)
  @IsInt({ message: BONE_LOSS_MESSAGE })
  @Min(0, { message: BONE_LOSS_MESSAGE })
  @Max(BONE_LOSS_PERCENT_MAX, { message: BONE_LOSS_MESSAGE })
  boneLossPercent!: number | null;

  @ApiProperty({
    type: Number,
    nullable: true,
    minimum: 0,
    maximum: TEETH_LOST_MAX,
    description:
      'Dientes perdidos por periodontitis, incluidos los de pronóstico imposible',
  })
  @ValidateIf(notNull)
  @IsInt({ message: TEETH_LOST_MESSAGE })
  @Min(0, { message: TEETH_LOST_MESSAGE })
  @Max(TEETH_LOST_MAX, { message: TEETH_LOST_MESSAGE })
  teethLostPerio!: number | null;

  @ApiProperty({
    type: Boolean,
    nullable: true,
    description: 'Hay pérdida ósea vertical de 3 mm o más',
  })
  @ValidateIf(notNull)
  @IsBoolean({
    message: 'Indica si hay pérdida ósea vertical: true, false o null',
  })
  verticalBoneLoss!: boolean | null;

  @ApiProperty({
    type: Boolean,
    nullable: true,
    description:
      'Necesita rehabilitación compleja: disfunción masticatoria, colapso de mordida, migración dentaria o defecto de cresta severo',
  })
  @ValidateIf(notNull)
  @IsBoolean({
    message: 'Indica si necesita rehabilitación compleja: true, false o null',
  })
  complexRehabilitation!: boolean | null;

  @ApiProperty({
    enum: PerioSmoking,
    enumName: 'PerioSmoking',
    nullable: true,
    description: 'Tabaco: no fuma, menos de 10 cigarrillos al día, o 10 o más',
  })
  @ValidateIf(notNull)
  @IsEnum(PerioSmoking, {
    message: 'La respuesta sobre el tabaco no es válida',
  })
  smoking!: PerioSmoking | null;

  @ApiProperty({
    enum: PerioDiabetes,
    enumName: 'PerioDiabetes',
    nullable: true,
    description: 'Diabetes: no tiene, HbA1c por debajo del 7 %, o 7 % o más',
  })
  @ValidateIf(notNull)
  @IsEnum(PerioDiabetes, {
    message: 'La respuesta sobre la diabetes no es válida',
  })
  diabetes!: PerioDiabetes | null;
}

export class PerioDiagnosisSuggestionQueryDto {
  @ApiProperty({ type: PerioDiagnosisInputsDto })
  @IsDefined({ message: 'Faltan los datos del diagnóstico' })
  @ValidateNested()
  @Type(() => PerioDiagnosisInputsDto)
  inputs!: PerioDiagnosisInputsDto;
}

export class ConfirmPerioDiagnosisDto extends PerioDiagnosisSuggestionQueryDto {
  @ApiProperty({
    minimum: 0,
    maximum: 10000,
    description:
      'Versión del diagnóstico que se tenía delante: 0 si no había ninguno. Si otra persona guardó antes, 409.',
  })
  @IsInt({ message: 'La versión del diagnóstico debe ser un entero' })
  @Min(0, { message: 'La versión del diagnóstico no puede ser negativa' })
  @Max(10000, { message: 'La versión del diagnóstico no es válida' })
  expectedVersion!: number;

  @ApiProperty({ enum: PerioCondition, enumName: 'PerioCondition' })
  @IsEnum(PerioCondition, { message: 'Indica si hay periodontitis o no' })
  condition!: PerioCondition;

  @ApiProperty({
    enum: PerioStage,
    enumName: 'PerioStage',
    nullable: true,
    description: 'Obligatorio con PERIODONTITIS; null sin ella',
  })
  @ValidateIf(notNull)
  @IsEnum(PerioStage, { message: 'El estadio debe ser I, II, III o IV' })
  stage!: PerioStage | null;

  @ApiProperty({
    enum: PerioExtent,
    enumName: 'PerioExtent',
    nullable: true,
    description: 'Obligatoria con PERIODONTITIS; null sin ella',
  })
  @ValidateIf(notNull)
  @IsEnum(PerioExtent, { message: 'La extensión no es válida' })
  extent!: PerioExtent | null;

  @ApiProperty({
    enum: PerioGrade,
    enumName: 'PerioGrade',
    nullable: true,
    description: 'Obligatorio con PERIODONTITIS; null sin ella',
  })
  @ValidateIf(notNull)
  @IsEnum(PerioGrade, { message: 'El grado debe ser A, B o C' })
  grade!: PerioGrade | null;

  @ApiPropertyOptional({
    type: String,
    minLength: PERIO_DIAGNOSIS_REASON.min,
    maxLength: PERIO_DIAGNOSIS_REASON.max,
    description:
      'Motivo de la adenda: obligatorio al cambiar un diagnóstico confirmado; no se envía al confirmar el primero',
  })
  @IsOptional()
  @IsString({ message: PERIO_DIAGNOSIS_MESSAGES.reasonRequired })
  @MaxLength(PERIO_DIAGNOSIS_REASON.max, {
    message: PERIO_DIAGNOSIS_MESSAGES.reasonRequired,
  })
  reason?: string;
}

export class PerioStageCriterionDto {
  @ApiProperty({
    enum: PerioStageCriterionCode,
    enumName: 'PerioStageCriterionCode',
  })
  code!: PerioStageCriterionCode;

  @ApiProperty({ enum: PerioStage, enumName: 'PerioStage' })
  stage!: PerioStage;

  @ApiProperty({ description: 'Es de los que deciden el estadio propuesto' })
  decisive!: boolean;

  @ApiProperty({
    type: Number,
    nullable: true,
    description: 'mm, %, grado o nº de dientes, según el criterio',
  })
  value!: number | null;

  @ApiProperty({ type: [Number], description: 'Dientes FDI donde se ve' })
  teeth!: number[];
}

export class PerioGradeCriterionDto {
  @ApiProperty({
    enum: PerioGradeCriterionCode,
    enumName: 'PerioGradeCriterionCode',
  })
  code!: PerioGradeCriterionCode;

  @ApiProperty({ enum: PerioGrade, enumName: 'PerioGrade' })
  grade!: PerioGrade;

  @ApiProperty({ description: 'Es de los que deciden el grado propuesto' })
  decisive!: boolean;

  @ApiProperty({
    type: Number,
    nullable: true,
    description:
      'mm de cambio de NIC, o % de pérdida ósea dividido por la edad',
  })
  value!: number | null;

  @ApiProperty({ type: [Number], description: 'Dientes FDI donde se ve' })
  teeth!: number[];

  @ApiProperty({
    type: String,
    format: 'date',
    nullable: true,
    description: 'Fecha del examen con el que se compara',
  })
  baselineExamDate!: string | null;
}

export class PerioExtentDetailDto {
  @ApiProperty({ description: 'Dientes que llegan a `thresholdMm`' })
  affectedTeeth!: number;

  @ApiProperty({ description: 'Dientes con sondaje interproximal' })
  examinedTeeth!: number;

  @ApiProperty({ description: '% de dientes afectados (1 decimal)' })
  percent!: number;

  @ApiProperty({
    description: 'NIC interproximal desde el que un diente cuenta (mm)',
  })
  thresholdMm!: number;
}

export class PerioDiagnosisSuggestionDto {
  @ApiProperty({ description: 'Versión de las reglas con que se calculó' })
  rulesVersion!: string;

  @ApiProperty({
    enum: PerioDiagnosisOutcome,
    enumName: 'PerioDiagnosisOutcome',
    description:
      'SUGGESTED: hay propuesta. NO_CASE: lo medido no cumple la definición de caso. INSUFFICIENT: faltan datos.',
  })
  outcome!: PerioDiagnosisOutcome;

  @ApiProperty({ enum: PerioStage, enumName: 'PerioStage', nullable: true })
  stage!: PerioStage | null;

  @ApiProperty({ enum: PerioExtent, enumName: 'PerioExtent', nullable: true })
  extent!: PerioExtent | null;

  @ApiProperty({ enum: PerioGrade, enumName: 'PerioGrade', nullable: true })
  grade!: PerioGrade | null;

  @ApiProperty({ type: [PerioStageCriterionDto] })
  stageCriteria!: PerioStageCriterionDto[];

  @ApiProperty({ type: [PerioGradeCriterionDto] })
  gradeCriteria!: PerioGradeCriterionDto[];

  @ApiProperty({ type: PerioExtentDetailDto, nullable: true })
  extentDetail!: PerioExtentDetailDto | null;

  @ApiProperty({
    enum: PerioDiagnosisMissing,
    enumName: 'PerioDiagnosisMissing',
    isArray: true,
    description: 'Datos que faltan: se piden, no se suponen',
  })
  missing!: PerioDiagnosisMissing[];

  @ApiProperty({
    enum: PerioDiagnosisCaution,
    enumName: 'PerioDiagnosisCaution',
    isArray: true,
    description: 'Avisos que el profesional debe mirar antes de confirmar',
  })
  cautions!: PerioDiagnosisCaution[];
}

export class PerioDiagnosisVersionDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ description: '1 = confirmación; las demás son adendas' })
  version!: number;

  @ApiProperty({ enum: PerioCondition, enumName: 'PerioCondition' })
  condition!: PerioCondition;

  @ApiProperty({ enum: PerioStage, enumName: 'PerioStage', nullable: true })
  stage!: PerioStage | null;

  @ApiProperty({ enum: PerioExtent, enumName: 'PerioExtent', nullable: true })
  extent!: PerioExtent | null;

  @ApiProperty({ enum: PerioGrade, enumName: 'PerioGrade', nullable: true })
  grade!: PerioGrade | null;

  @ApiProperty({ type: PerioDiagnosisInputsDto })
  inputs!: PerioDiagnosisInputsDto;

  @ApiProperty({
    type: PerioDiagnosisSuggestionDto,
    description: 'Lo que se sugirió al guardarla',
  })
  suggestion!: PerioDiagnosisSuggestionDto;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Motivo de la adenda; null en la versión 1',
  })
  reason!: string | null;

  @ApiProperty({ format: 'uuid' })
  authorId!: string;

  @ApiProperty()
  authorName!: string;

  @ApiProperty()
  createdAt!: Date;
}

const ANSWERS = ['SI', 'NO', 'NO_SABE'] as const;

export class PerioDiagnosisAnamnesisDto {
  @ApiProperty({ enum: ANSWERS, nullable: true })
  smoking!: (typeof ANSWERS)[number] | null;

  @ApiProperty({ type: Number, nullable: true })
  cigarettesPerDay!: number | null;

  @ApiProperty({ enum: ANSWERS, nullable: true })
  diabetes!: (typeof ANSWERS)[number] | null;
}

export class PerioDiagnosisDto {
  @ApiProperty({ format: 'uuid' })
  examId!: string;

  @ApiProperty({
    type: PerioDiagnosisVersionDto,
    nullable: true,
    description: 'El vigente; null si nadie ha confirmado un diagnóstico',
  })
  current!: PerioDiagnosisVersionDto | null;

  @ApiProperty({
    type: [PerioDiagnosisVersionDto],
    description: 'Versiones anteriores a la vigente, la más reciente primero',
  })
  history!: PerioDiagnosisVersionDto[];

  @ApiProperty({
    type: PerioDiagnosisInputsDto,
    description:
      'Datos con los que se calculó la sugerencia: los enviados, los del diagnóstico vigente o los que deja claros la anamnesis',
  })
  inputs!: PerioDiagnosisInputsDto;

  @ApiProperty({
    type: PerioDiagnosisAnamnesisDto,
    description: 'Lo que dice la anamnesis vigente sobre tabaco y diabetes',
  })
  anamnesis!: PerioDiagnosisAnamnesisDto;

  @ApiProperty({ type: PerioDiagnosisSuggestionDto })
  suggestion!: PerioDiagnosisSuggestionDto;
}
