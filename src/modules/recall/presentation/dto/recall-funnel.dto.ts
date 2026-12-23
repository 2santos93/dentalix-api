import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsUUID, Matches } from 'class-validator';
import {
  PERIOD_DAY_MAX,
  PERIOD_DAY_MIN,
} from '../../../../shared/time/civil-day';
import { RECALL_FUNNEL_MAX_DAYS } from '../../application/use-cases/get-recall-funnel.use-case';

const CIVIL_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Filtros de GET /recall/funnel y de su CSV (DX-391). */
export class RecallFunnelQueryDto {
  @ApiProperty({
    example: '2026-10-01',
    description: `Primer día (AAAA-MM-DD) del VENCIMIENTO del recall. Como mucho ${RECALL_FUNNEL_MAX_DAYS} días; las dos fechas entre ${PERIOD_DAY_MIN} y ${PERIOD_DAY_MAX}.`,
  })
  @Matches(CIVIL_DATE, { message: 'from debe ser una fecha AAAA-MM-DD.' })
  from!: string;

  @ApiProperty({
    example: '2026-10-31',
    description:
      'Último día (inclusive). Los que aún no vencen en la sede del paciente no cuentan.',
  })
  @Matches(CIVIL_DATE, { message: 'to debe ser una fecha AAAA-MM-DD.' })
  to!: string;

  @ApiPropertyOptional({
    format: 'uuid',
    description:
      'Solo esta sede (403 si no es de las del usuario o no es de la clínica: la misma respuesta). Sin él, todas las que ve.',
  })
  @IsOptional()
  @IsUUID('all', { message: 'locationId debe ser un UUID.' })
  locationId?: string;

  @ApiPropertyOptional({
    format: 'uuid',
    description:
      'Solo este tipo de recall. Uno de otra clínica da un informe vacío.',
  })
  @IsOptional()
  @IsUUID('all', { message: 'typeId debe ser un UUID.' })
  typeId?: string;

  @ApiPropertyOptional({
    format: 'uuid',
    description:
      'Solo los pacientes cuya última visita antes del ciclo fue con este profesional (usuario). Uno de otra clínica da un informe vacío.',
  })
  @IsOptional()
  @IsUUID('all', { message: 'providerId debe ser un UUID.' })
  providerId?: string;
}

const rate = (what: string) => ({
  type: Number,
  nullable: true,
  description: `${what} ÷ vencidos, de 0 a 1; null sin vencidos`,
});

export class RecallFunnelMetricsDto {
  @ApiProperty({ description: 'Controles que vencieron en el período' })
  due!: number;

  @ApiProperty({
    description:
      'Con al menos un intento de contacto o un aviso automático en el ciclo',
  })
  contacted!: number;

  @ApiProperty({ description: 'Con una cita no cancelada en el ciclo' })
  booked!: number;

  @ApiProperty({
    description:
      'De los reservados, los que no consta que se contactaran (pidieron cita solos o la dejaron agendada)',
  })
  bookedWithoutContact!: number;

  @ApiProperty({ description: 'Con una cita atendida en el ciclo' })
  attended!: number;

  @ApiProperty({
    description: 'Con la cita creada antes del día del vencimiento',
  })
  prebooked!: number;

  @ApiProperty(rate('Contactados'))
  contactRate!: number | null;

  @ApiProperty(rate('Reservados'))
  bookingRate!: number | null;

  @ApiProperty(rate('Atendidos'))
  attendanceRate!: number | null;

  @ApiProperty(rate('Tasa de prerreserva: reservados antes de vencer'))
  prebookingRate!: number | null;
}

export class RecallFunnelByTypeDto extends RecallFunnelMetricsDto {
  @ApiProperty({ format: 'uuid' })
  recallTypeId!: string;

  @ApiProperty({ example: 'Limpieza' })
  recallTypeName!: string;
}

export class RecallFunnelByProviderDto extends RecallFunnelMetricsDto {
  @ApiProperty({
    type: String,
    format: 'uuid',
    nullable: true,
    description: 'null = el paciente no tenía ninguna visita atendida antes',
  })
  providerId!: string | null;

  @ApiProperty({ type: String, nullable: true })
  providerName!: string | null;
}

export class RecallFunnelReportDto {
  @ApiProperty({ example: '2026-10-01' })
  from!: string;

  @ApiProperty({ example: '2026-10-31' })
  to!: string;

  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  locationId!: string | null;

  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  recallTypeId!: string | null;

  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  providerId!: string | null;

  @ApiProperty({
    description: 'El usuario solo ve algunas sedes: los totales son de ellas',
  })
  restrictedToLocations!: boolean;

  @ApiProperty({
    type: Number,
    nullable: true,
    description:
      'Meta de reservados (% de los vencidos, 1–100) de la sede o la que comparten todas las del informe; null sin meta o con metas distintas',
  })
  bookingGoalPercent!: number | null;

  @ApiProperty({ type: RecallFunnelMetricsDto })
  totals!: RecallFunnelMetricsDto;

  @ApiProperty({ type: [RecallFunnelByTypeDto] })
  byType!: RecallFunnelByTypeDto[];

  @ApiProperty({ type: [RecallFunnelByProviderDto] })
  byProvider!: RecallFunnelByProviderDto[];
}
