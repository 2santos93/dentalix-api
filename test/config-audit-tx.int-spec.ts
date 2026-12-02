import { NotFoundException } from '@nestjs/common';
import { ClinicRole, Prisma, PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../src/shared/prisma/prisma.service';
import { TenantContextService } from '../src/shared/tenancy/tenant-context.service';
import { PrismaChairRepository } from '../src/modules/chairs/infrastructure/repositories/prisma-chair.repository';
import { PrismaLocationRepository } from '../src/modules/locations/infrastructure/repositories/prisma-location.repository';
import type { AuditRequestContext } from '../src/modules/audit/domain/audit-request-context';
import type { AuditEventDraft } from '../src/modules/audit/domain/audit-event';
import {
  REGIONAL_CARACAS_FIXTURE,
  locationData,
} from './support/location-fixtures';

/**
 * DX-512: sillones y edición de sede escriben su evento de auditoría en la
 * MISMA transacción que el cambio. Si el INSERT del evento falla, no se
 * guarda nada: ni el cambio ni el evento.
 *
 * El fallo es de verdad de Postgres: con `mockAudit.failTenantId`, el evento
 * se escribe con el tenant de OTRA clínica y la RLS de `audit_events`
 * (WITH CHECK) rechaza el INSERT dentro de la transacción del cambio.
 */
const mockAudit: { failTenantId: string | null } = { failTenantId: null };
/** Lo que Postgres responde al INSERT del evento con el tenant ajeno. */
const RLS_REJECTED =
  /42501.*row-level security policy for table .*audit_events/;

jest.mock(
  '../src/modules/audit/infrastructure/prisma-audit-event.repository',
  () => {
    const actual = jest.requireActual<
      typeof import('../src/modules/audit/infrastructure/prisma-audit-event.repository')
    >('../src/modules/audit/infrastructure/prisma-audit-event.repository');
    return {
      ...actual,
      writeAuditEvent: (
        tx: Prisma.TransactionClient,
        draft: AuditEventDraft,
      ): Promise<void> =>
        actual.writeAuditEvent(
          tx,
          mockAudit.failTenantId
            ? { ...draft, tenantId: mockAudit.failTenantId }
            : draft,
        ),
    };
  },
);

const raw = new PrismaClient<Prisma.PrismaClientOptions>({
  datasources: { db: { url: process.env.DIRECT_URL } },
});
const tenantContext = new TenantContextService();
const prisma = new PrismaService(tenantContext);
const chairs = new PrismaChairRepository(prisma, tenantContext);
const locations = new PrismaLocationRepository(prisma, tenantContext);

interface ConfigMeta {
  reason?: string;
  changedFields?: string[];
  configChange?: {
    before?: Record<string, unknown>;
    after?: Record<string, unknown>;
  };
}

interface Clinic {
  tenantId: string;
  norte: string;
  sur: string;
  audit: AuditRequestContext;
}

async function seedClinic(label: string): Promise<Clinic> {
  const tenantId = (
    await raw.tenant.create({
      data: {
        name: `Clínica ${label}`,
        subdomain: `dx512-${label}-${Date.now()}`,
      },
      select: { id: true },
    })
  ).id;
  const sede = async (name: string) =>
    (
      await raw.location.create({
        data: locationData(REGIONAL_CARACAS_FIXTURE, { tenantId, name }),
        select: { id: true },
      })
    ).id;
  const norte = await sede('Sede Norte');
  const sur = await sede('Sede Sur');
  return {
    tenantId,
    norte,
    sur,
    audit: {
      tenantId,
      // La sede de la petición: el evento va a la del recurso.
      locationId: sur,
      actor: { userId: randomUUID(), role: ClinicRole.ADMIN },
      requestId: null,
      ip: null,
      userAgent: null,
    },
  };
}

describe('auditoría de sillones y sedes en la transacción (int, DX-512)', () => {
  let a: Clinic;
  let b: Clinic;
  const as = <T>(clinic: Clinic, fn: () => Promise<T>) =>
    tenantContext.run(clinic.tenantId, fn);
  const eventsOf = (tenantId: string, resourceId: string) =>
    raw.auditEvent.findMany({
      where: { tenantId, resourceId },
      orderBy: [{ occurredAt: 'asc' }, { id: 'asc' }],
    });

  beforeAll(async () => {
    await prisma.onModuleInit();
    a = await seedClinic('a');
    b = await seedClinic('b');
  });

  afterEach(() => {
    mockAudit.failTenantId = null;
  });

  afterAll(async () => {
    const ids = [a.tenantId, b.tenantId];
    await raw.chair.deleteMany({ where: { tenantId: { in: ids } } });
    await raw.locationScheduleRange.deleteMany({
      where: { tenantId: { in: ids } },
    });
    await raw.locationSchedule.deleteMany({ where: { tenantId: { in: ids } } });
    await raw.location.deleteMany({ where: { tenantId: { in: ids } } });
    await raw.tenant.deleteMany({ where: { id: { in: ids } } });
    await raw.$disconnect();
    await prisma.onModuleDestroy();
  });

  it('crear, editar y desactivar un sillón dejan UN evento cada uno, con antes y después, en la sede del sillón', async () => {
    const chair = await as(a, () =>
      chairs.create(
        {
          locationId: a.norte,
          name: 'Sillón 1',
          sortOrder: 0,
          defaultProviderId: null,
        },
        a.audit,
      ),
    );
    await as(a, () =>
      chairs.update(chair.id, { name: 'Sillón A' }, a.audit, 'CHAIR_UPDATED'),
    );
    await as(a, () =>
      chairs.update(chair.id, { active: false }, a.audit, 'CHAIR_DEACTIVATED'),
    );
    // Desactivar otra vez no cambia nada: sin evento.
    await as(a, () =>
      chairs.update(chair.id, { active: false }, a.audit, 'CHAIR_DEACTIVATED'),
    );

    const events = await eventsOf(a.tenantId, chair.id);
    expect(events.map((e) => [e.action, e.resourceType, e.locationId])).toEqual(
      [
        ['CREATE', 'CHAIR', a.norte],
        ['UPDATE', 'CHAIR', a.norte],
        ['UPDATE', 'CHAIR', a.norte],
      ],
    );
    expect(
      events.every(
        (e) => e.actorUserId === null || e.actorUserId === a.audit.actor.userId,
      ),
    ).toBe(true);
    expect(events.map((e) => e.metadata as ConfigMeta)).toEqual([
      {
        reason: 'CHAIR_CREATED',
        configChange: {
          after: {
            name: 'Sillón 1',
            sortOrder: 0,
            defaultProviderId: null,
            active: true,
          },
        },
      },
      {
        reason: 'CHAIR_UPDATED',
        changedFields: ['name'],
        configChange: {
          before: { name: 'Sillón 1' },
          after: { name: 'Sillón A' },
        },
      },
      {
        reason: 'CHAIR_DEACTIVATED',
        changedFields: ['active'],
        configChange: { before: { active: true }, after: { active: false } },
      },
    ]);
  });

  it('editar una sede deja UN evento con antes y después en la propia sede (con y sin campos regionales)', async () => {
    await as(a, () =>
      locations.update(
        a.norte,
        { name: 'Sede Norte II', phone: null },
        a.audit,
      ),
    );
    await as(a, () =>
      locations.updateRegional(
        a.norte,
        {},
        () => Promise.resolve({ currency: 'EUR', reviewed: true }),
        a.audit,
      ),
    );
    const events = await eventsOf(a.tenantId, a.norte);
    const updates = events.filter((e) => e.action === 'UPDATE');
    expect(updates.map((e) => [e.resourceType, e.locationId])).toEqual([
      ['LOCATION', a.norte],
      ['LOCATION', a.norte],
    ]);
    const [renamed, regional] = updates.map((e) => e.metadata as ConfigMeta);
    expect(renamed).toMatchObject({
      reason: 'LOCATION_UPDATED',
      configChange: {
        before: { name: 'Sede Norte' },
        after: { name: 'Sede Norte II' },
      },
    });
    expect(regional).toMatchObject({
      reason: 'LOCATION_UPDATED',
      changedFields: expect.arrayContaining(['currency']) as string[],
      configChange: {
        before: { currency: REGIONAL_CARACAS_FIXTURE.currency },
        after: { currency: 'EUR' },
      },
      regionalSettings: {
        before: { currency: REGIONAL_CARACAS_FIXTURE.currency },
        after: { currency: 'EUR' },
        reviewed: true,
      },
    });
  });

  describe('si el INSERT del evento falla, el cambio no se guarda', () => {
    it('alta de sillón: ni sillón ni evento', async () => {
      mockAudit.failTenantId = b.tenantId;
      await expect(
        as(a, () =>
          chairs.create(
            {
              locationId: a.norte,
              name: 'Sillón fantasma',
              sortOrder: 5,
              defaultProviderId: null,
            },
            a.audit,
          ),
        ),
      ).rejects.toThrow(RLS_REJECTED);
      expect(
        await raw.chair.count({
          where: { tenantId: a.tenantId, name: 'Sillón fantasma' },
        }),
      ).toBe(0);
      expect(
        await raw.auditEvent.count({
          where: {
            tenantId: { in: [a.tenantId, b.tenantId] },
            resourceType: 'CHAIR',
            action: 'CREATE',
            metadata: {
              path: ['configChange', 'after', 'name'],
              equals: 'Sillón fantasma',
            },
          },
        }),
      ).toBe(0);
    });

    it('edición y desactivación de sillón: la fila sigue como estaba', async () => {
      const chair = await as(a, () =>
        chairs.create(
          {
            locationId: a.norte,
            name: 'Sillón 2',
            sortOrder: 1,
            defaultProviderId: null,
          },
          a.audit,
        ),
      );
      const before = await eventsOf(a.tenantId, chair.id);
      mockAudit.failTenantId = b.tenantId;
      await expect(
        as(a, () =>
          chairs.update(
            chair.id,
            { name: 'Sillón X' },
            a.audit,
            'CHAIR_UPDATED',
          ),
        ),
      ).rejects.toThrow(RLS_REJECTED);
      await expect(
        as(a, () =>
          chairs.update(
            chair.id,
            { active: false },
            a.audit,
            'CHAIR_DEACTIVATED',
          ),
        ),
      ).rejects.toThrow(RLS_REJECTED);
      const row = await raw.chair.findUniqueOrThrow({
        where: { id: chair.id },
      });
      expect(row).toMatchObject({ name: 'Sillón 2', active: true });
      expect(await eventsOf(a.tenantId, chair.id)).toHaveLength(before.length);
      expect(await eventsOf(b.tenantId, chair.id)).toHaveLength(0);
    });

    it('edición de sede (con y sin campos regionales): la sede sigue como estaba', async () => {
      const before = await raw.location.findUniqueOrThrow({
        where: { id: a.sur },
      });
      const eventsBefore = await eventsOf(a.tenantId, a.sur);
      mockAudit.failTenantId = b.tenantId;
      await expect(
        as(a, () => locations.update(a.sur, { name: 'Sede Sur II' }, a.audit)),
      ).rejects.toThrow(RLS_REJECTED);
      await expect(
        as(a, () =>
          locations.updateRegional(
            a.sur,
            { name: 'Sede Sur III' },
            () =>
              Promise.resolve({ timeZone: 'America/New_York', reviewed: true }),
            a.audit,
          ),
        ),
      ).rejects.toThrow(RLS_REJECTED);
      const after = await raw.location.findUniqueOrThrow({
        where: { id: a.sur },
      });
      expect(after).toMatchObject({
        name: before.name,
        timeZone: before.timeZone,
        regionalSettingsReviewedAt: before.regionalSettingsReviewedAt,
      });
      expect(await eventsOf(a.tenantId, a.sur)).toHaveLength(
        eventsBefore.length,
      );
      expect(await eventsOf(b.tenantId, a.sur)).toHaveLength(0);
    });
  });

  describe('aislamiento por clínica', () => {
    it('la clínica B no edita ni desactiva un sillón de A, y no queda evento', async () => {
      const chair = await as(a, () =>
        chairs.create(
          {
            locationId: a.norte,
            name: 'Sillón 3',
            sortOrder: 2,
            defaultProviderId: null,
          },
          a.audit,
        ),
      );
      await expect(
        as(b, () =>
          chairs.update(
            chair.id,
            { name: 'Hackeado' },
            b.audit,
            'CHAIR_UPDATED',
          ),
        ),
      ).rejects.toBeInstanceOf(NotFoundException);
      await expect(
        as(b, () =>
          chairs.update(
            chair.id,
            { active: false },
            b.audit,
            'CHAIR_DEACTIVATED',
          ),
        ),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(
        await raw.chair.findUniqueOrThrow({ where: { id: chair.id } }),
      ).toMatchObject({ name: 'Sillón 3', active: true });
      expect(await eventsOf(b.tenantId, chair.id)).toHaveLength(0);
      expect(await eventsOf(a.tenantId, chair.id)).toHaveLength(1);
    });

    it('la clínica B no edita una sede de A, y no queda evento', async () => {
      const eventsBefore = await eventsOf(a.tenantId, a.norte);
      await expect(
        as(b, () => locations.update(a.norte, { name: 'Hackeada' }, b.audit)),
      ).resolves.toBeNull();
      await expect(
        as(b, () =>
          locations.updateRegional(
            a.norte,
            { name: 'Hackeada' },
            () => Promise.resolve({ reviewed: true }),
            b.audit,
          ),
        ),
      ).resolves.toBeNull();
      expect(
        (await raw.location.findUniqueOrThrow({ where: { id: a.norte } })).name,
      ).not.toBe('Hackeada');
      expect(await eventsOf(b.tenantId, a.norte)).toHaveLength(0);
      expect(await eventsOf(a.tenantId, a.norte)).toHaveLength(
        eventsBefore.length,
      );
    });

    it('el orden de los sillones queda en UN evento en su sede, sin resourceId', async () => {
      const reversed = (
        await raw.chair.findMany({
          where: { locationId: a.norte },
          orderBy: [{ sortOrder: 'desc' }, { name: 'desc' }],
          select: { id: true },
        })
      ).map((c) => c.id);
      const list = await as(a, () =>
        chairs.reorder(a.norte, reversed, a.audit),
      );
      const events = await raw.auditEvent.findMany({
        where: {
          tenantId: a.tenantId,
          resourceType: 'CHAIR',
          metadata: { path: ['reason'], equals: 'CHAIR_ORDER' },
        },
      });
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        resourceId: null,
        locationId: a.norte,
      });
      expect((events[0].metadata as ConfigMeta).configChange?.after).toEqual({
        order: list.map((c) => c.name),
      });
    });
  });

  it('dos ediciones a la vez del mismo sillón se encadenan (el antes de una es el después de la otra)', async () => {
    const chair = await as(a, () =>
      chairs.create(
        {
          locationId: a.sur,
          name: 'Sillón C',
          sortOrder: 0,
          defaultProviderId: null,
        },
        a.audit,
      ),
    );
    await Promise.all(
      [10, 20, 30, 40].map((sortOrder) =>
        as(a, () =>
          chairs.update(chair.id, { sortOrder }, a.audit, 'CHAIR_UPDATED'),
        ),
      ),
    );
    const changes = (await eventsOf(a.tenantId, chair.id))
      .filter((e) => e.action === 'UPDATE')
      .map((e) => (e.metadata as ConfigMeta).configChange);
    expect(changes).toHaveLength(4);
    for (let i = 1; i < changes.length; i++) {
      expect(changes[i]?.before?.sortOrder).toEqual(
        changes[i - 1]?.after?.sortOrder,
      );
    }
  });
});
