import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { WebhookDeliveryState } from '@prisma/client';
import { Transform } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsIn,
  IsISO8601,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  MinLength,
} from 'class-validator';
import {
  API_KEY_SCOPES,
  type ApiKeyScope,
  type ApiKeyStatus,
} from '../../domain/api-key';
import { WEBHOOK_EVENTS, type WebhookEvent } from '../../domain/webhook-events';
import { WEBHOOK_URL_MAX_LENGTH } from '../../domain/webhook-target';

const NAME_MAX = 80;
const NAME_MESSAGE = `Escribe un nombre de 1 a ${NAME_MAX} caracteres.`;
const SCOPES_MESSAGE = 'Elige al menos un permiso de la lista.';
const EVENTS_MESSAGE = 'Elige al menos un aviso de la lista.';
const STATUSES: ApiKeyStatus[] = ['ACTIVE', 'EXPIRED', 'REVOKED'];

const trim = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' ? value.trim() : value;

export class IntegrationLocationDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ example: 'Sede Este' })
  name!: string;
}

export class ApiKeyDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ example: 'Contabilidad' })
  name!: string;

  @ApiProperty({
    example: 'dxk_a1B2c3D4',
    description: 'Principio de la clave, para reconocerla.',
  })
  prefix!: string;

  @ApiProperty({ enum: API_KEY_SCOPES, enumName: 'ApiKeyScope', isArray: true })
  scopes!: ApiKeyScope[];

  @ApiProperty({
    description: 'Vale para todas las sedes, también las nuevas.',
  })
  allLocations!: boolean;

  @ApiProperty({
    type: [IntegrationLocationDto],
    description: 'Vacía si vale para todas.',
  })
  locations!: IntegrationLocationDto[];

  @ApiProperty({ enum: STATUSES, enumName: 'ApiKeyStatus' })
  status!: ApiKeyStatus;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  expiresAt!: Date | null;

  @ApiProperty({
    type: String,
    format: 'date-time',
    nullable: true,
    description: 'Con precisión de un minuto.',
  })
  lastUsedAt!: Date | null;

  @ApiProperty({ type: String, format: 'date-time' })
  createdAt!: Date;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  revokedAt!: Date | null;

  @ApiProperty({ example: 'Ana Rivas' })
  createdByName!: string;
}

export class CreatedApiKeyDto extends ApiKeyDto {
  @ApiProperty({
    description:
      'La clave entera. Se muestra UNA sola vez: solo queda su hash.',
  })
  key!: string;
}

export class CreateApiKeyDto {
  @ApiProperty({ minLength: 1, maxLength: NAME_MAX, example: 'Contabilidad' })
  @Transform(trim)
  @IsString({ message: NAME_MESSAGE })
  @MinLength(1, { message: NAME_MESSAGE })
  @MaxLength(NAME_MAX, { message: NAME_MESSAGE })
  name!: string;

  @ApiProperty({ enum: API_KEY_SCOPES, enumName: 'ApiKeyScope', isArray: true })
  @IsArray({ message: SCOPES_MESSAGE })
  @ArrayMinSize(1, { message: SCOPES_MESSAGE })
  @ArrayMaxSize(API_KEY_SCOPES.length, { message: SCOPES_MESSAGE })
  @ArrayUnique({ message: SCOPES_MESSAGE })
  @IsIn(API_KEY_SCOPES, { each: true, message: SCOPES_MESSAGE })
  scopes!: ApiKeyScope[];

  @ApiPropertyOptional({
    type: [String],
    format: 'uuid',
    minItems: 1,
    maxItems: 100,
    description: 'Sedes que puede leer. Sin este campo, todas.',
  })
  @IsOptional()
  @IsArray({ message: 'Las sedes no son válidas.' })
  @ArrayMinSize(1, { message: 'Elige al menos una sede.' })
  @ArrayMaxSize(100, { message: 'Son demasiadas sedes.' })
  @ArrayUnique({ message: 'Hay sedes repetidas.' })
  @IsUUID('all', { each: true, message: 'Las sedes no son válidas.' })
  locationIds?: string[];

  @ApiPropertyOptional({
    type: String,
    format: 'date-time',
    example: '2027-12-31T23:59:59-04:00',
    description: 'Con zona horaria. Sin este campo, no caduca.',
  })
  @IsOptional()
  @MaxLength(40, { message: 'La caducidad no es válida.' })
  @IsISO8601({ strict: true }, { message: 'La caducidad no es válida.' })
  @Matches(/T.*(Z|[+-]\d{2}:\d{2})$/, {
    message: 'La caducidad tiene que llevar hora y zona horaria.',
  })
  expiresAt?: string;
}

export class WebhookEndpointDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ example: 'Panel propio' })
  name!: string;

  @ApiProperty({ example: 'https://hooks.example.com/dentalix' })
  url!: string;

  @ApiProperty({
    enum: WEBHOOK_EVENTS,
    enumName: 'WebhookEvent',
    isArray: true,
  })
  events!: WebhookEvent[];

  @ApiProperty({ description: 'En pausa no se crean avisos.' })
  active!: boolean;

  @ApiProperty({ type: String, format: 'date-time' })
  createdAt!: Date;
}

export class CreatedWebhookEndpointDto extends WebhookEndpointDto {
  @ApiProperty({
    description: 'Secreto para comprobar la firma. Se muestra UNA sola vez.',
  })
  secret!: string;
}

export class CreateWebhookEndpointDto {
  @ApiProperty({ minLength: 1, maxLength: NAME_MAX, example: 'Panel propio' })
  @Transform(trim)
  @IsString({ message: NAME_MESSAGE })
  @MinLength(1, { message: NAME_MESSAGE })
  @MaxLength(NAME_MAX, { message: NAME_MESSAGE })
  name!: string;

  @ApiProperty({
    maxLength: WEBHOOK_URL_MAX_LENGTH,
    example: 'https://hooks.example.com/dentalix',
    description: 'Dirección pública con https, sin usuario, puerto ni IP.',
  })
  @Transform(trim)
  @IsString({ message: 'Escribe la dirección.' })
  @MaxLength(WEBHOOK_URL_MAX_LENGTH, {
    message: 'La dirección es demasiado larga.',
  })
  url!: string;

  @ApiProperty({
    enum: WEBHOOK_EVENTS,
    enumName: 'WebhookEvent',
    isArray: true,
  })
  @IsArray({ message: EVENTS_MESSAGE })
  @ArrayMinSize(1, { message: EVENTS_MESSAGE })
  @ArrayMaxSize(WEBHOOK_EVENTS.length, { message: EVENTS_MESSAGE })
  @ArrayUnique({ message: EVENTS_MESSAGE })
  @IsIn(WEBHOOK_EVENTS, { each: true, message: EVENTS_MESSAGE })
  events!: WebhookEvent[];
}

export class UpdateWebhookEndpointDto {
  @ApiPropertyOptional({ minLength: 1, maxLength: NAME_MAX })
  @IsOptional()
  @Transform(trim)
  @IsString({ message: NAME_MESSAGE })
  @MinLength(1, { message: NAME_MESSAGE })
  @MaxLength(NAME_MAX, { message: NAME_MESSAGE })
  name?: string;

  @ApiPropertyOptional({ maxLength: WEBHOOK_URL_MAX_LENGTH })
  @IsOptional()
  @Transform(trim)
  @IsString({ message: 'Escribe la dirección.' })
  @MaxLength(WEBHOOK_URL_MAX_LENGTH, {
    message: 'La dirección es demasiado larga.',
  })
  url?: string;

  @ApiPropertyOptional({
    enum: WEBHOOK_EVENTS,
    enumName: 'WebhookEvent',
    isArray: true,
  })
  @IsOptional()
  @IsArray({ message: EVENTS_MESSAGE })
  @ArrayMinSize(1, { message: EVENTS_MESSAGE })
  @ArrayMaxSize(WEBHOOK_EVENTS.length, { message: EVENTS_MESSAGE })
  @ArrayUnique({ message: EVENTS_MESSAGE })
  @IsIn(WEBHOOK_EVENTS, { each: true, message: EVENTS_MESSAGE })
  events?: WebhookEvent[];

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean({ message: 'Indica si el destino está activo.' })
  active?: boolean;
}

export class WebhookDeliveryDto {
  @ApiProperty({
    format: 'uuid',
    description: 'El `id` del aviso, el mismo en cada reintento.',
  })
  id!: string;

  @ApiProperty({ enum: WEBHOOK_EVENTS, enumName: 'WebhookEvent' })
  eventType!: WebhookEvent;

  @ApiProperty({ format: 'uuid', description: 'La cita o el cobro.' })
  resourceId!: string;

  @ApiProperty({ type: String, format: 'date-time' })
  occurredAt!: Date;

  @ApiProperty({ enum: WebhookDeliveryState, enumName: 'WebhookDeliveryState' })
  state!: WebhookDeliveryState;

  @ApiProperty()
  attempts!: number;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  lastAttemptAt!: Date | null;

  @ApiProperty({
    type: Number,
    nullable: true,
    description: 'Código HTTP del último intento.',
  })
  responseStatus!: number | null;

  @ApiProperty({ type: Number, nullable: true })
  durationMs!: number | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'Sin respuesta: `TIMEOUT`, `ADDRESS_NOT_ALLOWED`, `ENDPOINT_DISABLED`, `INTERRUPTED` o el código de red.',
  })
  errorCode!: string | null;
}
