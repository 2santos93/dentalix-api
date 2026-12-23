import { ApiProperty } from '@nestjs/swagger';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateIf,
} from 'class-validator';
import {
  ASSISTANT_OPTIONS,
  type AssistantOption,
} from '../../domain/whatsapp-assistant';
import {
  ASSISTANT_SETTINGS_MESSAGES as M,
  WELCOME_TEXT_MAX,
} from '../../domain/whatsapp-assistant-settings';

export class UpdateWhatsappAssistantSettingsDto {
  @ApiProperty({ description: 'El asistente contesta en esta sede' })
  @IsBoolean({ message: 'Indica si el asistente está activo (sí o no).' })
  enabled!: boolean;

  @ApiProperty({
    type: String,
    nullable: true,
    maxLength: WELCOME_TEXT_MAX,
    description:
      'Bienvenida que precede al menú; null = la de fábrica, con el nombre de la clínica.',
  })
  @ValidateIf((o: UpdateWhatsappAssistantSettingsDto) => o.welcomeText !== null)
  @IsString({ message: 'El mensaje de bienvenida debe ser un texto.' })
  @MaxLength(WELCOME_TEXT_MAX, { message: M.welcomeTooLong })
  welcomeText!: string | null;

  @ApiProperty({
    enum: ASSISTANT_OPTIONS,
    enumName: 'WhatsappAssistantOption',
    isArray: true,
    description:
      'Opciones del menú. «Hablar con recepción» se ofrece siempre. BOOK ofrece lo mismo que la reserva online de la clínica y necesita que esté encendida.',
  })
  @IsArray({ message: M.options })
  @ArrayMaxSize(ASSISTANT_OPTIONS.length, { message: M.options })
  @IsIn(ASSISTANT_OPTIONS, { each: true, message: M.options })
  options!: AssistantOption[];

  @ApiProperty({
    type: [Number],
    minItems: 1,
    maxItems: 7,
    description:
      'Días en que atiende recepción (0 = domingo … 6 = sábado). Fuera de su horario el asistente lo avisa.',
    example: [1, 2, 3, 4, 5],
  })
  @IsArray({ message: M.days })
  @ArrayMaxSize(7, { message: M.days })
  @IsInt({ each: true, message: M.days })
  @Min(0, { each: true, message: M.days })
  @Max(6, { each: true, message: M.days })
  attentionDays!: number[];

  @ApiProperty({
    minimum: 0,
    maximum: 1439,
    description: 'Apertura de recepción, en minutos desde las 00:00 de la sede',
    example: 540,
  })
  @IsInt({ message: M.hours })
  @Min(0, { message: M.hours })
  @Max(1439, { message: M.hours })
  attentionFromMinute!: number;

  @ApiProperty({
    minimum: 1,
    maximum: 1440,
    description: 'Cierre de recepción; posterior a la apertura',
    example: 1080,
  })
  @IsInt({ message: M.hours })
  @Min(1, { message: M.hours })
  @Max(1440, { message: M.hours })
  attentionUntilMinute!: number;
}

export class WhatsappAssistantSettingsDto extends UpdateWhatsappAssistantSettingsDto {
  @ApiProperty({ format: 'uuid' })
  locationId!: string;

  @ApiProperty({ example: 'Sede Altamira' })
  locationName!: string;

  @ApiProperty({
    type: String,
    format: 'date-time',
    nullable: true,
    description: 'null = nunca se ha guardado: valores de fábrica, apagado',
  })
  updatedAt!: Date | null;
}
