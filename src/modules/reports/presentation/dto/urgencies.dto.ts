import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsUUID, Matches } from 'class-validator';
import {
  PERIOD_DAY_MAX,
  PERIOD_DAY_MIN,
} from '../../../../shared/time/civil-day';
import { URGENCIES_MAX_DAYS } from '../../application/use-cases/get-urgencies.use-case';
import { URGENCY_SIGNALS, type UrgencySignal } from '../../domain/urgencies';

const CIVIL_DATE = /^\d{4}-\d{2}-\d{2}$/;

// Filtros de GET /reports/urgencies (DX-471-bis).
export class UrgenciesQueryDto {
  @ApiProperty({
    example: '2026-10-01',
    description: `Primer día del período (AAAA-MM-DD, en la zona de cada sede; cuenta el día en que EMPIEZAN la urgencia y el hueco). Como mucho ${URGENCIES_MAX_DAYS} días; las dos fechas entre ${PERIOD_DAY_MIN} y ${PERIOD_DAY_MAX} (400 si no).`,
  })
  @Matches(CIVIL_DATE, { message: 'from debe ser una fecha AAAA-MM-DD.' })
  from!: string;

  @ApiProperty({ example: '2026-10-31', description: 'Último día (inclusive)' })
  @Matches(CIVIL_DATE, { message: 'to debe ser una fecha AAAA-MM-DD.' })
  to!: string;

  @ApiPropertyOptional({
    format: 'uuid',
    description:
      'Solo esta sede (403 si no es de las del usuario o no es de la clínica: la misma respuesta, sin decir qué sedes existen). Sin él, todas las sedes que ve. La cabecera X-Location-Id no acota.',
  })
  @IsOptional()
  @IsUUID('all', { message: 'locationId debe ser un UUID.' })
  locationId?: string;
}

export class UrgencyPlanFiguresDto {
  @ApiProperty({
    description: 'Urgencias con los 30 días ya cumplidos: la base del %',
  })
  closed!: number;

  @ApiProperty({ description: 'De ellas, con un plan presentado a tiempo' })
  presented!: number;

  @ApiProperty({
    type: Number,
    nullable: true,
    description: 'presented ÷ closed, de 0 a 1; null sin plazos cumplidos',
  })
  rate!: number | null;

  @ApiProperty({ description: 'Urgencias aún en plazo: fuera del %' })
  open!: number;

  @ApiProperty({ description: 'De las que siguen en plazo, con plan ya' })
  openPresented!: number;
}

export class UrgencySlotFiguresDto {
  @ApiProperty({
    description: 'Huecos que ya terminaron: used + released + lost',
  })
  total!: number;

  @ApiProperty({ description: 'Los ocupó una cita mientras eran reserva' })
  used!: number;

  @ApiProperty({
    description: 'De los usados, solo por una cita de otro tipo',
  })
  usedByOtherType!: number;

  @ApiProperty({
    description: 'Llegaron a su hora de liberación sin que nadie los usara',
  })
  released!: number;

  @ApiProperty({
    description: 'De los liberados, los que ocupó después otra cita',
  })
  releasedFilled!: number;

  @ApiProperty({
    description: 'Sin hora de liberación, pasaron vacíos',
  })
  lost!: number;

  @ApiProperty({
    type: Number,
    nullable: true,
    description: 'used ÷ total, de 0 a 1; null sin huecos terminados',
  })
  usedRate!: number | null;

  @ApiProperty({
    type: Number,
    nullable: true,
    description: 'released ÷ total, de 0 a 1',
  })
  releasedRate!: number | null;

  @ApiProperty({
    type: Number,
    nullable: true,
    description: 'lost ÷ total, de 0 a 1',
  })
  lostRate!: number | null;

  @ApiProperty({ description: 'Aún no han terminado: fuera de total' })
  pending!: number;
}

export class UrgencyFiguresDto {
  @ApiProperty({
    description: 'Urgencias atendidas: withoutAppointment + withAppointment',
  })
  attended!: number;

  @ApiProperty({ description: 'Llegaron sin cita («Atender sin cita»)' })
  withoutAppointment!: number;

  @ApiProperty({ description: 'Con cita de un tipo marcado como urgencia' })
  withAppointment!: number;

  @ApiProperty({
    description: 'Atendidas con alguna señal anotada: la base de `signals`',
  })
  withSignals!: number;

  @ApiProperty({ type: UrgencyPlanFiguresDto })
  plan!: UrgencyPlanFiguresDto;

  @ApiProperty({ type: UrgencySlotFiguresDto })
  slots!: UrgencySlotFiguresDto;
}

export class UrgencySignalFiguresDto {
  @ApiProperty({ enum: URGENCY_SIGNALS })
  signal!: UrgencySignal;

  @ApiProperty()
  count!: number;

  @ApiProperty({
    description:
      'count ÷ totals.withSignals, de 0 a 1. Una urgencia puede tener varias señales: suman más de 1.',
  })
  rate!: number;
}

export class LocationUrgenciesDto extends UrgencyFiguresDto {
  @ApiProperty({ format: 'uuid' })
  locationId!: string;

  @ApiProperty({ example: 'Sede Norte' })
  locationName!: string;
}

export class UrgenciesReportDto {
  @ApiProperty({ example: '2026-10-01' })
  from!: string;

  @ApiProperty({ example: '2026-10-31' })
  to!: string;

  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  locationId!: string | null;

  @ApiProperty({
    description:
      'El usuario solo ve algunas sedes (DX-089): los totales son solo de ellas',
  })
  restrictedToLocations!: boolean;

  @ApiProperty({ type: UrgencyFiguresDto })
  totals!: UrgencyFiguresDto;

  @ApiProperty({
    type: [UrgencySignalFiguresDto],
    description: 'Las señales anotadas, de más a menos frecuente',
  })
  signals!: UrgencySignalFiguresDto[];

  @ApiProperty({
    type: [LocationUrgenciesDto],
    description: 'Una fila por sede del alcance, por nombre (con ceros)',
  })
  byLocation!: LocationUrgenciesDto[];
}
