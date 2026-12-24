import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiConflictResponse,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiNoContentResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { INTEGRATIONS_ROLES } from '../../../shared/auth/clinic-role-sets';
import { CurrentUser } from '../../../shared/auth/current-user.decorator';
import { JwtAuthGuard } from '../../../shared/auth/jwt-auth.guard';
import { Roles } from '../../../shared/auth/roles.decorator';
import { RolesGuard } from '../../../shared/auth/roles.guard';
import type { JwtPayload } from '../../../shared/crypto/token.service';
import { NoStoreHeadersInterceptor } from '../../../shared/http/no-store-headers.interceptor';
import { TenantContextInterceptor } from '../../../shared/tenancy/tenant-context.interceptor';
import { Audit } from '../../audit';
import { IntegrationsUseCases } from '../application/integrations.use-cases';
import { apiKeyStatus, type ApiKeyScope } from '../domain/api-key';
import type { WebhookEvent } from '../domain/webhook-events';
import type {
  ApiKeyRow,
  WebhookDeliveryRow,
  WebhookEndpointRow,
} from '../infrastructure/prisma-integrations.repository';
import {
  ApiKeyDto,
  CreateApiKeyDto,
  CreateWebhookEndpointDto,
  CreatedApiKeyDto,
  CreatedWebhookEndpointDto,
  UpdateWebhookEndpointDto,
  WebhookDeliveryDto,
  WebhookEndpointDto,
} from './dto/integrations.dto';

const MFA =
  '`INTEGRATIONS_MFA_REQUIRED` sin verificación en dos pasos, o sin acceso a todas las sedes que pide.';

/** DX-578: Ajustes › Integraciones. Solo ADMIN. */
@ApiTags('integrations')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
// `no-store`: la respuesta del alta lleva la clave o el secreto.
@UseInterceptors(NoStoreHeadersInterceptor, TenantContextInterceptor)
@Roles(...INTEGRATIONS_ROLES)
@Controller('integrations')
export class IntegrationsController {
  constructor(private readonly integrations: IntegrationsUseCases) {}

  @Get('api-keys')
  @ApiOperation({ summary: 'Claves de la API (las vivas primero)' })
  @ApiOkResponse({ type: [ApiKeyDto] })
  async listKeys(): Promise<ApiKeyDto[]> {
    return (await this.integrations.listKeys()).map(toKey);
  }

  @Audit({
    action: 'CREATE',
    resource: 'API_KEY',
    resourceId: { response: 'id' },
  })
  @Post('api-keys')
  @ApiOperation({ summary: 'Crear una clave de solo lectura' })
  @ApiCreatedResponse({ type: CreatedApiKeyDto })
  @ApiBadRequestResponse({ description: 'Campo no válido o caducidad pasada' })
  @ApiForbiddenResponse({ description: MFA })
  @ApiNotFoundResponse({ description: 'Sede no encontrada' })
  @ApiConflictResponse({ description: 'Demasiadas claves activas' })
  async createKey(
    @Body() dto: CreateApiKeyDto,
    @CurrentUser() user: JwtPayload,
  ): Promise<CreatedApiKeyDto> {
    const { row, key } = await this.integrations.createKey(
      {
        name: dto.name,
        scopes: dto.scopes,
        locationIds: dto.locationIds,
        expiresAt: dto.expiresAt ? new Date(dto.expiresAt) : undefined,
      },
      user.sub,
    );
    return { ...toKey(row), key };
  }

  @Audit({
    action: 'UPDATE',
    resource: 'API_KEY',
    resourceId: { param: 'id' },
    reason: 'API_KEY_REVOKED',
  })
  @Post('api-keys/:id/revoke')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Revocar una clave',
    description:
      'Corta el acceso en la siguiente petición. Idempotente. No pide verificación en dos pasos.',
  })
  @ApiOkResponse({ type: ApiKeyDto })
  @ApiNotFoundResponse({ description: 'Clave no encontrada' })
  async revokeKey(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: JwtPayload,
  ): Promise<ApiKeyDto> {
    return toKey(await this.integrations.revokeKey(id, user.sub));
  }

  @Get('webhooks')
  @ApiOperation({ summary: 'Destinos de avisos' })
  @ApiOkResponse({ type: [WebhookEndpointDto] })
  async listEndpoints(): Promise<WebhookEndpointDto[]> {
    return (await this.integrations.listEndpoints()).map(toEndpoint);
  }

  @Audit({
    action: 'CREATE',
    resource: 'WEBHOOK_ENDPOINT',
    resourceId: { response: 'id' },
  })
  @Post('webhooks')
  @ApiOperation({ summary: 'Crear un destino de avisos' })
  @ApiCreatedResponse({ type: CreatedWebhookEndpointDto })
  @ApiBadRequestResponse({
    description: '`WEBHOOK_URL_NOT_ALLOWED` u otro campo no válido',
  })
  @ApiForbiddenResponse({ description: MFA })
  @ApiConflictResponse({ description: 'Demasiados destinos' })
  async createEndpoint(
    @Body() dto: CreateWebhookEndpointDto,
    @CurrentUser() user: JwtPayload,
  ): Promise<CreatedWebhookEndpointDto> {
    const { row, secret } = await this.integrations.createEndpoint(
      { name: dto.name, url: dto.url, events: dto.events },
      user.sub,
    );
    return { ...toEndpoint(row), secret };
  }

  @Audit({
    action: 'UPDATE',
    resource: 'WEBHOOK_ENDPOINT',
    resourceId: { param: 'id' },
  })
  @Patch('webhooks/:id')
  @ApiOperation({ summary: 'Cambiar, pausar o reanudar un destino' })
  @ApiOkResponse({ type: WebhookEndpointDto })
  @ApiBadRequestResponse({
    description: '`WEBHOOK_URL_NOT_ALLOWED` u otro campo no válido',
  })
  @ApiForbiddenResponse({ description: MFA })
  @ApiNotFoundResponse({ description: 'Destino no encontrado' })
  async updateEndpoint(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateWebhookEndpointDto,
    @CurrentUser() user: JwtPayload,
  ): Promise<WebhookEndpointDto> {
    return toEndpoint(
      await this.integrations.updateEndpoint(
        id,
        {
          name: dto.name,
          url: dto.url,
          events: dto.events,
          active: dto.active,
        },
        user.sub,
      ),
    );
  }

  @Audit({
    action: 'DELETE',
    resource: 'WEBHOOK_ENDPOINT',
    resourceId: { param: 'id' },
  })
  @Delete('webhooks/:id')
  @HttpCode(204)
  @ApiOperation({ summary: 'Quitar un destino (y destruir su secreto)' })
  @ApiNoContentResponse()
  @ApiNotFoundResponse({ description: 'Destino no encontrado' })
  removeEndpoint(@Param('id', ParseUUIDPipe) id: string): Promise<void> {
    return this.integrations.removeEndpoint(id);
  }

  @Get('webhooks/:id/deliveries')
  @ApiOperation({ summary: 'Las últimas 50 entregas de un destino' })
  @ApiOkResponse({ type: [WebhookDeliveryDto] })
  @ApiNotFoundResponse({ description: 'Destino no encontrado' })
  async listDeliveries(
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<WebhookDeliveryDto[]> {
    return (await this.integrations.listDeliveries(id)).map(toDelivery);
  }

  @Audit({
    action: 'SEND',
    resource: 'WEBHOOK_ENDPOINT',
    reason: 'WEBHOOK_DELIVERY_RESENT',
  })
  @Post('webhook-deliveries/:id/resend')
  @HttpCode(200)
  @ApiOperation({ summary: 'Volver a enviar un aviso' })
  @ApiOkResponse({ type: WebhookDeliveryDto })
  @ApiNotFoundResponse({ description: 'Entrega no encontrada' })
  @ApiConflictResponse({ description: 'Ya está en camino o destino en pausa' })
  async resend(
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<WebhookDeliveryDto> {
    return toDelivery(await this.integrations.resend(id));
  }
}

function toKey(row: ApiKeyRow): ApiKeyDto {
  return {
    id: row.id,
    name: row.name,
    prefix: row.prefix,
    scopes: row.scopes as ApiKeyScope[],
    allLocations: row.allLocations,
    locations: row.locations.map(({ location }) => location),
    status: apiKeyStatus(row, new Date()),
    expiresAt: row.expiresAt,
    lastUsedAt: row.lastUsedAt,
    createdAt: row.createdAt,
    revokedAt: row.revokedAt,
    createdByName: row.createdByName,
  };
}

function toEndpoint(row: WebhookEndpointRow): WebhookEndpointDto {
  return { ...row, events: row.events as WebhookEvent[] };
}

function toDelivery(row: WebhookDeliveryRow): WebhookDeliveryDto {
  return { ...row, eventType: row.eventType as WebhookEvent };
}
