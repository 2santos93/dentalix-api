import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  MinLength,
} from 'class-validator';

export const CONSENT_TITLE_MAX = 200;
export const CONSENT_BODY_MAX = 20000;
/** Los que caben en su evento de auditoría (listas de hasta 50). */
export const CONSENT_PROCEDURES_MAX = 50;

// Sin `tenantId`: sale del contexto del request.
export class CreateConsentTemplateDto {
  @ApiProperty({ minLength: 1, maxLength: CONSENT_TITLE_MAX })
  @IsString()
  @MinLength(1)
  @MaxLength(CONSENT_TITLE_MAX)
  title!: string;

  @ApiProperty({
    minLength: 1,
    maxLength: CONSENT_BODY_MAX,
    description:
      'Variables admitidas: {{paciente}}, {{documento}}, {{profesional}}, {{clinica}}, {{fecha}}, {{tratamiento}}. Otra variable da 400.',
  })
  @IsString()
  @MinLength(1)
  @MaxLength(CONSENT_BODY_MAX)
  body!: string;

  @ApiPropertyOptional({ description: 'Por defecto, true' })
  @IsOptional()
  @IsBoolean()
  active?: boolean;

  @ApiPropertyOptional({
    type: [String],
    format: 'uuid',
    maxItems: CONSENT_PROCEDURES_MAX,
    description:
      'DX-421-bis: procedimientos del catálogo que la plantilla espera en el plan; si el elegido no trae ninguno, se avisa sin bloquear. Sin él, no espera ninguno.',
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(CONSENT_PROCEDURES_MAX, {
    message: `Elige como mucho ${CONSENT_PROCEDURES_MAX} procedimientos.`,
  })
  @IsUUID('all', {
    each: true,
    message: 'Cada procedimiento debe ser un id válido.',
  })
  procedureIds?: string[];
}
