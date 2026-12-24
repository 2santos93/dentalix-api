import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../shared/prisma/prisma.service';
import {
  staffDisplayName,
  staffNameSelect,
} from '../../../shared/staff/staff-display-name';
import { TenantContextService } from '../../../shared/tenancy/tenant-context.service';
import { writeAuditEvent } from '../../audit';
import type { ApiKeyScope } from '../domain/api-key';
import { DELIVERY_RETENTION_DAYS } from '../domain/webhook-events';

const keySelect = (tenantId: string) =>
  ({
    id: true,
    name: true,
    prefix: true,
    scopes: true,
    allLocations: true,
    expiresAt: true,
    lastUsedAt: true,
    createdAt: true,
    revokedAt: true,
    createdBy: { select: staffNameSelect(tenantId) },
    locations: { select: { location: { select: { id: true, name: true } } } },
  }) satisfies Prisma.ApiKeySelect;
type StoredApiKey = Prisma.ApiKeyGetPayload<{
  select: ReturnType<typeof keySelect>;
}>;
export type ApiKeyRow = Omit<StoredApiKey, 'createdBy'> & {
  createdByName: string;
};

function toKeyRow({ createdBy, ...row }: StoredApiKey): ApiKeyRow {
  return { ...row, createdByName: staffDisplayName(createdBy) };
}

const ENDPOINT_SELECT = {
  id: true,
  name: true,
  url: true,
  events: true,
  active: true,
  createdAt: true,
} satisfies Prisma.WebhookEndpointSelect;
export type WebhookEndpointRow = Prisma.WebhookEndpointGetPayload<{
  select: typeof ENDPOINT_SELECT;
}>;

const DELIVERY_SELECT = {
  id: true,
  eventType: true,
  resourceId: true,
  occurredAt: true,
  state: true,
  attempts: true,
  lastAttemptAt: true,
  responseStatus: true,
  durationMs: true,
  errorCode: true,
} satisfies Prisma.WebhookDeliverySelect;
export type WebhookDeliveryRow = Prisma.WebhookDeliveryGetPayload<{
  select: typeof DELIVERY_SELECT;
}>;

export interface AuthenticatedApiKey {
  id: string;
  scopes: string[];
  allLocations: boolean;
  expiresAt: Date | null;
  revokedAt: Date | null;
  lastUsedAt: Date | null;
  locationIds: string[];
}

export interface NewApiKeyRow {
  name: string;
  prefix: string;
  keyHash: string;
  scopes: ApiKeyScope[];
  /** null = todas las sedes. */
  locationIds: string[] | null;
  expiresAt: Date | null;
  createdById: string;
}

export interface NewWebhookEndpointRow {
  id: string;
  name: string;
  url: string;
  events: string[];
  secretCipher: string;
  createdById: string;
}

export interface DeliveryOutcome {
  state: 'PENDING' | 'DELIVERED' | 'FAILED';
  responseStatus: number | null;
  durationMs: number | null;
  errorCode: string | null;
}

/** DX-578: claves de la API, destinos de avisos y entregas (todo con RLS). */
@Injectable()
export class PrismaIntegrationsRepository {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tenantContext: TenantContextService,
  ) {}

  /** `users` es global: ¿tiene activa la verificación en dos pasos? */
  async hasMfa(userId: string): Promise<boolean> {
    const user = await this.prisma.user.findFirst({
      where: { id: userId, deletedAt: null, mfaEnabledAt: { not: null } },
      select: { id: true },
    });
    return user !== null;
  }

  // --- claves ---------------------------------------------------------------

  async listKeys(): Promise<ApiKeyRow[]> {
    const tenantId = this.tenantContext.requireTenantId();
    const rows = await this.prisma.runWithTenant((tx) =>
      tx.apiKey.findMany({
        select: keySelect(tenantId),
        orderBy: [
          { revokedAt: { sort: 'desc', nulls: 'first' } },
          { createdAt: 'desc' },
        ],
        take: 200,
      }),
    );
    return rows.map(toKeyRow);
  }

  /** null si ya hay `maxActive` vivas. */
  createKey(
    input: NewApiKeyRow,
    maxActive: number,
  ): Promise<ApiKeyRow | 'LOCATION_NOT_FOUND' | null> {
    const tenantId = this.tenantContext.requireTenantId();
    return this.prisma.runWithTenant(async (tx) => {
      // Dos altas a la vez no se saltan el tope.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`api-keys:${tenantId}`}, 0))`;
      const active = await tx.apiKey.count({
        where: {
          revokedAt: null,
          OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
        },
      });
      if (active >= maxActive) return null;
      if (input.locationIds) {
        const found = await tx.location.count({
          where: { id: { in: input.locationIds }, deletedAt: null },
        });
        if (found !== input.locationIds.length) return 'LOCATION_NOT_FOUND';
      }
      const { id } = await tx.apiKey.create({
        data: {
          tenantId,
          name: input.name,
          prefix: input.prefix,
          keyHash: input.keyHash,
          scopes: input.scopes,
          allLocations: input.locationIds === null,
          expiresAt: input.expiresAt,
          createdById: input.createdById,
        },
        select: { id: true },
      });
      if (input.locationIds) {
        await tx.apiKeyLocation.createMany({
          data: input.locationIds.map((locationId) => ({
            tenantId,
            apiKeyId: id,
            locationId,
          })),
        });
      }
      return toKeyRow(
        await tx.apiKey.findUniqueOrThrow({
          where: { id },
          select: keySelect(tenantId),
        }),
      );
    });
  }

  /** Idempotente: la segunda vez conserva quién y cuándo la revocó. */
  revokeKey(id: string, userId: string): Promise<ApiKeyRow | null> {
    const tenantId = this.tenantContext.requireTenantId();
    return this.prisma.runWithTenant(async (tx) => {
      await tx.apiKey.updateMany({
        where: { id, revokedAt: null },
        data: { revokedAt: new Date(), revokedById: userId },
      });
      const row = await tx.apiKey.findUnique({
        where: { id },
        select: keySelect(tenantId),
      });
      return row && toKeyRow(row);
    });
  }

  findKeyByHash(
    tenantId: string,
    keyHash: string,
  ): Promise<AuthenticatedApiKey | null> {
    return this.prisma.runWithTenant(tenantId, async (tx) => {
      const key = await tx.apiKey.findUnique({
        where: { tenantId_keyHash: { tenantId, keyHash } },
        select: {
          id: true,
          scopes: true,
          allLocations: true,
          expiresAt: true,
          revokedAt: true,
          lastUsedAt: true,
          locations: { select: { locationId: true } },
        },
      });
      if (!key) return null;
      const { locations, ...rest } = key;
      return { ...rest, locationIds: locations.map((l) => l.locationId) };
    });
  }

  /**
   * Apunta el uso: `lastUsedAt` (el llamador lo pide como mucho una vez por
   * minuto) y, la primera vez de cada día UTC, un evento de auditoría. El
   * `where` por el valor leído deja un solo ganador entre peticiones a la vez.
   */
  async touchKey(
    tenantId: string,
    key: Pick<AuthenticatedApiKey, 'id' | 'lastUsedAt'>,
    now: Date,
    request: {
      requestId: string | null;
      ip: string | null;
      userAgent: string | null;
    },
  ): Promise<void> {
    await this.prisma.runWithTenant(tenantId, async (tx) => {
      const { count } = await tx.apiKey.updateMany({
        where: { id: key.id, lastUsedAt: key.lastUsedAt },
        data: { lastUsedAt: now },
      });
      const day = (date: Date) => date.toISOString().slice(0, 10);
      if (count === 0) return;
      if (key.lastUsedAt && day(key.lastUsedAt) === day(now)) return;
      await writeAuditEvent(tx, {
        tenantId,
        locationId: null,
        actor: { kind: 'public' },
        action: 'VIEW',
        resourceType: 'API_KEY',
        resourceId: key.id,
        patient: null,
        ...request,
        metadata: { origin: 'API_KEY', reason: 'API_KEY_USED' },
      });
    });
  }

  // --- destinos -------------------------------------------------------------

  listEndpoints(): Promise<WebhookEndpointRow[]> {
    return this.prisma.runWithTenant((tx) =>
      tx.webhookEndpoint.findMany({
        where: { deletedAt: null },
        select: ENDPOINT_SELECT,
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      }),
    );
  }

  createEndpoint(
    input: NewWebhookEndpointRow,
    max: number,
  ): Promise<WebhookEndpointRow | null> {
    const tenantId = this.tenantContext.requireTenantId();
    return this.prisma.runWithTenant(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`webhooks:${tenantId}`}, 0))`;
      if (
        (await tx.webhookEndpoint.count({ where: { deletedAt: null } })) >= max
      ) {
        return null;
      }
      return tx.webhookEndpoint.create({
        data: { ...input, tenantId },
        select: ENDPOINT_SELECT,
      });
    });
  }

  updateEndpoint(
    id: string,
    patch: { name?: string; url?: string; events?: string[]; active?: boolean },
  ): Promise<WebhookEndpointRow | null> {
    return this.prisma.runWithTenant(async (tx) => {
      const { count } = await tx.webhookEndpoint.updateMany({
        where: { id, deletedAt: null },
        data: patch,
      });
      return count === 0
        ? null
        : tx.webhookEndpoint.findUnique({
            where: { id },
            select: ENDPOINT_SELECT,
          });
    });
  }

  async endpointExists(id: string): Promise<boolean> {
    const found = await this.prisma.runWithTenant((tx) =>
      tx.webhookEndpoint.count({ where: { id, deletedAt: null } }),
    );
    return found > 0;
  }

  async removeEndpoint(id: string): Promise<boolean> {
    const { count } = await this.prisma.runWithTenant((tx) =>
      tx.webhookEndpoint.updateMany({
        where: { id, deletedAt: null },
        // El secreto deja de existir con el destino.
        data: { deletedAt: new Date(), active: false, secretCipher: '' },
      }),
    );
    return count > 0;
  }

  // --- entregas -------------------------------------------------------------

  /** null si el destino no es de esta clínica. */
  listDeliveries(
    endpointId: string,
    limit: number,
  ): Promise<WebhookDeliveryRow[] | null> {
    return this.prisma.runWithTenant(async (tx) => {
      const endpoint = await tx.webhookEndpoint.findFirst({
        where: { id: endpointId, deletedAt: null },
        select: { id: true },
      });
      if (!endpoint) return null;
      return tx.webhookDelivery.findMany({
        where: { endpointId },
        select: DELIVERY_SELECT,
        orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }],
        take: limit,
      });
    });
  }

  /**
   * Deja la entrega otra vez pendiente y encola su trabajo en la MISMA
   * transacción. `BUSY` si ya está en curso (dos clics no la mandan dos veces).
   */
  reopenDelivery(
    id: string,
    enqueue: (tx: Prisma.TransactionClient) => Promise<unknown>,
  ): Promise<WebhookDeliveryRow | 'NOT_FOUND' | 'BUSY' | 'DISABLED'> {
    return this.prisma.runWithTenant(async (tx) => {
      const delivery = await tx.webhookDelivery.findUnique({
        where: { id },
        select: { endpoint: { select: { active: true, deletedAt: true } } },
      });
      if (!delivery || delivery.endpoint.deletedAt) return 'NOT_FOUND';
      if (!delivery.endpoint.active) return 'DISABLED';
      const { count } = await tx.webhookDelivery.updateMany({
        where: { id, state: { not: 'PENDING' } },
        data: { state: 'PENDING' },
      });
      if (count === 0) return 'BUSY';
      await enqueue(tx);
      return tx.webhookDelivery.findUniqueOrThrow({
        where: { id },
        select: DELIVERY_SELECT,
      });
    });
  }

  findDelivery(id: string) {
    return this.prisma.runWithTenant((tx) =>
      tx.webhookDelivery.findUnique({
        where: { id },
        select: {
          id: true,
          tenantId: true,
          eventType: true,
          resourceId: true,
          locationId: true,
          occurredAt: true,
          state: true,
          endpoint: {
            select: {
              id: true,
              url: true,
              secretCipher: true,
              active: true,
              deletedAt: true,
            },
          },
        },
      }),
    );
  }

  async recordAttempt(id: string, outcome: DeliveryOutcome): Promise<void> {
    await this.prisma.runWithTenant((tx) =>
      tx.webhookDelivery.update({
        where: { id },
        data: {
          ...outcome,
          attempts: { increment: 1 },
          lastAttemptAt: new Date(),
        },
        select: { id: true },
      }),
    );
  }

  async failDelivery(id: string, errorCode: string): Promise<void> {
    await this.prisma.runWithTenant((tx) =>
      tx.webhookDelivery.updateMany({
        where: { id, state: 'PENDING' },
        data: { state: 'FAILED', errorCode },
      }),
    );
  }

  /** Entregas terminadas y caducadas de un destino. */
  async purgeDeliveries(endpointId: string, now: Date): Promise<void> {
    const before = new Date(
      now.getTime() - DELIVERY_RETENTION_DAYS * 86_400_000,
    );
    await this.prisma.runWithTenant((tx) =>
      // eslint-disable-next-line no-restricted-syntax -- registro técnico con caducidad (HARD_DELETE_ALLOWLIST)
      tx.webhookDelivery.deleteMany({
        where: {
          endpointId,
          occurredAt: { lt: before },
          state: { not: 'PENDING' },
        },
      }),
    );
  }
}
