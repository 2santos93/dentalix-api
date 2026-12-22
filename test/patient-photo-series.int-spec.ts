import { createHash } from 'node:crypto';
import { Prisma, PrismaClient } from '@prisma/client';
import { PrismaPhotoSeriesRepository } from '../src/modules/patient-photo-series/infrastructure/prisma-photo-series.repository';
import { PrismaService } from '../src/shared/prisma/prisma.service';
import { TenantContextService } from '../src/shared/tenancy/tenant-context.service';
import {
  REGIONAL_CARACAS_FIXTURE,
  locationData,
} from './support/location-fixtures';

// DX-444, capa de BD: RLS, FK compuestas, guardas y carreras. Se escribe por
// la misma ruta que la app (runWithTenant, rol dentalix_app); `raw`
// (DIRECT_URL, superusuario) solo siembra, lee y limpia.
const raw = new PrismaClient<Prisma.PrismaClientOptions>({
  datasources: { db: { url: process.env.DIRECT_URL } },
});
const tenantContext = new TenantContextService();
const prisma = new PrismaService(tenantContext);
const repo = new PrismaPhotoSeriesRepository(prisma, tenantContext);

interface Seeded {
  tenantId: string;
  locationId: string;
  patientId: string;
  userId: string;
}

async function seedClinic(subdomain: string): Promise<Seeded> {
  const tenant = await raw.tenant.create({
    data: { name: subdomain, subdomain },
  });
  const tenantId = tenant.id;
  const location = await raw.location.create({
    data: locationData(REGIONAL_CARACAS_FIXTURE, { tenantId, name: 'Sede' }),
  });
  const patient = await raw.patient.create({
    data: { tenantId, firstName: 'Ana', lastName: subdomain },
  });
  const user = await raw.user.create({
    data: {
      email: `dr@${subdomain}.test`,
      passwordHash: 'x',
      fullName: 'Dra. Prueba',
    },
  });
  return {
    tenantId,
    locationId: location.id,
    patientId: patient.id,
    userId: user.id,
  };
}

let seq = 0;
async function photo(s: Seeded): Promise<string> {
  seq += 1;
  const doc = await raw.patientDocument.create({
    data: {
      tenantId: s.tenantId,
      patientId: s.patientId,
      locationId: s.locationId,
      category: 'PHOTO',
      originalName: 'foto.png',
      mimeType: 'image/png',
      sizeBytes: 1024,
      sha256: createHash('sha256').update(`serie-${seq}`).digest('hex'),
      storageKey: `tenants/${s.tenantId}/series/k-${seq}`,
      uploadedById: s.userId,
    },
  });
  return doc.id;
}

const inTenant = <T>(s: Seeded, run: () => Promise<T>) =>
  tenantContext.run(s.tenantId, run);

const newSeries = (s: Seeded) =>
  inTenant(s, () =>
    repo.create({
      patientId: s.patientId,
      locationId: s.locationId,
      template: 'ORTHODONTICS',
      takenOn: '2026-03-02',
      label: null,
      createdById: s.userId,
    }),
  );

const link = (s: Seeded, seriesId: string, position: number, doc: string) =>
  inTenant(s, () =>
    repo.linkPhoto({
      patientId: s.patientId,
      seriesId,
      position,
      documentId: doc,
      userId: s.userId,
    }),
  );

describe('patient_photo_series: RLS, FK, guardas y carreras (DX-444)', () => {
  let a: Seeded;
  let b: Seeded;

  beforeAll(async () => {
    a = await seedClinic('series-int-a');
    b = await seedClinic('series-int-b');
  });

  afterAll(async () => {
    const where = { tenantId: { in: [a.tenantId, b.tenantId] } };
    await raw.patientPhotoSeriesItem.deleteMany({ where });
    await raw.patientPhotoSeries.deleteMany({ where });
    await raw.$transaction([
      raw.$executeRaw`SET LOCAL session_replication_role = 'replica'`,
      raw.patientDocument.deleteMany({ where }),
      raw.patient.deleteMany({ where }),
      raw.location.deleteMany({ where }),
      raw.tenant.deleteMany({ where: { id: { in: where.tenantId.in } } }),
      raw.user.deleteMany({ where: { id: { in: [a.userId, b.userId] } } }),
    ]);
    await prisma.$disconnect();
    await raw.$disconnect();
  });

  it('RLS: otra clínica ni ve ni enlaza', async () => {
    const id = await newSeries(a);
    expect(await inTenant(b, () => repo.findById(a.patientId, id))).toBeNull();
    expect(
      await inTenant(b, () => repo.listByPatient(a.patientId)),
    ).toHaveLength(0);
    expect(await link(b, id, 1, await photo(b))).toBe('SERIES_NOT_FOUND');
  });

  it('FK compuestas: ni el paciente ni la sede pueden ser de otra clínica', async () => {
    for (const patch of [
      { patientId: b.patientId },
      { locationId: b.locationId },
    ]) {
      await expect(
        inTenant(a, () =>
          repo.create({
            patientId: a.patientId,
            locationId: a.locationId,
            template: 'ORTHODONTICS',
            takenOn: '2026-03-02',
            label: null,
            createdById: a.userId,
            ...patch,
          }),
        ),
      ).rejects.toMatchObject({ code: 'P2003' });
    }
  });

  it('la app no edita, no borra ni reabre series ni enlaces', async () => {
    const id = await newSeries(a);
    await link(a, id, 1, await photo(a));
    const attempt = (sql: Prisma.Sql) =>
      inTenant(a, () => prisma.runWithTenant((tx) => tx.$executeRaw(sql)));
    for (const sql of [
      Prisma.sql`UPDATE "patient_photo_series" SET "takenOn" = '2026-01-01' WHERE "id" = ${id}::uuid`,
      Prisma.sql`UPDATE "patient_photo_series_items" SET "position" = 2 WHERE "seriesId" = ${id}::uuid`,
      Prisma.sql`DELETE FROM "patient_photo_series_items" WHERE "seriesId" = ${id}::uuid`,
      Prisma.sql`DELETE FROM "patient_photo_series" WHERE "id" = ${id}::uuid`,
    ]) {
      await expect(attempt(sql)).rejects.toThrow(/DX-444|permission denied/);
    }
    expect(await inTenant(a, () => repo.void(id, a.userId, 'Error'))).toBe(
      true,
    );
    expect(await inTenant(a, () => repo.void(id, a.userId, 'Error'))).toBe(
      false,
    );
    await expect(
      attempt(
        Prisma.sql`UPDATE "patient_photo_series" SET "voidedAt" = NULL, "voidedById" = NULL, "voidReason" = NULL WHERE "id" = ${id}::uuid`,
      ),
    ).rejects.toThrow(/DX-444/);
  });

  it('el trigger rechaza una foto de otro paciente aunque se salte el caso de uso', async () => {
    const id = await newSeries(a);
    const other = await raw.patient.create({
      data: { tenantId: a.tenantId, firstName: 'Otra', lastName: 'Ficha' },
    });
    const foreign = await photo({ ...a, patientId: other.id });
    await expect(
      inTenant(a, () =>
        prisma.runWithTenant((tx) =>
          tx.patientPhotoSeriesItem.create({
            data: {
              tenantId: a.tenantId,
              seriesId: id,
              position: 1,
              documentId: foreign,
              linkedById: a.userId,
            },
          }),
        ),
      ),
    ).rejects.toThrow(/DX-444/);
  });

  it('dos personas ponen a la vez la misma toma: queda una viva y las dos en el historial', async () => {
    const id = await newSeries(a);
    const docs = await Promise.all([photo(a), photo(a), photo(a)]);
    const outcomes = await Promise.all(docs.map((doc) => link(a, id, 1, doc)));
    expect(outcomes.sort()).toEqual(['LINKED', 'REPLACED', 'REPLACED']);
    const items = await raw.patientPhotoSeriesItem.findMany({
      where: { seriesId: id },
    });
    expect(items).toHaveLength(3);
    expect(items.filter((i) => i.replacedAt === null)).toHaveLength(1);
  });

  it('la hora la pone el servidor, en UTC', async () => {
    const series = await inTenant(a, async () =>
      repo.findById(a.patientId, await newSeries(a)),
    );
    const [{ now }] = await raw.$queryRaw<
      { now: Date }[]
    >`SELECT timezone('UTC', now()) AS now`;
    expect(Math.abs(now.getTime() - series!.createdAt.getTime())).toBeLessThan(
      60_000,
    );
  });
});
