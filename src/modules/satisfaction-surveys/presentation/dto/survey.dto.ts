import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsBoolean,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import {
  PERIOD_DAY_MAX,
  PERIOD_DAY_MIN,
} from '../../../../shared/time/civil-day';
import {
  CHANNEL_MESSAGE,
  DEFAULT_DELAY_HOURS,
  DEFAULT_MIN_INTERVAL_DAYS,
  DEFAULT_SEND_FROM_HOUR,
  DEFAULT_SEND_UNTIL_HOUR,
  DELAY_MESSAGE,
  FROM_HOUR_MESSAGE,
  INTERVAL_MESSAGE,
  MAX_DELAY_HOURS,
  MAX_FROM_HOUR,
  MAX_INTERVAL_DAYS,
  MAX_UNTIL_HOUR,
  MIN_DELAY_HOURS,
  MIN_FROM_HOUR,
  MIN_INTERVAL_DAYS,
  MIN_UNTIL_HOUR,
  REVIEW_URL_MAX,
  REVIEW_URL_MESSAGE,
  UNTIL_HOUR_MESSAGE,
} from '../../domain/survey-settings';
import { SURVEY_COMMENT_MAX } from '../../domain/survey-rules';

const CIVIL_DATE = /^\d{4}-\d{2}-\d{2}$/;

const SKIP_REASONS = [
  'OPTED_OUT',
  'CHANNEL_NONE',
  'CHANNEL_DISABLED',
  'NO_EMAIL',
  'NO_PHONE',
  'NO_CONSENT',
  'RECENT_SURVEY',
  'NO_LINK_HOST',
] as const;

const SKIP_REASON_PROPERTY = {
  enum: SKIP_REASONS,
  enumName: 'SatisfactionSurveySkipReason',
  nullable: true,
  description:
    'Solo si se omitió. OPTED_OUT = baja de los avisos; CHANNEL_NONE = el paciente no quiere avisos; CHANNEL_DISABLED = su canal (email o WhatsApp) está apagado en la sede; NO_EMAIL / NO_PHONE = sin email (ni responsable con email) o sin móvil válido; NO_CONSENT = consentimiento de datos revocado; RECENT_SURVEY = ya recibió una dentro del intervalo; NO_LINK_HOST = la clínica no tiene dirección web para los enlaces.',
} as const;

// ---------------------------------------------------------------------------
// Ajustes
// ---------------------------------------------------------------------------

/** Ajustes de la encuesta de satisfacción de una sede (DX-171). */
export class LocationSurveySettingsDto {
  @ApiProperty({ format: 'uuid' })
  locationId!: string;

  @ApiProperty({ example: 'Sede Altamira' })
  locationName!: string;

  @ApiProperty({ description: 'Sin configurar: false.' })
  enabled!: boolean;

  @ApiProperty({
    description:
      'Por email a quien prefiere email (o a su responsable). Sin configurar: true.',
  })
  emailEnabled!: boolean;

  @ApiProperty({
    description:
      'Por WhatsApp (wa.me, lo manda recepción desde la cita) a quien prefiere WhatsApp. Sin configurar: true.',
  })
  whatsappEnabled!: boolean;

  @ApiProperty({
    minimum: MIN_DELAY_HOURS,
    maximum: MAX_DELAY_HOURS,
    example: DEFAULT_DELAY_HOURS,
    description: `Horas tras completar la cita. Sin configurar: ${DEFAULT_DELAY_HOURS}.`,
  })
  delayHours!: number;

  @ApiProperty({
    minimum: MIN_INTERVAL_DAYS,
    maximum: MAX_INTERVAL_DAYS,
    example: DEFAULT_MIN_INTERVAL_DAYS,
    description: `Días mínimos entre dos encuestas al mismo paciente. Sin configurar: ${DEFAULT_MIN_INTERVAL_DAYS}.`,
  })
  minIntervalDays!: number;

  @ApiProperty({
    minimum: MIN_FROM_HOUR,
    maximum: MAX_FROM_HOUR,
    example: DEFAULT_SEND_FROM_HOUR,
    description: `Hora local (de la sede) desde la que salen. Sin configurar: ${DEFAULT_SEND_FROM_HOUR}.`,
  })
  sendFromHour!: number;

  @ApiProperty({
    minimum: MIN_UNTIL_HOUR,
    maximum: MAX_UNTIL_HOUR,
    example: DEFAULT_SEND_UNTIL_HOUR,
    description: `Hora local hasta la que salen (sin incluirla; 24 = medianoche). Sin configurar: ${DEFAULT_SEND_UNTIL_HOUR}.`,
  })
  sendUntilHour!: number;

  @ApiProperty({
    type: String,
    nullable: true,
    example: 'https://g.page/r/clinica-altamira/review',
    description:
      'Enlace de reseña (Google u otro) que se muestra a TODOS tras responder, sea cual sea la nota. null = sin enlace.',
  })
  reviewUrl!: string | null;

  @ApiProperty({
    type: String,
    format: 'date-time',
    nullable: true,
    description: 'null = la sede nunca se configuró',
  })
  updatedAt!: Date | null;
}

export class UpdateSurveySettingsDto {
  @ApiProperty({ description: 'Activar o desactivar la encuesta en la sede' })
  @IsBoolean({ message: 'Indica si la encuesta está activa (sí o no).' })
  enabled!: boolean;

  @ApiProperty({ description: 'Enviar por email' })
  @IsBoolean({ message: CHANNEL_MESSAGE })
  emailEnabled!: boolean;

  @ApiProperty({ description: 'Enviar por WhatsApp (wa.me)' })
  @IsBoolean({ message: CHANNEL_MESSAGE })
  whatsappEnabled!: boolean;

  @ApiProperty({ minimum: MIN_DELAY_HOURS, maximum: MAX_DELAY_HOURS })
  @IsInt({ message: DELAY_MESSAGE })
  @Min(MIN_DELAY_HOURS, { message: DELAY_MESSAGE })
  @Max(MAX_DELAY_HOURS, { message: DELAY_MESSAGE })
  delayHours!: number;

  @ApiProperty({ minimum: MIN_INTERVAL_DAYS, maximum: MAX_INTERVAL_DAYS })
  @IsInt({ message: INTERVAL_MESSAGE })
  @Min(MIN_INTERVAL_DAYS, { message: INTERVAL_MESSAGE })
  @Max(MAX_INTERVAL_DAYS, { message: INTERVAL_MESSAGE })
  minIntervalDays!: number;

  @ApiProperty({ minimum: MIN_FROM_HOUR, maximum: MAX_FROM_HOUR })
  @IsInt({ message: FROM_HOUR_MESSAGE })
  @Min(MIN_FROM_HOUR, { message: FROM_HOUR_MESSAGE })
  @Max(MAX_FROM_HOUR, { message: FROM_HOUR_MESSAGE })
  sendFromHour!: number;

  @ApiProperty({ minimum: MIN_UNTIL_HOUR, maximum: MAX_UNTIL_HOUR })
  @IsInt({ message: UNTIL_HOUR_MESSAGE })
  @Min(MIN_UNTIL_HOUR, { message: UNTIL_HOUR_MESSAGE })
  @Max(MAX_UNTIL_HOUR, { message: UNTIL_HOUR_MESSAGE })
  sendUntilHour!: number;

  @ApiPropertyOptional({
    type: String,
    nullable: true,
    maxLength: REVIEW_URL_MAX,
    description:
      'https://…, sin espacios. Vacío o null = sin enlace de reseña.',
  })
  @IsOptional()
  @IsString({ message: REVIEW_URL_MESSAGE })
  @MaxLength(REVIEW_URL_MAX, { message: REVIEW_URL_MESSAGE })
  reviewUrl?: string | null;
}

// ---------------------------------------------------------------------------
// Cita
// ---------------------------------------------------------------------------

export class AppointmentSurveyDto {
  @ApiProperty({ format: 'uuid' })
  appointmentId!: string;

  @ApiProperty({ format: 'uuid' })
  patientId!: string;

  @ApiProperty({
    enum: ['NONE', 'SENT', 'PENDING_WHATSAPP', 'SKIPPED'],
    enumName: 'AppointmentSurveyStatus',
    description:
      'NONE = aún no se decidió (o la sede no la tiene activa); SENT = enviada; PENDING_WHATSAPP = lista para que recepción la mande por WhatsApp; SKIPPED = omitida (ver reason).',
  })
  status!: 'NONE' | 'SENT' | 'PENDING_WHATSAPP' | 'SKIPPED';

  @ApiProperty({
    enum: ['EMAIL', 'WHATSAPP'],
    enumName: 'SatisfactionSurveyChannel',
    nullable: true,
  })
  channel!: 'EMAIL' | 'WHATSAPP' | null;

  @ApiProperty(SKIP_REASON_PROPERTY)
  reason!: (typeof SKIP_REASONS)[number] | null;

  @ApiProperty({
    type: String,
    nullable: true,
    example: 'a***@correo.com',
    description:
      'Destino enmascarado (email o los 4 últimos dígitos del móvil).',
  })
  recipientMasked!: string | null;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  sentAt!: Date | null;

  @ApiProperty({
    type: String,
    format: 'date-time',
    nullable: true,
    description: 'El enlace vale 7 días desde el envío.',
  })
  expiresAt!: Date | null;

  @ApiProperty({
    description:
      'Si el paciente ya respondió. La nota y el comentario solo salen en el informe (administración).',
  })
  answered!: boolean;
}

export class SurveyWhatsAppLinkDto extends AppointmentSurveyDto {
  @ApiProperty({
    example: '584121234567',
    description: 'Dígitos para https://wa.me/<dígitos>?text=…',
  })
  whatsappPhone!: string;

  @ApiProperty({
    description:
      'Texto prellenado (el de la clínica del catálogo de Mensajes o el de siempre), con el enlace firmado de la encuesta. Nada clínico.',
  })
  whatsappText!: string;
}

// ---------------------------------------------------------------------------
// Página pública
// ---------------------------------------------------------------------------

export class PublicSurveyDto {
  @ApiProperty({ example: 'Clínica Dental Altamira' })
  clinicName!: string;

  @ApiProperty({ example: 'martes 20 de octubre de 2026' })
  visitDateLabel!: string;

  @ApiProperty({ enum: ['es', 'en'], enumName: 'SurveyLanguage' })
  language!: 'es' | 'en';

  @ApiProperty({ type: String, format: 'date-time' })
  expiresAt!: Date;

  @ApiProperty()
  answered!: boolean;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Solo cuando ya se respondió; el mismo para cualquier nota.',
  })
  reviewUrl!: string | null;
}

export class AnswerSurveyDto {
  @ApiProperty({ minimum: 0, maximum: 10, example: 9 })
  @IsInt({ message: 'La nota va de 0 a 10.' })
  @Min(0, { message: 'La nota va de 0 a 10.' })
  @Max(10, { message: 'La nota va de 0 a 10.' })
  score!: number;

  @ApiPropertyOptional({
    type: String,
    nullable: true,
    maxLength: SURVEY_COMMENT_MAX,
    description: 'Opcional. Solo lo lee la administración de la clínica.',
  })
  @IsOptional()
  @IsString({ message: 'El comentario tiene que ser texto.' })
  @MaxLength(SURVEY_COMMENT_MAX, {
    message: `El comentario admite como mucho ${SURVEY_COMMENT_MAX} caracteres.`,
  })
  comment?: string | null;
}

export class PublicSurveyAnswerDto {
  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'El enlace de reseña de la sede, el MISMO para cualquier nota (sin filtro). null = la sede no tiene.',
  })
  reviewUrl!: string | null;
}

// ---------------------------------------------------------------------------
// Informe
// ---------------------------------------------------------------------------

export class SatisfactionReportQueryDto {
  @ApiProperty({
    example: '2026-10-01',
    description: `Primer día del período (AAAA-MM-DD, día del envío en la zona de la sede). Como mucho 366 días; entre ${PERIOD_DAY_MIN} y ${PERIOD_DAY_MAX}.`,
  })
  @Matches(CIVIL_DATE, { message: 'from debe ser una fecha AAAA-MM-DD.' })
  from!: string;

  @ApiProperty({ example: '2026-10-31', description: 'Último día (inclusive)' })
  @Matches(CIVIL_DATE, { message: 'to debe ser una fecha AAAA-MM-DD.' })
  to!: string;

  @ApiPropertyOptional({
    format: 'uuid',
    description:
      'Solo esta sede (403 si no es de las del usuario o no es de la clínica). Sin él, todas las sedes que ve.',
  })
  @IsOptional()
  @IsUUID('all', { message: 'locationId debe ser un UUID.' })
  locationId?: string;

  @ApiPropertyOptional({
    format: 'uuid',
    description: 'Solo las visitas de este profesional.',
  })
  @IsOptional()
  @IsUUID('all', { message: 'providerId debe ser un UUID.' })
  providerId?: string;
}

class SurveyFiguresDto {
  @ApiProperty() sent!: number;
  @ApiProperty() answered!: number;
  @ApiProperty({
    type: Number,
    nullable: true,
    description: '% con una decimal; null sin envíos',
  })
  responseRate!: number | null;
  @ApiProperty() promoters!: number;
  @ApiProperty() passives!: number;
  @ApiProperty() detractors!: number;
  @ApiProperty({
    type: Number,
    nullable: true,
    description: '−100 a 100; null sin respuestas',
  })
  nps!: number | null;
}

class SurveyMonthDto extends SurveyFiguresDto {
  @ApiProperty({ example: '2026-10' }) month!: string;
}

class SurveyLocationRowDto extends SurveyFiguresDto {
  @ApiProperty({ format: 'uuid' }) locationId!: string;
  @ApiProperty() locationName!: string;
}

class SurveyProviderRowDto extends SurveyFiguresDto {
  @ApiProperty({ format: 'uuid' }) providerId!: string;
  @ApiProperty() providerName!: string;
}

class SurveyCommentDto {
  @ApiProperty({ example: '2026-10-21' }) respondedOn!: string;
  @ApiProperty({ minimum: 0, maximum: 10 }) score!: number;
  @ApiProperty() comment!: string;
  @ApiProperty() locationName!: string;
  @ApiProperty() providerName!: string;
}

class SurveyPeriodDto {
  @ApiProperty({ example: '2026-10-01' }) from!: string;
  @ApiProperty({ example: '2026-10-31' }) to!: string;
}

class SurveyReportFiltersDto {
  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  locationId!: string | null;
  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  providerId!: string | null;
}

class SurveyDefinitionDto {
  @ApiProperty() label!: string;
  @ApiProperty() howItIsCalculated!: string;
}

class SurveyOptionDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty() name!: string;
}

class SurveyReportOptionsDto {
  @ApiProperty({ type: [SurveyOptionDto] }) locations!: SurveyOptionDto[];
  @ApiProperty({ type: [SurveyOptionDto] }) providers!: SurveyOptionDto[];
}

export class SatisfactionReportDto {
  @ApiProperty({ type: SurveyPeriodDto }) period!: SurveyPeriodDto;
  @ApiProperty({ type: SurveyReportFiltersDto })
  filters!: SurveyReportFiltersDto;
  @ApiProperty() restrictedToLocations!: boolean;
  @ApiProperty({ type: SurveyFiguresDto }) total!: SurveyFiguresDto;
  @ApiProperty({ type: [SurveyMonthDto] }) byMonth!: SurveyMonthDto[];
  @ApiProperty({ type: [SurveyLocationRowDto] })
  byLocation!: SurveyLocationRowDto[];
  @ApiProperty({ type: [SurveyProviderRowDto] })
  byProvider!: SurveyProviderRowDto[];
  @ApiProperty({
    type: [SurveyCommentDto],
    description: 'Los 200 más recientes, sin datos del paciente.',
  })
  comments!: SurveyCommentDto[];
  @ApiProperty() commentsTotal!: number;
  @ApiProperty({ type: [SurveyDefinitionDto] })
  definitions!: SurveyDefinitionDto[];
  @ApiProperty({ type: SurveyReportOptionsDto })
  options!: SurveyReportOptionsDto;
}
