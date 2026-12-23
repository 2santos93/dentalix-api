import { Prisma, PrismaClient } from '@prisma/client';
import { PrismaService } from '../src/shared/prisma/prisma.service';
import { TenantContextService } from '../src/shared/tenancy/tenant-context.service';
import { PrismaRedosRepository } from '../src/modules/reports/infrastructure/prisma-redos.repository';
import { PrismaPlanRedoRepository } from '../src/modules/treatment-plans/infrastructure/repositories/prisma-plan-redo.repository';
import { resetDatabase } from './support/e2e-fixtures';
import { ReportSeeder } from './support/reports-fixtures';
import { purgeTenantsAndMembersBySubdomain } from './support/tenant-purge';

// DX-217 contra Postgres: FK, CHECK y guarda de los retratamientos, la fusión
// de pacientes con ellos y las consultas como dentalix_app (RLS forzada).
// `raw` (DIRECT_URL, owner) siembra.
const raw = new PrismaClient<Prisma.PrismaClientOptions>({
  datasources: { db: { url: process.env.DIRECT_URL } },
});
const OCTOBER = { from: '2026-10-01', to: '2026-10-31' };
const AT = new Date('2026-10-05T15:00:00Z');

interface Seeded {
  tenantId: string;
  location: string;
  catalogItemId: string;
  dentist: { id: string; userId: string };
  patientId: string;
  planId: string;
  itemId: string;
}

async function seedClinic(subdomain: string): Promise<Seeded> {
  const tenant = await raw.tenant.create({
    data: { name: subdomain, subdomain },
  });
  const seed = new ReportSeeder(raw, tenant.id);
  const location = await seed.location('Sede principal');
  const dentist = await seed.dentist();
  const catalog = await raw.dentalCatalogItem.create({
    data: {
      tenantId: tenant.id,
      code: `COR-${subdomain}`,
      kind: 'PROCEDURE',
      labelEs: 'Corona',
      color: '#123456',
      warrantyMonths: 12,
    },
  });
  const patientId = await seed.patient(subdomain);
  const base = {
    tenantId: tenant.id,
    location,
    catalogItemId: catalog.id,
    dentist,
    patientId,
  };
  const planId = await plan(base);
  return { ...base, planId, itemId: await done(base, planId) };
}

type Base = Omit<Seeded, 'planId' | 'itemId'>;

async function plan(c: Base, patientId = c.patientId): Promise<string> {
  const row = await raw.treatmentPlan.create({
    data: {
      tenantId: c.tenantId,
      patientId,
      currency: 'USD',
      status: 'ACCEPTED',
    },
  });
  return row.id;
}

async function done(
  c: Base,
  planId: string,
  completedAt = AT,
  patientId = c.patientId,
): Promise<string> {
  const row = await raw.treatmentPlanItem.create({
    data: {
      tenantId: c.tenantId,
      planId,
      patientId,
      toothNumber: '16',
      catalogItemId: c.catalogItemId,
      price: 300,
      status: 'DONE',
      performedById: c.dentist.userId,
      performedByMembershipId: c.dentist.id,
      performedLocationId: c.location,
      completedAt,
    },
  });
  return row.id;
}

const redo = (
  c: Base,
  planId: string,
  redoOfItemId: string,
  extra: Partial<Prisma.TreatmentPlanItemUncheckedCreateInput> = {},
) =>
  raw.treatmentPlanItem.create({
    data: {
      tenantId: c.tenantId,
      planId,
      patientId: c.patientId,
      toothNumber: '16',
      catalogItemId: c.catalogItemId,
      price: 0,
      redoOfItemId,
      redoReason: 'FAILURE',
      redoWaivedAmount: 300,
      ...extra,
    },
  });

describe('Retratamientos en la BD (DX-217, int)', () => {
  const context = new TenantContextService();
  const prisma = new PrismaService(context);
  const report = new PrismaRedosRepository(prisma, context);
  const redos = new PrismaPlanRedoRepository(prisma, context);
  let a: Seeded;
  let b: Seeded;

  beforeAll(async () => {
    await prisma.onModuleInit();
    await resetDatabase(raw);
    a = await seedClinic('dx217-a');
    b = await seedClinic('dx217-b');
  });

  afterAll(async () => {
    await prisma.onModuleDestroy();
    await purgeTenantsAndMembersBySubdomain(raw, ['dx217-a', 'dx217-b']);
    await raw.$disconnect();
  }, 60_000);

  it('la FK exige un original del mismo paciente y de la misma clínica', async () => {
    const other = await raw.patient.create({
      data: { tenantId: a.tenantId, firstName: 'Otra', lastName: 'Persona' },
    });
    const otherPlan = await plan(a, other.id);
    await expect(
      redo(a, otherPlan, a.itemId, { patientId: other.id }),
    ).rejects.toThrow(/treatment_plan_items_redo_of_fkey/);
    await expect(redo(a, a.planId, b.itemId)).rejects.toThrow(
      /treatment_plan_items_redo_of_fkey/,
    );
  });

  it.each([
    ['sin cobro pero con precio', { price: 10 }],
    ['sin motivo', { redoReason: null }],
    ['«Otro» sin nota', { redoReason: 'OTHER' as const }],
    ['cortesía sin nota', { redoCourtesy: true }],
    [
      'cortesía cobrada',
      { redoCourtesy: true, redoReasonNote: 'x', redoWaivedAmount: null },
    ],
    ['importe negativo', { redoWaivedAmount: -1 }],
    ['nota de 301', { redoReasonNote: 'x'.repeat(301) }],
    ['datos de retratamiento sin original', { redoOfItemId: null }],
  ])('el CHECK rechaza: %s', async (_label, extra) => {
    await expect(redo(a, a.planId, a.itemId, extra)).rejects.toThrow(
      /treatment_plan_items_redo_check/,
    );
  });

  it.each([-1, 121])('garantía de %i meses: la rechaza el CHECK', async (n) => {
    await expect(
      raw.dentalCatalogItem.update({
        where: { id: a.catalogItemId },
        data: { warrantyMonths: n },
      }),
    ).rejects.toThrow(/dental_catalog_items_warranty_check/);
  });

  describe('con un retratamiento registrado', () => {
    let redoId: string;
    let secondPlan: string;

    beforeAll(async () => {
      secondPlan = await plan(a);
      redoId = (await redo(a, secondPlan, a.itemId)).id;
      // Realizado sin rehacer, y uno fuera del período con el suyo.
      await done(a, a.planId);
      const september = await done(
        a,
        a.planId,
        new Date('2026-10-01T03:59:00Z'),
      );
      await redo(a, secondPlan, september);
    });

    it('sus datos no cambian, ni siquiera por el dueño', async () => {
      for (const data of [
        { redoReason: 'FRACTURE' as const },
        { redoWaivedAmount: 1 },
        { redoReasonNote: 'otra' },
      ]) {
        await expect(
          raw.treatmentPlanItem.update({ where: { id: redoId }, data }),
        ).rejects.toThrow(/retratamiento/);
      }
      await raw.treatmentPlanItem.update({
        where: { id: redoId },
        data: { notes: 'Control' },
      });
    });

    it('el informe cuenta por fecha y autor del original, en días de la sede', async () => {
      const read = (scope: {
        locationIds: string[];
        professionalId?: string;
      }) => context.run(a.tenantId, () => report.aggregate(OCTOBER, scope));
      expect(await read({ locationIds: [a.location] })).toEqual([
        {
          professionalId: a.dentist.userId,
          professionalName: 'Dra. Reportes',
          catalogItemId: a.catalogItemId,
          code: 'COR-dx217-a',
          label: 'Corona',
          currency: 'USD',
          done: 2,
          redone: 1,
          waived: 300,
        },
      ]);
      expect(await read({ locationIds: [b.location] })).toEqual([]);
      expect(
        await read({
          locationIds: [a.location],
          professionalId: b.dentist.userId,
        }),
      ).toEqual([]);
    });

    it('otra clínica no ve el original ni las garantías', async () => {
      await context.run(b.tenantId, async () => {
        expect(await redos.findSource(a.planId, a.itemId)).toBeNull();
        expect(await redos.warranties(a.planId)).toBeNull();
      });
    });

    it('la fusión de pacientes mueve juntos original y retratamiento', async () => {
      const kept = await raw.patient.create({
        data: {
          tenantId: a.tenantId,
          firstName: 'Paciente',
          lastName: 'Conservado',
        },
      });
      await prisma.runWithTenant(a.tenantId, async (tx) => {
        await tx.$queryRaw`SELECT dx_merge_patients(${a.patientId}::uuid, ${kept.id}::uuid, ${a.dentist.userId}::uuid)`;
      });
      const rows = await raw.treatmentPlanItem.findMany({
        where: { id: { in: [a.itemId, redoId] } },
        select: { patientId: true, redoOfItemId: true, redoWaivedAmount: true },
      });
      expect(rows.map((r) => r.patientId)).toEqual([kept.id, kept.id]);
      expect(rows.filter((r) => r.redoOfItemId === a.itemId)).toHaveLength(1);
    });

    it('con el plan del retratamiento cancelado, deja de contar', async () => {
      await raw.treatmentPlan.update({
        where: { id: secondPlan },
        data: { status: 'CANCELLED' },
      });
      const [row] = await context.run(a.tenantId, () =>
        report.aggregate(OCTOBER, { locationIds: [a.location] }),
      );
      expect(row).toMatchObject({ done: 2, redone: 0, waived: 0 });
      const source = await context.run(a.tenantId, () =>
        redos.findSource(a.planId, a.itemId),
      );
      expect(source).toMatchObject({ hasLiveRedo: false, warrantyMonths: 12 });
    });
  });
});
