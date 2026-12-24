import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { generatePublicLinkToken } from '../../../shared/public-links/public-link-token';
import { TenantContextService } from '../../../shared/tenancy/tenant-context.service';
import { JobQueue } from '../../jobs/application/job-queue.service';
import { generateApiKey, type ApiKeyScope } from '../domain/api-key';
import {
  DELIVER_WEBHOOK_JOB,
  MAX_ACTIVE_API_KEYS,
  MAX_WEBHOOK_ENDPOINTS,
  type WebhookEvent,
} from '../domain/webhook-events';
import {
  PrismaIntegrationsRepository,
  type ApiKeyRow,
  type WebhookDeliveryRow,
  type WebhookEndpointRow,
} from '../infrastructure/prisma-integrations.repository';
import { WebhookSecretCipher } from '../infrastructure/webhook-secret-cipher';
import { WebhookNetwork } from '../infrastructure/webhook-sender';

const DELIVERIES_SHOWN = 50;
const KEY_NOT_FOUND = 'Clave no encontrada';
const ENDPOINT_NOT_FOUND = 'Destino de avisos no encontrado';

export interface CreateApiKeyInput {
  name: string;
  scopes: ApiKeyScope[];
  /** Sin sedes: todas. */
  locationIds?: string[];
  expiresAt?: Date;
}

/**
 * DX-578: Ajustes › Integraciones (solo ADMIN, lo pone el controlador). Crear
 * una clave o tocar un destino exige además la verificación en dos pasos del
 * usuario, comprobada en la base. Revocar y quitar, no: cortar el acceso tiene
 * que ser inmediato. La auditoría la pone `@Audit`.
 */
@Injectable()
export class IntegrationsUseCases {
  constructor(
    private readonly repo: PrismaIntegrationsRepository,
    private readonly cipher: WebhookSecretCipher,
    private readonly network: WebhookNetwork,
    private readonly jobs: JobQueue,
    private readonly tenantContext: TenantContextService,
  ) {}

  private async assertMfa(userId: string): Promise<void> {
    if (await this.repo.hasMfa(userId)) return;
    throw new ForbiddenException({
      statusCode: 403,
      code: 'INTEGRATIONS_MFA_REQUIRED',
      message:
        'Activa la verificación en dos pasos en tu perfil para gestionar integraciones.',
    });
  }

  /** Los avisos son de toda la clínica: no los toca quien solo ve unas sedes. */
  private assertAllLocations(): void {
    if (this.tenantContext.getAllowedLocationIds() !== 'ALL') {
      throw new ForbiddenException(
        'Solo puede hacerlo quien administra todas las sedes.',
      );
    }
  }

  listKeys(): Promise<ApiKeyRow[]> {
    return this.repo.listKeys();
  }

  async createKey(
    input: CreateApiKeyInput,
    userId: string,
  ): Promise<{ row: ApiKeyRow; key: string }> {
    await this.assertMfa(userId);
    if (input.expiresAt && input.expiresAt.getTime() <= Date.now()) {
      throw new BadRequestException('La caducidad tiene que ser futura.');
    }
    if (input.locationIds) {
      input.locationIds.forEach((id) =>
        this.tenantContext.assertLocationAllowed(id),
      );
    } else {
      this.assertAllLocations();
    }
    const key = generateApiKey();
    const row = await this.repo.createKey(
      {
        name: input.name,
        prefix: key.prefix,
        keyHash: key.hash,
        scopes: input.scopes,
        locationIds: input.locationIds ?? null,
        expiresAt: input.expiresAt ?? null,
        createdById: userId,
      },
      MAX_ACTIVE_API_KEYS,
    );
    if (row === 'LOCATION_NOT_FOUND') {
      throw new NotFoundException('Sede no encontrada');
    }
    if (!row) {
      throw new ConflictException(
        `La clínica ya tiene ${MAX_ACTIVE_API_KEYS} claves activas. Revoca alguna.`,
      );
    }
    return { row, key: key.plain };
  }

  async revokeKey(id: string, userId: string): Promise<ApiKeyRow> {
    const row = await this.repo.revokeKey(id, userId);
    if (!row) throw new NotFoundException(KEY_NOT_FOUND);
    return row;
  }

  listEndpoints(): Promise<WebhookEndpointRow[]> {
    return this.repo.listEndpoints();
  }

  private assertUrl(url: string): void {
    const problem = this.network.urlProblem(url);
    if (!problem) return;
    throw new BadRequestException({
      statusCode: 400,
      code: 'WEBHOOK_URL_NOT_ALLOWED',
      problem,
      message:
        'Escribe una dirección pública que empiece por https://, sin usuario, puerto ni dirección IP.',
    });
  }

  async createEndpoint(
    input: { name: string; url: string; events: WebhookEvent[] },
    userId: string,
  ): Promise<{ row: WebhookEndpointRow; secret: string }> {
    await this.assertMfa(userId);
    this.assertAllLocations();
    this.assertUrl(input.url);
    const id = randomUUID();
    const secret = `whs_${generatePublicLinkToken()}`;
    const row = await this.repo.createEndpoint(
      {
        ...input,
        id,
        secretCipher: this.cipher.encrypt(
          secret,
          this.tenantContext.requireTenantId(),
          id,
        ),
        createdById: userId,
      },
      MAX_WEBHOOK_ENDPOINTS,
    );
    if (!row) {
      throw new ConflictException(
        `La clínica ya tiene ${MAX_WEBHOOK_ENDPOINTS} destinos de avisos.`,
      );
    }
    return { row, secret };
  }

  async updateEndpoint(
    id: string,
    patch: {
      name?: string;
      url?: string;
      events?: WebhookEvent[];
      active?: boolean;
    },
    userId: string,
  ): Promise<WebhookEndpointRow> {
    if (!(await this.repo.endpointExists(id))) {
      throw new NotFoundException(ENDPOINT_NOT_FOUND);
    }
    await this.assertMfa(userId);
    this.assertAllLocations();
    if (patch.url !== undefined) this.assertUrl(patch.url);
    const row = await this.repo.updateEndpoint(id, patch);
    if (!row) throw new NotFoundException(ENDPOINT_NOT_FOUND);
    return row;
  }

  async removeEndpoint(id: string): Promise<void> {
    this.assertAllLocations();
    if (!(await this.repo.removeEndpoint(id))) {
      throw new NotFoundException(ENDPOINT_NOT_FOUND);
    }
  }

  async listDeliveries(endpointId: string): Promise<WebhookDeliveryRow[]> {
    const rows = await this.repo.listDeliveries(endpointId, DELIVERIES_SHOWN);
    if (!rows) throw new NotFoundException(ENDPOINT_NOT_FOUND);
    return rows;
  }

  async resend(deliveryId: string): Promise<WebhookDeliveryRow> {
    this.assertAllLocations();
    const result = await this.repo.reopenDelivery(deliveryId, (tx) =>
      this.jobs.enqueue(DELIVER_WEBHOOK_JOB, { deliveryId }, { tx }),
    );
    if (result === 'NOT_FOUND') {
      throw new NotFoundException('Entrega no encontrada');
    }
    if (result === 'DISABLED') {
      throw new ConflictException(
        'Este destino está pausado. Actívalo para reenviar.',
      );
    }
    if (result === 'BUSY') {
      throw new ConflictException('Esta entrega ya está en camino.');
    }
    return result;
  }
}
