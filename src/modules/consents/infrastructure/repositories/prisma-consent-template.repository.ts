import { ConflictException, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../../shared/prisma/prisma.service';
import { lockRow } from '../../../../shared/prisma/lock-row';
import { TenantContextService } from '../../../../shared/tenancy/tenant-context.service';
import { ConsentTemplate } from '../../domain/entities/consent-template.entity';
import {
  ConsentTemplateRepository,
  CreateConsentTemplateRepoInput,
  UnknownConsentProcedureError,
  UpdateConsentTemplateRepoInput,
} from '../../domain/ports/consent-template-repository.port';
import type { AuditRequestContext } from '../../../audit/domain/audit-request-context';
import { configAuditEvent } from '../../../audit/domain/config-audit';
import { writeAuditEvent } from '../../../audit';
import {
  CONSENT_TEMPLATE_HIDDEN_FIELDS,
  consentTemplateSnapshot,
} from '../../domain/consent-template-audit';

/** DX-421-bis: los esperados, por nombre (también los retirados del catálogo). */
const WITH_PROCEDURES = {
  procedures: {
    orderBy: [{ catalogItem: { labelEs: 'asc' } }, { catalogItemId: 'asc' }],
    select: {
      catalogItem: { select: { id: true, code: true, labelEs: true } },
    },
  },
} as const satisfies Prisma.ConsentTemplateInclude;

type PrismaConsentTemplate = Prisma.ConsentTemplateGetPayload<{
  include: typeof WITH_PROCEDURES;
}>;

function mapToEntity(row: PrismaConsentTemplate): ConsentTemplate {
  return {
    id: row.id,
    tenantId: row.tenantId,
    title: row.title,
    body: row.body,
    active: row.active,
    version: row.version,
    procedures: row.procedures.map(({ catalogItem: c }) => ({
      catalogItemId: c.id,
      code: c.code,
      name: c.labelEs,
    })),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export const DUPLICATE_TITLE_MESSAGE =
  'Ya existe una plantilla de consentimiento con ese título.';

/**
 * El único UNIQUE que una escritura de plantillas puede violar es
 * (tenantId, title). Se traduce aquí porque, bajo RLS, Prisma no informa
 * `meta.target` y el filtro global no sabría qué mensaje dar.
 */
function rethrowDuplicateTitle(error: unknown): never {
  if (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === 'P2002'
  ) {
    throw new ConflictException(DUPLICATE_TITLE_MESSAGE);
  }
  throw error;
}

/** Todos son procedimientos vivos del catálogo de la clínica, o lanza. */
async function assertProcedures(
  tx: Prisma.TransactionClient,
  tenantId: string,
  ids: readonly string[],
): Promise<void> {
  if (ids.length === 0) return;
  const found = await tx.dentalCatalogItem.count({
    where: {
      tenantId,
      id: { in: [...ids] },
      kind: 'PROCEDURE',
      deletedAt: null,
    },
  });
  if (found !== ids.length) throw new UnknownConsentProcedureError();
}

@Injectable()
export class PrismaConsentTemplateRepository implements ConsentTemplateRepository {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tenantContext: TenantContextService,
  ) {}

  list(params?: { active?: boolean }): Promise<ConsentTemplate[]> {
    return this.prisma.runWithTenant(async (tx) => {
      const rows = await tx.consentTemplate.findMany({
        where: params?.active === undefined ? {} : { active: params.active },
        orderBy: { title: 'asc' },
        include: WITH_PROCEDURES,
      });
      return rows.map(mapToEntity);
    });
  }

  findById(id: string): Promise<ConsentTemplate | null> {
    return this.prisma.runWithTenant(async (tx) => {
      const row = await tx.consentTemplate.findFirst({
        where: { id },
        include: WITH_PROCEDURES,
      });
      return row ? mapToEntity(row) : null;
    });
  }

  async create(
    input: CreateConsentTemplateRepoInput,
    audit: AuditRequestContext,
  ): Promise<ConsentTemplate> {
    const tenantId = this.tenantContext.requireTenantId();
    return this.prisma
      .runWithTenant(async (tx) => {
        await assertProcedures(tx, tenantId, input.procedureIds);
        const created = mapToEntity(
          await tx.consentTemplate.create({
            data: {
              tenantId,
              title: input.title,
              body: input.body,
              active: input.active,
              createdById: input.createdById,
              updatedById: input.createdById,
              procedures: {
                create: input.procedureIds.map((catalogItemId) => ({
                  tenantId,
                  catalogItemId,
                })),
              },
            },
            include: WITH_PROCEDURES,
          }),
        );
        await writeAuditEvent(
          tx,
          configAuditEvent(audit, {
            action: 'CREATE',
            resourceType: 'CONSENT_TEMPLATE',
            resourceId: created.id,
            reason: 'CONSENT_TEMPLATE_CREATED',
            after: consentTemplateSnapshot(created),
            hiddenFields: CONSENT_TEMPLATE_HIDDEN_FIELDS,
          }),
        );
        return created;
      })
      .catch(rethrowDuplicateTitle);
  }

  /**
   * `update` por `id` bajo RLS: una plantilla de otra clínica no es visible y
   * Prisma lanza P2025; el use-case ya comprobó antes que existe aquí.
   */
  async update(
    id: string,
    input: UpdateConsentTemplateRepoInput,
    audit: AuditRequestContext,
  ): Promise<ConsentTemplate> {
    const tenantId = this.tenantContext.requireTenantId();
    return this.prisma
      .runWithTenant(async (tx) => {
        // DX-360: el antes, con la fila bloqueada hasta el final.
        await lockRow(tx, 'consent_templates', id);
        const before = mapToEntity(
          await tx.consentTemplate.findUniqueOrThrow({
            where: { id },
            include: WITH_PROCEDURES,
          }),
        );
        if (input.procedureIds) {
          const had = new Set(before.procedures.map((p) => p.catalogItemId));
          const added = input.procedureIds.filter((p) => !had.has(p));
          await assertProcedures(tx, tenantId, added);
          // Configuración, no datos: el conjunto se sustituye (allowlist en
          // no-hard-delete.ts) y el cambio queda en la auditoría.
          // eslint-disable-next-line no-restricted-syntax
          await tx.consentTemplateProcedure.deleteMany({
            where: {
              tenantId,
              templateId: id,
              catalogItemId: { notIn: input.procedureIds },
            },
          });
          await tx.consentTemplateProcedure.createMany({
            data: added.map((catalogItemId) => ({
              tenantId,
              templateId: id,
              catalogItemId,
            })),
          });
        }
        const after = mapToEntity(
          await tx.consentTemplate.update({
            where: { id },
            data: {
              title: input.title,
              body: input.body,
              active: input.active,
              updatedById: input.updatedById,
              ...(input.bumpVersion ? { version: { increment: 1 } } : {}),
            },
            include: WITH_PROCEDURES,
          }),
        );
        const event = configAuditEvent(audit, {
          action: 'UPDATE',
          resourceType: 'CONSENT_TEMPLATE',
          resourceId: id,
          reason: 'CONSENT_TEMPLATE_UPDATED',
          before: consentTemplateSnapshot(before),
          after: consentTemplateSnapshot(after),
          hiddenFields: CONSENT_TEMPLATE_HIDDEN_FIELDS,
        });
        if (event) await writeAuditEvent(tx, event);
        return after;
      })
      .catch(rethrowDuplicateTitle);
  }
}
