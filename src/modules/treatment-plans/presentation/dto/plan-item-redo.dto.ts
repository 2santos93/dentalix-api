import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { RedoReason } from '@prisma/client';
import {
  IsBoolean,
  IsEnum,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';
import { REDO_REASON_NOTE_MAX } from '../../domain/plan-item-redo';

export class RegisterRedoDto {
  @ApiProperty({
    enum: RedoReason,
    description: 'Por qué se repite el tratamiento. OTHER exige nota (400)',
  })
  @IsEnum(RedoReason, { message: 'Elige el motivo del retratamiento.' })
  reason!: RedoReason;

  @ApiPropertyOptional({
    maxLength: REDO_REASON_NOTE_MAX,
    description: `Nota del motivo (hasta ${REDO_REASON_NOTE_MAX} caracteres). Dato clínico: no sale en la auditoría, en emails ni en notificaciones`,
  })
  @IsOptional()
  @IsString({ message: 'La nota del motivo debe ser texto.' })
  @MaxLength(REDO_REASON_NOTE_MAX, {
    message: `La nota del motivo admite hasta ${REDO_REASON_NOTE_MAX} caracteres.`,
  })
  reasonNote?: string;

  @ApiPropertyOptional({
    description:
      'No cobrarlo aunque no haya garantía vigente: solo ADMIN (403) y con nota (400). Con la garantía vigente no hace falta y no cuenta como cortesía. Si se omite, false',
  })
  @IsOptional()
  @IsBoolean({ message: 'waive debe ser verdadero o falso.' })
  waive?: boolean;
}

export class ItemWarrantyDto {
  @ApiProperty({ format: 'uuid' })
  itemId!: string;

  @ApiProperty({
    type: String,
    format: 'date',
    nullable: true,
    description:
      'Último día cubierto, inclusive (día civil de la sede donde se realizó): fecha de realización + los meses del catálogo. null = sin garantía',
  })
  warrantyUntil!: string | null;

  @ApiProperty({ description: '¿Sigue vigente hoy en esa sede?' })
  warrantyActive!: boolean;

  @ApiProperty({ type: String, nullable: true })
  warrantyConditions!: string | null;

  @ApiProperty({
    type: String,
    format: 'uuid',
    nullable: true,
    description: 'Su retratamiento vivo, si ya tiene uno',
  })
  redoItemId!: string | null;

  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  redoPlanId!: string | null;
}

export class RedoOriginalDto {
  @ApiProperty({ format: 'uuid' })
  itemId!: string;

  @ApiProperty({ format: 'uuid' })
  planId!: string;

  @ApiProperty({ example: 'Corona' })
  procedureName!: string;

  @ApiProperty({ type: String, format: 'date', nullable: true })
  completedOn!: string | null;

  @ApiProperty({ type: String, nullable: true })
  performedByName!: string | null;
}

export class ItemRedoDto {
  @ApiProperty({ format: 'uuid' })
  itemId!: string;

  @ApiProperty({
    enum: RedoReason,
    enumName: 'RedoReason',
    nullable: true,
    description: 'null para RECEPTION: es dato clínico',
  })
  reason!: RedoReason | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'null sin nota o para RECEPTION',
  })
  reasonNote!: string | null;

  @ApiProperty({
    description: 'Sin cobro y sin garantía vigente, por decisión de un ADMIN',
  })
  courtesy!: boolean;

  @ApiProperty({ type: RedoOriginalDto })
  original!: RedoOriginalDto;
}

export class PlanWarrantiesDto {
  @ApiProperty({ format: 'uuid' })
  planId!: string;

  @ApiProperty({
    type: [ItemWarrantyDto],
    description: 'Uno por ítem realizado del plan',
  })
  items!: ItemWarrantyDto[];

  @ApiProperty({
    type: [ItemRedoDto],
    description: 'Los ítems del plan que repiten otro tratamiento',
  })
  redos!: ItemRedoDto[];
}
