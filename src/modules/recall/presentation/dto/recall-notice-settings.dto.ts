import { ApiProperty } from '@nestjs/swagger';
import { IsBoolean, IsInt, Max, Min } from 'class-validator';
import {
  RECALL_NOTICE_DEFAULTS as DEFAULTS,
  RECALL_NOTICE_LIMITS as LIMITS,
} from '../../domain/recall-notice-settings';

/** Entero dentro de los límites del dominio, con su mismo mensaje. */
function InRange(field: keyof typeof LIMITS): PropertyDecorator {
  const { min, max, message } = LIMITS[field];
  return (target, key) => {
    IsInt({ message })(target, key);
    Min(min, { message })(target, key as string);
    Max(max, { message })(target, key as string);
  };
}

const range = (field: keyof typeof LIMITS, description: string) => ({
  minimum: LIMITS[field].min,
  maximum: LIMITS[field].max,
  example: DEFAULTS[field],
  description: `${description} Sin configurar: ${DEFAULTS[field]}.`,
});

/** Ajustes de los avisos automáticos de recall de una sede (DX-391). */
export class UpdateRecallNoticeSettingsDto {
  @ApiProperty({
    description:
      'Avisos automáticos activos en la sede. Sin configurar: false.',
  })
  @IsBoolean({ message: 'Indica si los avisos están activos (sí o no).' })
  enabled!: boolean;

  @ApiProperty(
    range(
      'daysBefore',
      'Días antes del vencimiento del primer aviso; 0 = sin aviso previo.',
    ),
  )
  @InRange('daysBefore')
  daysBefore!: number;

  @ApiProperty(
    range(
      'repeatEveryDays',
      'Tras el aviso del día del vencimiento, otro cada estos días.',
    ),
  )
  @InRange('repeatEveryDays')
  repeatEveryDays!: number;

  @ApiProperty(
    range(
      'maxNotices',
      'Tope de avisos por vencimiento (cuentan los enviados y las tareas de WhatsApp).',
    ),
  )
  @InRange('maxNotices')
  maxNotices!: number;

  @ApiProperty(
    range(
      'maxMonthsOverdue',
      'Meses tras el vencimiento en que se deja de avisar. Manda el tope que llegue antes.',
    ),
  )
  @InRange('maxMonthsOverdue')
  maxMonthsOverdue!: number;

  @ApiProperty(
    range('sendFromHour', 'Hora local (de la sede) desde la que salen.'),
  )
  @InRange('sendFromHour')
  sendFromHour!: number;

  @ApiProperty(
    range(
      'sendUntilHour',
      'Hora local hasta la que salen, sin incluirla (24 = medianoche).',
    ),
  )
  @InRange('sendUntilHour')
  sendUntilHour!: number;
}

export class LocationRecallNoticeSettingsDto extends UpdateRecallNoticeSettingsDto {
  @ApiProperty({ format: 'uuid' })
  locationId!: string;

  @ApiProperty({ example: 'Sede Altamira' })
  locationName!: string;

  @ApiProperty({
    type: String,
    format: 'date-time',
    nullable: true,
    description: 'null = la sede nunca se configuró',
  })
  updatedAt!: Date | null;
}
