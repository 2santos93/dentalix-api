import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import type {
  OutboundMessageStatus,
  OutboundRecipientKind,
} from '@prisma/client';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  ValidateIf,
} from 'class-validator';
import {
  LEAD_RANGE_MESSAGE,
  MAX_LEAD_HOURS,
  MAX_REMINDER_LEADS,
  MIN_LEAD_HOURS,
  TOO_MANY_LEADS_MESSAGE,
} from '../../../reminders/domain/reminder-lead-hours';
import {
  CHANNEL_MESSAGES,
  MAX_MONTHLY_CAP,
  MONTHLY_CAP_MESSAGE,
} from '../../domain/whatsapp-settings';

/** DX-126-bis: el canal mal configurado según sus fallos recientes. */
export class WhatsappChannelProblemDto {
  @ApiProperty({
    description: 'Motivo en español del fallo más reciente',
    example:
      'El token de acceso del canal caducó o no es válido: cámbialo en Ajustes.',
  })
  reason!: string;

  @ApiProperty({ description: 'Mensajes que fallaron por la configuración' })
  count!: number;

  @ApiProperty({ type: String, format: 'date-time' })
  lastAt!: Date;
}

/** DX-126: el canal de WhatsApp de la clínica, sin secretos. */
export class WhatsappChannelDto {
  @ApiProperty({ description: '¿La clínica tiene su canal configurado?' })
  configured!: boolean;

  @ApiProperty({ enum: ['META'], description: 'Proveedor del canal' })
  provider!: 'META';

  @ApiProperty({ type: String, nullable: true, example: '106540352242922' })
  phoneNumberId!: string | null;

  @ApiProperty({ type: String, nullable: true, example: '102290129340398' })
  businessAccountId!: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Número de la clínica en E.164',
  })
  displayPhone!: string | null;

  @ApiProperty({ type: String, nullable: true, example: 'recordatorio_cita' })
  templateName!: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Código de idioma de Meta; null = el del locale de cada sede',
    example: 'es',
  })
  templateLanguage!: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'Tarifa propia por mensaje utility en USD (4 decimales); null = la de la plataforma',
    example: '0.0080',
  })
  utilityRateUsd!: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'Tarifa de la plataforma (WHATSAPP_UTILITY_RATE_USD); null = sin estimación',
  })
  platformUtilityRateUsd!: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Últimos 4 caracteres del token de acceso (nunca el token)',
    example: 'a1B2',
  })
  accessTokenLast4!: string | null;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  updatedAt!: Date | null;

  @ApiProperty({
    type: WhatsappChannelProblemDto,
    nullable: true,
    description:
      'DX-126-bis: errores permanentes de autenticación, permisos o plantilla en los últimos 7 días (después del último cambio del canal); null si no hay',
  })
  configProblem!: WhatsappChannelProblemDto | null;
}

const NULLABLE_TEXT = (o: object, key: string) =>
  (o as Record<string, unknown>)[key] !== null;

export class UpdateWhatsappChannelDto {
  @ApiProperty({
    description: 'Phone number ID del número en Meta (solo dígitos)',
    example: '106540352242922',
  })
  @IsString({ message: CHANNEL_MESSAGES.phoneNumberId })
  @MaxLength(30, { message: CHANNEL_MESSAGES.phoneNumberId })
  phoneNumberId!: string;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'WABA ID (opcional)',
  })
  @ValidateIf((o: object) => NULLABLE_TEXT(o, 'businessAccountId'))
  @IsString({ message: CHANNEL_MESSAGES.businessAccountId })
  @MaxLength(30, { message: CHANNEL_MESSAGES.businessAccountId })
  businessAccountId!: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Número de la clínica en E.164 (opcional)',
  })
  @ValidateIf((o: object) => NULLABLE_TEXT(o, 'displayPhone'))
  @IsString({ message: CHANNEL_MESSAGES.displayPhone })
  @MaxLength(16, { message: CHANNEL_MESSAGES.displayPhone })
  displayPhone!: string | null;

  @ApiProperty({
    description: 'Nombre de la plantilla utility aprobada',
    example: 'recordatorio_cita',
  })
  @IsString({ message: CHANNEL_MESSAGES.templateName })
  @MaxLength(512, { message: CHANNEL_MESSAGES.templateName })
  templateName!: string;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Código de idioma de Meta; null = el del locale de cada sede',
    example: 'es',
  })
  @ValidateIf((o: object) => NULLABLE_TEXT(o, 'templateLanguage'))
  @IsString({ message: CHANNEL_MESSAGES.templateLanguage })
  @MaxLength(8, { message: CHANNEL_MESSAGES.templateLanguage })
  templateLanguage!: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Tarifa por mensaje en USD; null = la de la plataforma',
    example: '0.0080',
  })
  @ValidateIf((o: object) => NULLABLE_TEXT(o, 'utilityRateUsd'))
  @IsString({ message: CHANNEL_MESSAGES.utilityRateUsd })
  @MaxLength(16, { message: CHANNEL_MESSAGES.utilityRateUsd })
  utilityRateUsd!: string | null;

  @ApiPropertyOptional({
    description:
      'Token de acceso permanente. Obligatorio al dar de alta; sin el campo se conserva.',
  })
  @IsOptional()
  @IsString({ message: CHANNEL_MESSAGES.accessToken })
  @MaxLength(2048, { message: CHANNEL_MESSAGES.accessToken })
  accessToken?: string;

  @ApiPropertyOptional({
    description:
      'App secret de la app de Meta. Obligatorio al dar de alta; sin el campo se conserva.',
  })
  @IsOptional()
  @IsString({ message: CHANNEL_MESSAGES.appSecret })
  @MaxLength(64, { message: CHANNEL_MESSAGES.appSecret })
  appSecret?: string;

  @ApiPropertyOptional({
    description:
      'Verify token del webhook (lo inventa la clínica). Obligatorio al dar de alta; sin el campo se conserva.',
  })
  @IsOptional()
  @IsString({ message: CHANNEL_MESSAGES.verifyToken })
  @MaxLength(256, { message: CHANNEL_MESSAGES.verifyToken })
  verifyToken?: string;
}

/** DX-126: WhatsApp de una sede. */
export class LocationWhatsappSettingsDto {
  @ApiProperty({ format: 'uuid' })
  locationId!: string;

  @ApiProperty({ example: 'Sede Altamira' })
  locationName!: string;

  @ApiProperty({ description: 'Recordatorios por WhatsApp activos en la sede' })
  enabled!: boolean;

  @ApiProperty({
    type: [Number],
    description:
      'Horas antes del inicio, de mayor a menor. Sin configurar: 48 y 2.',
    example: [48, 2],
  })
  leadHours!: number[];

  @ApiProperty({
    type: Number,
    nullable: true,
    description: 'Tope de mensajes por mes civil de la sede; null = sin tope',
    example: 500,
  })
  monthlyCap!: number | null;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  updatedAt!: Date | null;
}

export class UpdateLocationWhatsappSettingsDto {
  @ApiProperty({
    description:
      'Activar o desactivar los recordatorios por WhatsApp de la sede',
  })
  @IsBoolean({
    message:
      'Indica si los recordatorios por WhatsApp están activos (sí o no).',
  })
  enabled!: boolean;

  @ApiProperty({
    type: [Number],
    minItems: 0,
    maxItems: MAX_REMINDER_LEADS,
    description: `Horas antes (enteros ${MIN_LEAD_HOURS}..${MAX_LEAD_HOURS}, sin repetir). Activo exige al menos una.`,
    example: [48, 2],
  })
  @IsArray({ message: 'Las antelaciones deben ser una lista de horas.' })
  @ArrayMaxSize(MAX_REMINDER_LEADS, { message: TOO_MANY_LEADS_MESSAGE })
  @IsInt({ each: true, message: LEAD_RANGE_MESSAGE })
  @Min(MIN_LEAD_HOURS, { each: true, message: LEAD_RANGE_MESSAGE })
  @Max(MAX_LEAD_HOURS, { each: true, message: LEAD_RANGE_MESSAGE })
  leadHours!: number[];

  @ApiProperty({
    type: Number,
    nullable: true,
    description:
      'Tope de mensajes por mes de la sede (1..1 000 000); null = sin tope',
    example: 500,
  })
  @ValidateIf((o: object) => NULLABLE_TEXT(o, 'monthlyCap'))
  @IsInt({ message: MONTHLY_CAP_MESSAGE })
  @Min(1, { message: MONTHLY_CAP_MESSAGE })
  @Max(MAX_MONTHLY_CAP, { message: MONTHLY_CAP_MESSAGE })
  monthlyCap!: number | null;
}

/** DX-126: panel «Mensajes»: lo del mes de cada sede. */
export class WhatsappLocationStatsDto {
  @ApiProperty({ format: 'uuid' })
  locationId!: string;

  @ApiProperty({ example: 'Sede Altamira' })
  locationName!: string;

  @ApiProperty({
    description: 'Mes civil de la sede (AAAA-MM)',
    example: '2026-12',
  })
  month!: string;

  @ApiProperty({ description: 'Salieron (enviados, entregados o leídos)' })
  sent!: number;

  @ApiProperty({ description: 'Entregados (incluye leídos)' })
  delivered!: number;

  @ApiProperty({ description: 'Leídos' })
  read!: number;

  @ApiProperty({ description: 'Fallidos' })
  failed!: number;

  @ApiProperty({ description: 'No enviados por el tope mensual' })
  capped!: number;

  @ApiProperty({
    description:
      'No enviados por la revisión antes de enviar: el paciente sin consentimiento de WhatsApp o sin móvil válido, su responsable sin móvil válido, o la cita cancelada o reprogramada con el recordatorio ya en cola',
  })
  skipped!: number;

  @ApiProperty({ description: 'Pendientes de salir o saliendo' })
  pending!: number;

  @ApiProperty({
    description: 'Coste estimado de los enviados, en USD',
    example: 1.24,
  })
  estimatedCostUsd!: number;

  @ApiProperty({
    enum: ['USD'],
    description: 'Moneda del coste estimado: la de la tarifa de Meta (USD)',
  })
  costCurrency!: 'USD';

  @ApiProperty({
    type: Number,
    nullable: true,
    description: 'Tope mensual de la sede; null = sin tope',
  })
  monthlyCap!: number | null;

  @ApiProperty({
    description: 'La sede llegó a su tope: los recordatorios dejaron de salir',
  })
  capReached!: boolean;
}

/** DX-126-bis: `GET /whatsapp/messages`. */
export class WhatsappMessagesQueryDto {
  @ApiProperty({ format: 'uuid', description: 'Sede' })
  @IsUUID('all', { message: 'El identificador de la sede no es válido.' })
  locationId!: string;

  @ApiPropertyOptional({
    description: 'Página, desde 1 (por defecto 1)',
    minimum: 1,
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'La página tiene que ser un número entero.' })
  @Min(1, { message: 'La página empieza en 1.' })
  @Max(10_000, { message: 'La página no es válida.' })
  page?: number;
}

/** DX-126-bis: un mensaje del panel «Mensajes». */
export class WhatsappMessageDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ type: String, format: 'date-time' })
  createdAt!: Date;

  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  appointmentId!: string | null;

  @ApiProperty({
    type: String,
    format: 'date-time',
    nullable: true,
    description: 'Inicio de la cita con el que se programó el recordatorio',
  })
  appointmentStart!: Date | null;

  @ApiProperty({ type: String, nullable: true, example: 'Ana Pérez' })
  patientName!: string | null;

  @ApiProperty({ type: Number, nullable: true, example: 48 })
  leadHours!: number | null;

  @ApiProperty({
    description: 'Teléfono enmascarado («***» si no había móvil)',
    example: '+58******4567',
  })
  recipientMasked!: string;

  @ApiProperty({
    enum: ['PATIENT', 'RESPONSIBLE'],
    description: 'Al paciente o a su responsable (DX-203)',
  })
  recipientKind!: OutboundRecipientKind;

  @ApiProperty({
    enum: [
      'PENDING',
      'QUEUED',
      'SENDING',
      'SENT',
      'DELIVERED',
      'READ',
      'FAILED',
      'CANCELLED',
    ],
  })
  status!: OutboundMessageStatus;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Motivo en español del fallo o de por qué no salió',
  })
  reason!: string | null;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  sentAt!: Date | null;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  deliveredAt!: Date | null;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  readAt!: Date | null;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  failedAt!: Date | null;
}

/** DX-126-bis: el detalle del mes de una sede, paginado. */
export class WhatsappMessagePageDto {
  @ApiProperty({ format: 'uuid' })
  locationId!: string;

  @ApiProperty({ example: 'Sede Altamira' })
  locationName!: string;

  @ApiProperty({
    description: 'Mes civil de la sede (AAAA-MM)',
    example: '2026-12',
  })
  month!: string;

  @ApiProperty()
  page!: number;

  @ApiProperty()
  pageSize!: number;

  @ApiProperty()
  total!: number;

  @ApiProperty({ type: [WhatsappMessageDto] })
  items!: WhatsappMessageDto[];
}
