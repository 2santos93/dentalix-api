import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { AppointmentStatus, Prisma } from '@prisma/client';
import { PrismaService } from '../../../../shared/prisma/prisma.service';
import { lockRow } from '../../../../shared/prisma/lock-row';
import type { AuditRequestContext } from '../../../audit/domain/audit-request-context';
import { writeAuditEvent } from '../../../audit/infrastructure/prisma-audit-event.repository';
import {
  chairCreatedAuditEvent,
  chairOrderAuditEvent,
  chairUpdatedAuditEvent,
  type ChairUpdateReason,
} from '../../domain/chair-audit';
import { CHAIR_NOT_FOUND_MESSAGE } from '../../domain/chair-rules';
import { TenantContextService } from '../../../../shared/tenancy/tenant-context.service';
import type { Chair } from '../../domain/entities/chair.entity';
import { DUPLICATE_CHAIR_NAME_MESSAGE } from '../../domain/chair-rules';
import type {
  ChairRepository,
  CreateChairRepoInput,
  UpdateChairRepoInput,
} from '../../domain/ports/chair-repository.port';

type PrismaChair = Prisma.ChairGetPayload<Record<string, never>>;

function mapToEntity(row: PrismaChair): Chair {
  return {
    id: row.id,
    tenantId: row.tenantId,
    locationId: row.locationId,
    name: row.name,
    sortOrder: row.sortOrder,
    defaultProviderId: row.defaultProviderId,
    active: row.active,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/**
 * Orden de las columnas de la agenda y de la lista de sillones. DX-480: el
 * mismo con que un enlace público elige el primer sillón libre.
 */
export const CHAIR_ORDER = [
  { sortOrder: 'asc' },
  { name: 'asc' },
] satisfies Prisma.ChairOrderByWithRelationInput[];

/**
 * El único UNIQUE que una escritura de sillones puede violar es
 * (tenantId, locationId, name). Bajo RLS Prisma no informa `meta.target`, así
 * que se traduce aquí (como los tipos de cita).
 */
function rethrowDuplicateName(error: unknown): never {
  if (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === 'P2002'
  ) {
    throw new ConflictException(DUPLICATE_CHAIR_NAME_MESSAGE);
  }
  throw error;
}

@Injectable()
export class PrismaChairRepository implements ChairRepository {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tenantContext: TenantContextService,
  ) {}

  /**
   * La membresía VIVA del profesional en esta clínica (RLS), que la FK
   * compuesta chairs_default_provider_fkey exige junto con el usuario. El
   * caso de uso ya comprobó que es un miembro activo.
   */
  private async membershipOf(
    tx: Prisma.TransactionClient,
    userId: string,
  ): Promise<string> {
    const membership = await tx.clinicMembership.findFirst({
      where: { userId, deletedAt: null },
      select: { id: true },
    });
    if (!membership) throw new NotFoundException('Profesional no encontrado');
    return membership.id;
  }

  listByLocation(params: {
    locationId: string;
    includeInactive: boolean;
  }): Promise<Chair[]> {
    return this.prisma.runWithTenant(async (tx) => {
      const rows = await tx.chair.findMany({
        where: {
          locationId: params.locationId,
          ...(params.includeInactive ? {} : { active: true }),
        },
        orderBy: CHAIR_ORDER,
      });
      return rows.map(mapToEntity);
    });
  }

  findById(id: string): Promise<Chair | null> {
    return this.prisma.runWithTenant(async (tx) => {
      const row = await tx.chair.findFirst({ where: { id } });
      return row ? mapToEntity(row) : null;
    });
  }

  countUpcomingAppointments(chairId: string, from: Date): Promise<number> {
    return this.prisma.runWithTenant((tx) =>
      tx.appointment.count({
        where: {
          chairId,
          start: { gte: from },
          deletedAt: null,
          status: {
            notIn: [AppointmentStatus.CANCELLED, AppointmentStatus.NO_SHOW],
          },
        },
      }),
    );
  }

  findByIds(ids: readonly string[]): Promise<Chair[]> {
    if (ids.length === 0) return Promise.resolve([]);
    return this.prisma.runWithTenant(async (tx) => {
      const rows = await tx.chair.findMany({
        where: { id: { in: [...ids] } },
        orderBy: CHAIR_ORDER,
      });
      return rows.map(mapToEntity);
    });
  }

  async create(
    input: CreateChairRepoInput,
    audit: AuditRequestContext,
  ): Promise<Chair> {
    const tenantId = this.tenantContext.requireTenantId();
    const actorId = audit.actor.userId;
    return this.prisma
      .runWithTenant(async (tx) => {
        const row = await tx.chair.create({
          data: {
            tenantId,
            locationId: input.locationId,
            name: input.name,
            sortOrder: input.sortOrder,
            defaultProviderId: input.defaultProviderId,
            defaultProviderMembershipId:
              input.defaultProviderId !== null
                ? await this.membershipOf(tx, input.defaultProviderId)
                : null,
            createdById: actorId,
            updatedById: actorId,
          },
        });
        const created = mapToEntity(row);
        // DX-512: el evento en la transacción del alta; si no se escribe,
        // no hay sillón.
        await writeAuditEvent(tx, chairCreatedAuditEvent(audit, created));
        return created;
      })
      .catch(rethrowDuplicateName);
  }

  /**
   * Por `id` bajo RLS. DX-512: el antes se lee con la fila bloqueada, así
   * otra edición del mismo sillón espera y su antes es este después.
   */
  async update(
    id: string,
    input: UpdateChairRepoInput,
    audit: AuditRequestContext,
    reason: ChairUpdateReason,
  ): Promise<Chair> {
    return this.prisma
      .runWithTenant(async (tx) => {
        if (!(await lockRow(tx, 'chairs', id))) {
          throw new NotFoundException(CHAIR_NOT_FOUND_MESSAGE);
        }
        const current = await tx.chair.findUniqueOrThrow({ where: { id } });
        let provider: Prisma.ChairUncheckedUpdateInput = {};
        if (input.defaultProviderId === null) {
          provider = {
            defaultProviderId: null,
            defaultProviderMembershipId: null,
          };
        } else if (input.defaultProviderId !== undefined) {
          provider = {
            defaultProviderId: input.defaultProviderId,
            defaultProviderMembershipId: await this.membershipOf(
              tx,
              input.defaultProviderId,
            ),
          };
        }
        const row = await tx.chair.update({
          where: { id },
          data: {
            name: input.name,
            sortOrder: input.sortOrder,
            active: input.active,
            updatedById: audit.actor.userId,
            ...provider,
          },
        });
        const updated = mapToEntity(row);
        const event = chairUpdatedAuditEvent(
          audit,
          reason,
          mapToEntity(current),
          updated,
        );
        if (event) await writeAuditEvent(tx, event);
        return updated;
      })
      .catch(rethrowDuplicateName);
  }

  reorder(
    locationId: string,
    chairIds: readonly string[],
    audit: AuditRequestContext,
  ): Promise<Chair[]> {
    const updatedById = audit.actor.userId;
    return this.prisma.runWithTenant(async (tx) => {
      // DX-512: el orden de antes con las filas de la sede bloqueadas (en
      // orden de id, el mismo para dos reordenaciones a la vez).
      await tx.$queryRaw`
        SELECT "id" FROM "chairs"
         WHERE "locationId" = ${locationId}::uuid
         ORDER BY "id"
           FOR UPDATE`;
      const before = await tx.chair.findMany({
        where: { locationId },
        orderBy: CHAIR_ORDER,
      });
      for (const [index, id] of chairIds.entries()) {
        await tx.chair.updateMany({
          where: { id, locationId },
          data: { sortOrder: index, updatedById },
        });
      }
      const rows = await tx.chair.findMany({
        where: { locationId },
        orderBy: CHAIR_ORDER,
      });
      const after = rows.map(mapToEntity);
      const event = chairOrderAuditEvent(
        audit,
        locationId,
        before.map(mapToEntity),
        after,
      );
      if (event) await writeAuditEvent(tx, event);
      return after;
    });
  }
}
