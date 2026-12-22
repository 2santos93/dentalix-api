import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { PhotoSeriesTemplate } from '@prisma/client';
import { IsEnum, IsOptional, IsString, IsUUID, Matches } from 'class-validator';
import {
  INPUT_NOTES_MAX,
  TextMaxLength,
} from '../../../../shared/validation/input-limits';
import { PHOTO_SERIES_LABEL_MAX } from '../../application/photo-series.service';

export class CreatePhotoSeriesDto {
  @ApiProperty({ enum: PhotoSeriesTemplate, enumName: 'PhotoSeriesTemplate' })
  @IsEnum(PhotoSeriesTemplate, { message: 'La plantilla no es válida.' })
  template!: PhotoSeriesTemplate;

  @ApiProperty({
    format: 'date',
    example: '2026-10-31',
    description: 'Día de las fotos (no futuro en la sede)',
  })
  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: 'La fecha de la serie no es válida.',
  })
  takenOn!: string;

  @ApiPropertyOptional({
    maxLength: PHOTO_SERIES_LABEL_MAX,
    example: 'Control de 6 meses',
  })
  @IsOptional()
  @IsString({ message: 'La etiqueta debe ser un texto.' })
  @TextMaxLength(PHOTO_SERIES_LABEL_MAX)
  label?: string;
}

export class LinkPhotoDto {
  @ApiProperty({
    format: 'uuid',
    description: 'Un documento «Foto» vigente de este paciente',
  })
  @IsUUID(undefined, { message: 'El documento no es válido.' })
  documentId!: string;
}

export class VoidPhotoSeriesDto {
  @ApiProperty({ minLength: 3, maxLength: 500 })
  @IsString({ message: 'El motivo debe ser un texto.' })
  @TextMaxLength(INPUT_NOTES_MAX)
  reason!: string;
}

export class PhotoSeriesPhotoDto {
  @ApiProperty({ format: 'uuid' }) documentId!: string;
  @ApiProperty() originalName!: string;
  @ApiProperty({ description: 'JPG o PNG: se puede ver en el navegador' })
  inlineViewable!: boolean;
  @ApiProperty({
    description: 'El documento se anuló después: la toma cuenta como pendiente',
  })
  documentVoided!: boolean;
  @ApiProperty({ format: 'date-time' }) linkedAt!: string;
  @ApiProperty() linkedByName!: string;
}

export class PhotoSeriesSlotDto {
  @ApiProperty({ example: 1 }) position!: number;
  @ApiProperty({ example: 'Frontal en reposo' }) label!: string;
  @ApiProperty({
    enum: ['EXTRAORAL', 'INTRAORAL'],
    enumName: 'PhotoSlotKind',
  })
  kind!: 'EXTRAORAL' | 'INTRAORAL';
  @ApiProperty({ type: PhotoSeriesPhotoDto, nullable: true })
  photo!: PhotoSeriesPhotoDto | null;
}

export class PhotoSeriesDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ format: 'uuid' }) patientId!: string;
  @ApiProperty({ format: 'uuid' }) locationId!: string;
  @ApiProperty({ enum: PhotoSeriesTemplate, enumName: 'PhotoSeriesTemplate' })
  template!: PhotoSeriesTemplate;
  @ApiProperty({ format: 'date' }) takenOn!: string;
  @ApiProperty({ type: String, nullable: true }) label!: string | null;
  @ApiProperty({ format: 'uuid' }) createdById!: string;
  @ApiProperty() createdByName!: string;
  @ApiProperty({ format: 'date-time' }) createdAt!: string;
  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  voidedAt!: string | null;
  @ApiProperty({ type: String, nullable: true }) voidedByName!: string | null;
  @ApiProperty({ type: String, nullable: true }) voidReason!: string | null;
  @ApiProperty({
    type: [PhotoSeriesSlotDto],
    description: 'Todas las tomas de la plantilla, en orden',
  })
  slots!: PhotoSeriesSlotDto[];
  @ApiProperty({ description: 'Tomas con una foto vigente' })
  completed!: number;
}
