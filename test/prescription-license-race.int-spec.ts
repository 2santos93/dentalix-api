import { randomUUID } from 'node:crypto';
import { Prisma, PrismaClient } from '@prisma/client';
import { PrismaService } from '../src/shared/prisma/prisma.service';
import { TenantContextService } from '../src/shared/tenancy/tenant-context.service';
import { PrismaDocumentTypeNamesRepository } from '../src/modules/patients/infrastructure/repositories/prisma-document-type-names.repository';
import { PrismaPrescriptionRepository } from '../src/modules/prescriptions/infrastructure/repositories/prisma-prescription.repository';
import { IssuePrescriptionUseCase } from '../src/modules/prescriptions/application/use-cases/prescriptions.use-cases';
import { expectedPrescriptionHash } from '../src/modules/prescriptions/domain/prescription-hash';
import type { CreatePrescriptionRepoInput } from '../src/modules/prescriptions/domain/ports/prescription-repository.port';
import {
  type Outcome,
  pauseAfterSql,
  settle,
  sqlStop,
  waitForLockWaiters,
} from './support/postgres-concurrency';
import {
  REGIONAL_CARACAS_FIXTURE,
  locationData,
} from './support/location-fixtures';
import { purgeTenants } from './support/tenant-purge';

/**
 * DX-112 (BE-021 a): el registro profesional que trae el cuerpo de una receta
 * para un perfil sin registro se guarda en la membresía en la MISMA
 * transacción de la receta, con `WHERE "professionalLicense" IS NULL`, y la
 * receta se sella con el que queda en la fila. Paralelo real: la primera
 * receta se para con su UPDATE hecho (fila bloqueada, sin confirmar) y la
 * segunda TIENE que estar esperando ese candado (pg_locks) antes de soltarla.
 */
const raw = new PrismaClient<Prisma.PrismaClientOptions>({
  datasources: { db: { url: process.env.DIRECT_URL } },
});
const tenantContext = new TenantContextService();
const prisma = new PrismaService(tenantContext);
const repo = new PrismaPrescriptionRepository(prisma, tenantContext);
const issue = new IssuePrescriptionUseCase(
  repo,
  () => new Date(),
  new PrismaDocumentTypeNamesRepository(prisma, tenantContext),
);
const SUFFIX = `${process.pid}-${Date.now()}`;
const tenants: string[] = [];
const users: string[] = [];
const CLAIM_UPDATE = /UPDATE "clinic_memberships"/;

interface Seeded {
  tenantId: string;
  locationId: string;
  patientId: string;
  userId: string;
}

async function seedClinic(label: string): Promise<Seeded> {
  const tenant = await raw.tenant.create({
    data: {
      name: `Clínica Dental Altamira ${label}`,
      subdomain: `dx112-rx-${label}-${SUFFIX}`,
    },
  });
  tenants.push(tenant.id);
  const location = await raw.location.create({
    data: locationData(REGIONAL_CARACAS_FIXTURE, {
      tenantId: tenant.id,
      name: 'Sede Altamira',
    }),
  });
  const patient = await raw.patient.create({
    data: {
      tenantId: tenant.id,
      firstName: 'María',
      lastName: 'Rodríguez',
      docNumber: `V-${label}-${process.pid}`,
      birthDate: new Date('1985-03-14T00:00:00.000Z'),
    },
  });
  const user = await raw.user.create({
    data: {
      email: `odontologa.${label}.${SUFFIX}@clinica-caracas.test`,
      passwordHash: 'x',
      fullName: 'Dra. Carolina Pérez',
    },
  });
  users.push(user.id);
  // Perfil SIN registro profesional: el cuerpo de la receta lo aporta.
  await raw.clinicMembership.create({
    data: {
      tenantId: tenant.id,
      userId: user.id,
      role: 'DENTIST',
      professionalLicense: null,
    },
  });
  return {
    tenantId: tenant.id,
    locationId: location.id,
    patientId: patient.id,
    userId: user.id,
  };
}

const body = (professionalLicense: string) => ({
  professionalLicense,
  items: [
    {
      activeIngredient: 'Amoxicilina',
      concentration: '500 mg',
      pharmaceuticalForm: 'Cápsula',
      route: 'Oral',
      dose: '1 cápsula',
      frequency: 'Cada 8 horas',
      durationDays: 7,
      totalQuantity: 21,
      quantityUnit: 'cápsulas',
    },
  ],
});

describe('DX-112 · registro profesional en la transacción de la receta (int)', () => {
  beforeAll(async () => {
    await prisma.onModuleInit();
  });

  afterAll(async () => {
    await purgeTenants(raw, tenants);
    await raw.user.deleteMany({ where: { id: { in: users } } });
    await raw.$disconnect();
    await prisma.onModuleDestroy();
  });

  it('dos recetas a la vez con registros distintos: la membresía guarda uno y las dos se sellan con ese', async () => {
    const s = await seedClinic('dos-recetas');
    const licenses = ['MPPS-55501', 'MPPS-77702'];
    const stop = sqlStop(CLAIM_UPDATE);
    const restore = pauseAfterSql(prisma, [stop]);
    let outcomes: Outcome<Awaited<ReturnType<typeof issue.execute>>>[];
    try {
      const all = licenses.map((license) =>
        settle(
          tenantContext.run(s.tenantId, s.locationId, () =>
            issue.execute(s.patientId, body(license), s.userId),
          ),
        ),
      );
      // La primera guardó su registro y retiene la fila; la segunda espera.
      const holder = await stop.reached.wait;
      await waitForLockWaiters(raw, [holder], 1);
      stop.release.open();
      outcomes = await Promise.all(all);
    } finally {
      restore();
    }

    for (const outcome of outcomes) expect(outcome.status).toBe('fulfilled');
    const membership = await raw.clinicMembership.findFirstOrThrow({
      where: { tenantId: s.tenantId, userId: s.userId },
      select: { professionalLicense: true },
    });
    const kept = membership.professionalLicense;
    expect(licenses).toContain(kept);

    const rows = await raw.prescription.findMany({
      where: { tenantId: s.tenantId },
      include: { items: { orderBy: { position: 'asc' } } },
    });
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.professionalLicense).toBe(kept);
    }
    // El sello (hash) cubre el registro con que quedó: la receta re-sellada
    // verifica igual que la otra.
    const stored = await tenantContext.run(s.tenantId, s.locationId, () =>
      Promise.all(rows.map((row) => repo.findById(row.id))),
    );
    for (const rx of stored) {
      expect(rx).not.toBeNull();
      expect(rx!.professionalLicense).toBe(kept);
      expect(expectedPrescriptionHash(rx!)).toBe(rx!.contentHash);
    }
  });

  it('si la transacción de la receta se deshace, el registro del cuerpo tampoco queda guardado', async () => {
    const s = await seedClinic('sin-emitir');
    // La reclamación ya se hizo (UPDATE) cuando el INSERT falla: la sede no
    // existe y `findFirstOrThrow` lanza dentro de la misma transacción.
    const input = {
      locationId: randomUUID(),
      professionalLicense: 'MPPS-90003',
      items: [],
    } as unknown as CreatePrescriptionRepoInput;
    await expect(
      tenantContext.run(s.tenantId, s.locationId, () =>
        repo.create(input, undefined, {
          userId: s.userId,
          license: 'MPPS-90003',
          reseal: () => input,
        }),
      ),
    ).rejects.toThrow();
    const membership = await raw.clinicMembership.findFirstOrThrow({
      where: { tenantId: s.tenantId, userId: s.userId },
      select: { professionalLicense: true },
    });
    expect(membership.professionalLicense).toBeNull();
  });
});
