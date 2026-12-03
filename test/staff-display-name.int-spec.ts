import { randomUUID } from 'node:crypto';
import { ClinicRole, Prisma, PrismaClient } from '@prisma/client';
import { PrismaService } from '../src/shared/prisma/prisma.service';
import { TenantContextService } from '../src/shared/tenancy/tenant-context.service';
import { PrismaStaffRepository } from '../src/modules/staff/infrastructure/repositories/prisma-staff.repository';
import {
  UpdateStaffUseCase,
  type UpdateStaffInput,
} from '../src/modules/staff/application/use-cases/update-staff.use-case';
import type { AuditRequestContext } from '../src/modules/audit/domain/audit-request-context';
import { purgeTenantsAndMembersBySubdomain } from './support/tenant-purge';

/**
 * SEC-015: `PATCH /staff/:userId` escribía `users.fullName`, una fila GLOBAL
 * sin RLS. El ADMIN de la clínica A podía renombrar («NO CONTRATAR») a una
 * odontóloga que también trabaja en B, y B lo veía. Ahora el ADMIN solo fija
 * `clinic_memberships.displayName` de SU clínica. Se prueba como dentalix_app
 * bajo la RLS FORCE de `clinic_memberships`, con dos clínicas y una persona
 * compartida.
 */
const raw = new PrismaClient<Prisma.PrismaClientOptions>({
  datasources: { db: { url: process.env.DIRECT_URL } },
});

const RUN = randomUUID().slice(0, 8);
const SUBDOMAINS = [`sec015-a-${RUN}`, `sec015-b-${RUN}`];
const EMAIL_DOMAIN = `@sec015-${RUN}.test`;
const ACCOUNT_NAME = 'Dra. María Rondón';

describe('SEC-015 · el ADMIN de una clínica no renombra a la persona en otra (int, RLS FORCE)', () => {
  const tenantContext = new TenantContextService();
  const prisma = new PrismaService(tenantContext);
  const repo = new PrismaStaffRepository(prisma, tenantContext);
  const updateStaff = new UpdateStaffUseCase(repo);
  let tenantA: string;
  let tenantB: string;
  let adminA: string;
  let shared: string;

  async function newUser(name: string, fullName: string): Promise<string> {
    const user = await raw.user.create({
      data: { email: `${name}${EMAIL_DOMAIN}`, passwordHash: 'x', fullName },
      select: { id: true },
    });
    return user.id;
  }

  const ctxA = (): AuditRequestContext => ({
    tenantId: tenantA,
    locationId: null,
    actor: { userId: adminA, role: ClinicRole.ADMIN },
    requestId: null,
    ip: null,
    userAgent: null,
  });

  const patchFromA = (input: UpdateStaffInput) =>
    tenantContext.run(tenantA, () => updateStaff.execute(input, ctxA()));

  /** Cómo ve una clínica a `shared` en el perfil, el listado y el directorio. */
  async function seenFrom(tenantId: string) {
    return tenantContext.run(tenantId, async () => {
      const detail = await repo.findDetailById(shared);
      const list = await repo.listActive();
      const byId = await repo.findById(shared);
      const directory = await repo.listDirectory({ page: 1, pageSize: 50 });
      return {
        detail: detail?.fullName,
        list: list.find((m) => m.userId === shared)?.fullName,
        byId: byId?.fullName,
        directory: directory.items.find((e) => e.id === shared)?.fullName,
      };
    });
  }

  const everywhere = (name: string) => ({
    detail: name,
    list: name,
    byId: name,
    directory: name,
  });

  const accountName = async (): Promise<string> =>
    (
      await raw.user.findUniqueOrThrow({
        where: { id: shared },
        select: { fullName: true },
      })
    ).fullName;

  beforeAll(async () => {
    await prisma.onModuleInit();
    [tenantA, tenantB] = await Promise.all(
      SUBDOMAINS.map(async (subdomain) => {
        const t = await raw.tenant.create({
          data: { name: `Clínica ${subdomain}`, subdomain },
          select: { id: true },
        });
        return t.id;
      }),
    );
    adminA = await newUser('admin-a', 'Admin A');
    await raw.clinicMembership.create({
      data: { tenantId: tenantA, userId: adminA, role: ClinicRole.ADMIN },
    });
    shared = await newUser('compartida', ACCOUNT_NAME);
    for (const tenantId of [tenantA, tenantB]) {
      await raw.clinicMembership.create({
        data: { tenantId, userId: shared, role: ClinicRole.DENTIST },
      });
    }
  });

  afterAll(async () => {
    await prisma.$disconnect();
    await purgeTenantsAndMembersBySubdomain(raw, SUBDOMAINS);
    await raw.$disconnect();
  }, 60_000);

  it('PATCH con fullName desde A: A ve el nuevo nombre; B y la cuenta, el de siempre', async () => {
    await patchFromA({ userId: shared, fullName: 'NO CONTRATAR' });

    expect(await accountName()).toBe(ACCOUNT_NAME);
    expect(await seenFrom(tenantB)).toEqual(everywhere(ACCOUNT_NAME));
    expect(await seenFrom(tenantA)).toEqual(everywhere('NO CONTRATAR'));
  });

  it('el perfil de A trae el visible y el de la cuenta; el de B, sin visible', async () => {
    const fromA = await tenantContext.run(tenantA, () =>
      repo.findDetailById(shared),
    );
    expect(fromA).toMatchObject({
      fullName: 'NO CONTRATAR',
      displayName: 'NO CONTRATAR',
      accountName: ACCOUNT_NAME,
    });
    const fromB = await tenantContext.run(tenantB, () =>
      repo.findDetailById(shared),
    );
    expect(fromB).toMatchObject({
      fullName: ACCOUNT_NAME,
      displayName: null,
      accountName: ACCOUNT_NAME,
    });
  });

  it('el directorio de A lo encuentra por el visible y por el de la cuenta', async () => {
    const search = (term: string) =>
      tenantContext.run(tenantA, () =>
        repo.listDirectory({ page: 1, pageSize: 50, search: term }),
      );
    expect((await search('contratar')).items.map((e) => e.id)).toEqual([
      shared,
    ]);
    expect((await search('rondón')).items.map((e) => e.id)).toEqual([shared]);
  });

  it('displayName: null lo borra y A vuelve a ver el de la cuenta', async () => {
    const member = await patchFromA({
      userId: shared,
      displayName: null,
    });
    expect(member).toMatchObject({
      fullName: ACCOUNT_NAME,
      displayName: null,
      accountName: ACCOUNT_NAME,
    });
    expect(await seenFrom(tenantA)).toEqual(everywhere(ACCOUNT_NAME));
    expect(await accountName()).toBe(ACCOUNT_NAME);
  });

  it('el CHECK de la BD rechaza un nombre visible en blanco aunque se salte la API', async () => {
    await expect(
      raw.clinicMembership.updateMany({
        where: { tenantId: tenantA, userId: shared },
        data: { displayName: '   ' },
      }),
    ).rejects.toThrow(/clinic_memberships_display_name_check/);
  });

  it('la auditoría de A anota el cambio de nombre visible sin su valor', async () => {
    const events = await raw.auditEvent.findMany({
      where: { tenantId: tenantA, resourceId: shared },
      orderBy: [{ occurredAt: 'asc' }, { id: 'asc' }],
      select: { metadata: true },
    });
    expect(events.map((e) => e.metadata)).toEqual([
      { reason: 'STAFF_UPDATED', changedFields: ['displayName'] },
      { reason: 'STAFF_UPDATED', changedFields: ['displayName'] },
    ]);
    expect(JSON.stringify(events)).not.toContain('CONTRATAR');
    expect(
      await raw.auditEvent.count({
        where: { tenantId: tenantB, resourceId: shared },
      }),
    ).toBe(0);
  });
});
