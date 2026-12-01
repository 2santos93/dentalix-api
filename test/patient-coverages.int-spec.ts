import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ClinicRole, Prisma, PrismaClient } from '@prisma/client';
import { PrismaService } from '../src/shared/prisma/prisma.service';
import { TenantContextService } from '../src/shared/tenancy/tenant-context.service';
import { waitForLockWaiters } from './support/locks';
import { backendPid } from './support/postgres-concurrency';
import { PrismaPayerRepository } from '../src/modules/payers/infrastructure/repositories/prisma-payer.repository';
import { PrismaPatientCoverageRepository } from '../src/modules/patient-coverages/infrastructure/repositories/prisma-patient-coverage.repository';

// DX-153, capa DB: pagadores (payers) y coberturas del paciente
// (patient_coverages). RLS FORCE, FK COMPUESTAS (cruzar clínicas falla), las
// CHECK (vigencia), los índices únicos parciales y el relleno de
// patients."legacyInsurerName" (idempotente, sin tocar el texto). Lo que se prueba va
// por la MISMA ruta que la app (runWithTenant, rol dentalix_app, sujeto a
// RLS); `raw` (DIRECT_URL, superusuario) siembra y limpia.
const raw = new PrismaClient<Prisma.PrismaClientOptions>({
  datasources: { db: { url: process.env.DIRECT_URL } },
});
const tenantContext = new TenantContextService();
const prisma = new PrismaService(tenantContext);

const SUBDOMAINS = ['dx153-int-a', 'dx153-int-b'];
const BACKFILL = readFileSync(
  join(
    __dirname,
    '../prisma/migrations/20261020210200_dx153_insurer_eps_backfill/migration.sql',
  ),
  'utf8',
)
  // SQL histórico con los nombres de hoy (migración 20261110130000): la
  // columna y la marca renombradas y el tipo genérico del código anterior.
  .replaceAll('"insurerEps"', '"legacyInsurerName"')
  .replaceAll('"migratedFromInsurerEps"', '"migratedFromLegacyInsurer"')
  .replaceAll("'OTRO'", "'OTHER'");

interface Clinic {
  tenantId: string;
  patients: string[];
  payerId: string;
}

async function seedClinic(subdomain: string): Promise<Clinic> {
  const tenant = await raw.tenant.create({
    data: { name: subdomain, subdomain },
  });
  const patients: string[] = [];
  for (const firstName of ['Uno', 'Dos']) {
    const patient = await raw.patient.create({
      data: { tenantId: tenant.id, firstName, lastName: subdomain },
    });
    patients.push(patient.id);
  }
  const payer = await raw.payer.create({
    data: {
      tenantId: tenant.id,
      name: 'Sanavida',
      type: 'PUBLIC_SYSTEM',
    },
  });
  return { tenantId: tenant.id, patients, payerId: payer.id };
}

async function cleanup(): Promise<void> {
  const tenants = await raw.tenant.findMany({
    where: { subdomain: { in: SUBDOMAINS } },
    select: { id: true },
  });
  const ids = tenants.map((t) => t.id);
  if (ids.length === 0) return;
  const where = { tenantId: { in: ids } };
  await raw.patientCoverage.deleteMany({ where });
  await raw.payer.deleteMany({ where });
  await raw.patient.deleteMany({ where });
  await raw.tenant.deleteMany({ where: { id: { in: ids } } });
}

/** Ejecuta el SQL de la migración (varias sentencias) en UNA transacción, como Prisma. */
async function runBackfill(): Promise<void> {
  const statements = BACKFILL.split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n')
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean);
  await raw.$transaction(statements.map((s) => raw.$executeRawUnsafe(s)));
}

describe('pagadores y coberturas (int, DX-153)', () => {
  let a: Clinic;
  let b: Clinic;

  beforeAll(async () => {
    await prisma.onModuleInit();
    await cleanup();
    a = await seedClinic(SUBDOMAINS[0]);
    b = await seedClinic(SUBDOMAINS[1]);
  });

  afterAll(async () => {
    await cleanup();
    await raw.$disconnect();
    await prisma.onModuleDestroy();
  });

  // El bloque del relleno comparte el estado entre sus pruebas.
  let keepCoverages = false;
  afterEach(async () => {
    if (keepCoverages) return;
    await raw.patientCoverage.deleteMany({
      where: { tenantId: { in: [a.tenantId, b.tenantId] } },
    });
  });

  function asA<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>) {
    return prisma.runWithTenant(a.tenantId, fn);
  }

  const coverage = (
    clinic: Clinic,
    patientId: string,
    extra: Partial<Prisma.PatientCoverageUncheckedCreateInput> = {},
  ): Prisma.PatientCoverageUncheckedCreateInput => ({
    tenantId: clinic.tenantId,
    patientId,
    payerId: clinic.payerId,
    ...extra,
  });

  it('RLS FORCE: ambas tablas la tienen forzada y otra clínica no ve las filas', async () => {
    const rows = await raw.$queryRaw<
      { relname: string; rls: boolean; force: boolean }[]
    >`SELECT relname, relrowsecurity AS rls, relforcerowsecurity AS force
        FROM pg_class WHERE relname IN ('payers', 'patient_coverages')
       ORDER BY relname`;
    expect(rows).toEqual([
      { relname: 'patient_coverages', rls: true, force: true },
      { relname: 'payers', rls: true, force: true },
    ]);

    await asA((tx) =>
      tx.patientCoverage.create({ data: coverage(a, a.patients[0]) }),
    );
    const fromB = await prisma.runWithTenant(b.tenantId, async (tx) => ({
      payers: await tx.payer.findMany({ where: { id: a.payerId } }),
      coverages: await tx.patientCoverage.count(),
    }));
    expect(fromB.payers).toHaveLength(0);
    expect(fromB.coverages).toBe(0);
    expect(await asA((tx) => tx.patientCoverage.count())).toBe(1);
    expect(await asA((tx) => tx.payer.count())).toBe(1);
  });

  it('FK compuesta: una cobertura de A con el pagador de B falla (23503)', async () => {
    await expect(
      raw.$executeRaw`INSERT INTO patient_coverages
        ("id", "tenantId", "patientId", "payerId", "updatedAt")
        VALUES (gen_random_uuid(), ${a.tenantId}::uuid, ${a.patients[0]}::uuid,
                ${b.payerId}::uuid, now())`,
    ).rejects.toThrow(/23503|foreign key/i);
  });

  it('an INSURER with a country inserts because payers_type_country_check no longer exists', async () => {
    // DX-326: cualquier tipo con cualquier país o ninguno.
    const [check] = await raw.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM pg_constraint
       WHERE conrelid = 'public.payers'::regclass
         AND conname = 'payers_type_country_check'`;
    expect(check.n).toBe(0);
    try {
      await expect(
        raw.$executeRaw`INSERT INTO payers
          ("id", "tenantId", "name", "type", "country", "updatedAt")
          VALUES (gen_random_uuid(), ${a.tenantId}::uuid, 'Mutua con VE',
                  'INSURER', 'ES', now())`,
      ).resolves.toBe(1);
    } finally {
      await raw.$executeRaw`DELETE FROM payers
        WHERE "tenantId" = ${a.tenantId}::uuid AND "name" = 'Mutua con VE'`;
    }
  });

  it('CHECK de vigencia: validTo anterior a validFrom se rechaza; igual o sin validTo vale', async () => {
    await expect(
      raw.patientCoverage.create({
        data: coverage(a, a.patients[0], {
          validFrom: new Date('2026-05-10'),
          validTo: new Date('2026-05-09'),
        }),
      }),
    ).rejects.toThrow(/patient_coverages_valid_range_check/);
    await raw.patientCoverage.create({
      data: coverage(a, a.patients[0], {
        validFrom: new Date('2026-05-10'),
        validTo: new Date('2026-05-10'),
      }),
    });
    await raw.patientCoverage.create({
      data: coverage(a, a.patients[1], { validFrom: new Date('2026-05-10') }),
    });
  });

  it('una sola cobertura principal viva por paciente (23505); retirada la primera, otra vale', async () => {
    const first = await asA((tx) =>
      tx.patientCoverage.create({
        data: coverage(a, a.patients[0], { isPrimary: true }),
      }),
    );
    await expect(
      asA((tx) =>
        tx.patientCoverage.create({
          data: coverage(a, a.patients[0], { isPrimary: true }),
        }),
      ),
    ).rejects.toMatchObject({ code: 'P2002' });
    await expect(
      raw.$executeRaw`INSERT INTO patient_coverages
        ("id", "tenantId", "patientId", "payerId", "isPrimary", "updatedAt")
        VALUES (gen_random_uuid(), ${a.tenantId}::uuid, ${a.patients[0]}::uuid,
                ${a.payerId}::uuid, true, now())`,
    ).rejects.toThrow(/23505|patient_coverages_one_primary_key/);

    await asA((tx) =>
      tx.patientCoverage.update({
        where: { id: first.id },
        data: { deletedAt: new Date() },
      }),
    );
    await asA((tx) =>
      tx.patientCoverage.create({
        data: coverage(a, a.patients[0], { isPrimary: true }),
      }),
    );
    // Varias NO principales sí caben.
    await asA((tx) =>
      tx.patientCoverage.createMany({
        data: [coverage(a, a.patients[0]), coverage(a, a.patients[0])],
      }),
    );
  });

  // DX-322: el cliente Prisma ya no ve `legacyInsurerName` (@ignore); la columna
  // legada sigue en la BD hasta la fase 2 y se siembra y lee en crudo.
  async function setLegacyInsurerName(id: string, text: string): Promise<void> {
    await raw.$executeRaw`
      UPDATE patients SET "legacyInsurerName" = ${text} WHERE id = ${id}::uuid`;
  }

  describe('relleno de la aseguradora antigua', () => {
    let bf: { a: string[]; b: string };
    const longText = 'X'.repeat(300);

    beforeAll(async () => {
      keepCoverages = true;
      await raw.patientCoverage.deleteMany({
        where: { tenantId: { in: [a.tenantId, b.tenantId] } },
      });
      await raw.payer.deleteMany({
        where: { tenantId: { in: [a.tenantId, b.tenantId] } },
      });
      await raw.patient.deleteMany({
        where: { tenantId: { in: [a.tenantId, b.tenantId] } },
      });
      const mk = async (
        clinic: Clinic,
        firstName: string,
        insurerText: string | null,
        createdAt: Date,
        archived = false,
      ) => {
        const { id } = await raw.patient.create({
          data: {
            tenantId: clinic.tenantId,
            firstName,
            lastName: 'Relleno',
            createdAt,
            ...(archived ? { deletedAt: new Date() } : {}),
          },
        });
        if (insurerText !== null) await setLegacyInsurerName(id, insurerText);
        return id;
      };
      const ids = [
        await mk(a, 'P1', 'Surco Salud', new Date('2026-01-02')),
        await mk(a, 'P2', '  surco salud ', new Date('2026-01-01')),
        await mk(a, 'P3', '   ', new Date('2026-01-03')),
        await mk(a, 'P4', null, new Date('2026-01-04')),
        await mk(a, 'P5', 'Colsanavida', new Date('2026-01-05'), true),
        await mk(a, 'P6', longText, new Date('2026-01-06')),
      ];
      bf = {
        a: ids,
        b: await mk(b, 'PB', 'Surco Salud', new Date('2026-01-01')),
      };
      await runBackfill();
    });

    afterAll(async () => {
      keepCoverages = false;
      await raw.patientCoverage.deleteMany({
        where: { tenantId: { in: [a.tenantId, b.tenantId] } },
      });
      await raw.payer.deleteMany({
        where: { tenantId: { in: [a.tenantId, b.tenantId] } },
      });
    });

    const payersOf = (tenantId: string) =>
      raw.payer.findMany({ where: { tenantId }, orderBy: { name: 'asc' } });

    it('un pagador por texto normalizado, con el texto del paciente más antiguo, tipo OTHER y sin país', async () => {
      const payers = await payersOf(a.tenantId);
      // El más antiguo con esa clave es P2 («  surco salud »), sin espacios.
      expect(payers.map((p) => p.name).sort()).toEqual(
        ['Colsanavida', 'X'.repeat(120), 'surco salud'].sort(),
      );
      for (const p of payers) {
        expect(p.type).toBe('OTHER');
        expect(p.active).toBe(true);
      }
      // `country` lleva @ignore en el cliente (DX-326): se lee por SQL.
      const countries = await raw.$queryRaw<{ country: string | null }[]>`
        SELECT "country"::text AS country FROM "payers"
        WHERE "tenantId" = ${a.tenantId}::uuid`;
      expect(countries).toHaveLength(payers.length);
      expect(countries.every((c) => c.country === null)).toBe(true);
    });

    it('una cobertura principal migrada por paciente con texto (archivado incluido); vacío o nulo, ninguna', async () => {
      const cov = await raw.patientCoverage.findMany({
        where: { tenantId: a.tenantId },
      });
      expect(cov.map((c) => c.patientId).sort()).toEqual(
        [bf.a[0], bf.a[1], bf.a[4], bf.a[5]].sort(),
      );
      for (const c of cov) {
        expect(c.isPrimary).toBe(true);
        expect(c.migratedFromLegacyInsurer).toBe(true);
        expect(c.planName).toBeNull();
        expect(c.memberNumber).toBeNull();
        expect(c.validFrom).toBeNull();
      }
      const surco = (await payersOf(a.tenantId)).find((p) =>
        p.name.toLowerCase().startsWith('surco'),
      );
      const bySurco = cov.filter((c) => c.payerId === surco?.id);
      expect(bySurco.map((c) => c.patientId).sort()).toEqual(
        [bf.a[0], bf.a[1]].sort(),
      );
    });

    it('otra clínica con la misma cadena tiene su propio pagador', async () => {
      const pa = await payersOf(a.tenantId);
      const pb = await payersOf(b.tenantId);
      expect(pb).toHaveLength(1);
      expect(pb[0].name).toBe('Surco Salud');
      expect(pa.map((p) => p.id)).not.toContain(pb[0].id);
      const covB = await raw.patientCoverage.findMany({
        where: { tenantId: b.tenantId },
      });
      expect(covB).toHaveLength(1);
      expect(covB[0].payerId).toBe(pb[0].id);
      expect(covB[0].patientId).toBe(bf.b);
    });

    it('el texto de 300 caracteres da un nombre de 120', async () => {
      const names = (await payersOf(a.tenantId)).map((p) => p.name);
      expect(names).toContain('X'.repeat(120));
    });

    it('una segunda ejecución no duplica nada y el texto antiguo queda intacto', async () => {
      const before = [
        await raw.payer.count({
          where: { tenantId: { in: [a.tenantId, b.tenantId] } },
        }),
        await raw.patientCoverage.count({
          where: { tenantId: { in: [a.tenantId, b.tenantId] } },
        }),
      ];
      await runBackfill();
      const after = [
        await raw.payer.count({
          where: { tenantId: { in: [a.tenantId, b.tenantId] } },
        }),
        await raw.patientCoverage.count({
          where: { tenantId: { in: [a.tenantId, b.tenantId] } },
        }),
      ];
      expect(after).toEqual(before);
      expect(before).toEqual([4, 5]);
      const texts = await raw.$queryRaw<
        { firstName: string; insurerText: string | null }[]
      >`
        SELECT "firstName", "legacyInsurerName" AS "insurerText" FROM patients
         WHERE id = ANY(${[...bf.a, bf.b]}::uuid[])`;
      const byName = Object.fromEntries(
        texts.map((t) => [t.firstName, t.insurerText]),
      );
      expect(byName).toMatchObject({
        P1: 'Surco Salud',
        P2: '  surco salud ',
        P3: '   ',
        P4: null,
        P5: 'Colsanavida',
        P6: longText,
        PB: 'Surco Salud',
      });
    });
  });

  describe('relleno de la aseguradora antigua: clave única y reutilización', () => {
    const tenants = () => ({ in: [a.tenantId, b.tenantId] });

    async function wipe(): Promise<void> {
      await raw.patientCoverage.deleteMany({ where: { tenantId: tenants() } });
      await raw.payer.deleteMany({ where: { tenantId: tenants() } });
      await raw.patient.deleteMany({ where: { tenantId: tenants() } });
    }

    beforeAll(async () => {
      keepCoverages = true;
      await wipe();
    });

    afterAll(async () => {
      await wipe();
      keepCoverages = false;
    });

    const mkPatient = async (
      clinic: Clinic,
      firstName: string,
      insurerText: string,
    ) => {
      const { id } = await raw.patient.create({
        data: { tenantId: clinic.tenantId, firstName, lastName: 'Clave' },
      });
      await setLegacyInsurerName(id, insurerText);
      return id;
    };

    it('dos textos de 121 caracteres que solo difieren en mayúsculas dan UN pagador y dos coberturas', async () => {
      const p1 = await mkPatient(b, 'L1', 'Y'.repeat(121));
      const p2 = await mkPatient(b, 'L2', 'y'.repeat(121));
      await runBackfill();
      const payers = await raw.payer.findMany({
        where: { tenantId: b.tenantId },
      });
      expect(payers).toHaveLength(1);
      expect(payers[0].name).toHaveLength(120);
      const cov = await raw.patientCoverage.findMany({
        where: { tenantId: b.tenantId },
      });
      expect(cov.map((c) => c.patientId).sort()).toEqual([p1, p2].sort());
      expect(cov.every((c) => c.payerId === payers[0].id)).toBe(true);
    });

    it('un pagador vivo con la misma clave en otra caja se reutiliza: no se crea otro', async () => {
      const existing = await raw.payer.create({
        data: {
          tenantId: a.tenantId,
          name: 'SURCO SALUD',
          type: 'PUBLIC_SYSTEM',
        },
      });
      const patientId = await mkPatient(a, 'R1', 'Surco Salud');
      await runBackfill();
      const payers = await raw.payer.findMany({
        where: { tenantId: a.tenantId },
      });
      expect(payers.map((p) => p.id)).toEqual([existing.id]);
      expect(payers[0].type).toBe('PUBLIC_SYSTEM');
      const cov = await raw.patientCoverage.findMany({
        where: { tenantId: a.tenantId },
      });
      expect(cov).toHaveLength(1);
      expect(cov[0].patientId).toBe(patientId);
      expect(cov[0].payerId).toBe(existing.id);
    });
  });

  describe('escrituras concurrentes sobre las coberturas de un paciente', () => {
    const repo = new PrismaPatientCoverageRepository(prisma, tenantContext);
    const by = randomUUID();

    // Los bloques del relleno borran los pacientes sembrados: uno propio por
    // prueba, con su pagador.
    async function seedPatient(live: number) {
      const patientId = (
        await raw.patient.create({
          data: {
            tenantId: a.tenantId,
            firstName: 'Carrera',
            lastName: 'Principal',
          },
        })
      ).id;
      const payerId = (
        await raw.payer.create({
          data: {
            tenantId: a.tenantId,
            name: `Pagador carrera ${patientId}`,
            type: 'OTHER',
          },
        })
      ).id;
      const ids: string[] = [];
      for (let i = 0; i < live; i++) {
        const row = await raw.patientCoverage.create({
          data: {
            tenantId: a.tenantId,
            patientId,
            payerId,
            isPrimary: i === 0,
            createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)),
          },
        });
        ids.push(row.id);
      }
      return { patientId, payerId, ids };
    }

    const inA = <T>(fn: () => Promise<T>) => tenantContext.run(a.tenantId, fn);
    // DX-360: retirar el pagador deja su evento de auditoría.
    const auditBy = () => ({
      tenantId: a.tenantId,
      locationId: null,
      actor: { userId: by, role: ClinicRole.ADMIN },
      requestId: null,
      ip: null,
      userAgent: null,
    });
    const input = (patientId: string, payerId: string, isPrimary: boolean) => ({
      patientId,
      payerId,
      planName: 'Nueva',
      memberNumber: null,
      policyHolderName: null,
      validFrom: null,
      validTo: null,
      isPrimary,
      notes: null,
      createdById: by,
    });
    const live = (patientId: string) =>
      raw.patientCoverage.findMany({ where: { patientId, deletedAt: null } });

    it('retirar un pagador a la vez que se crea una cobertura con él: nunca queda una cobertura viva con un pagador retirado', async () => {
      const payers = new PrismaPayerRepository(prisma, tenantContext);
      for (let round = 0; round < 8; round++) {
        const { patientId, payerId } = await seedPatient(0);
        const [retired, created] = await Promise.allSettled([
          inA(() => payers.retire(payerId, auditBy())),
          inA(() => repo.create(input(patientId, payerId, false))),
        ]);
        const payer = await raw.payer.findUniqueOrThrow({
          where: { id: payerId },
        });
        const coverages = await live(patientId);
        if (payer.deletedAt) {
          // Ganó el retiro: la alta falla con 400 y no deja nada.
          expect(retired).toMatchObject({ value: 'RETIRED' });
          expect(created.status).toBe('rejected');
          expect((created as PromiseRejectedResult).reason).toMatchObject({
            message: 'Pagador no encontrado.',
          });
          expect(coverages).toHaveLength(0);
        } else {
          // Ganó la alta: el retiro ve la cobertura y responde IN_USE.
          expect(retired).toMatchObject({ value: 'IN_USE' });
          expect(created.status).toBe('fulfilled');
          expect(coverages).toHaveLength(1);
        }
      }
    });

    it('con el pagador ya retirado o desactivado, alta y cambio de pagador dan 400', async () => {
      const payers = new PrismaPayerRepository(prisma, tenantContext);
      const { patientId, payerId } = await seedPatient(1);
      const spare = (
        await raw.payer.create({
          data: {
            tenantId: a.tenantId,
            name: `Spare ${payerId}`,
            type: 'OTHER',
          },
        })
      ).id;
      const gone = (
        await raw.payer.create({
          data: {
            tenantId: a.tenantId,
            name: `Gone ${payerId}`,
            type: 'OTHER',
          },
        })
      ).id;
      await expect(inA(() => payers.retire(gone, auditBy()))).resolves.toBe(
        'RETIRED',
      );
      await expect(inA(() => payers.retire(gone, auditBy()))).resolves.toBe(
        'NOT_FOUND',
      );
      await expect(
        inA(() => repo.create(input(patientId, gone, false))),
      ).rejects.toMatchObject({ message: 'Pagador no encontrado.' });
      await raw.payer.update({ where: { id: spare }, data: { active: false } });
      await expect(
        inA(() => repo.create(input(patientId, spare, false))),
      ).rejects.toMatchObject({ message: 'Ese pagador está desactivado.' });
      const [cov] = await live(patientId);
      await expect(
        inA(() =>
          repo.update(cov.id, {
            payerId: gone,
            updatedById: by,
            editorRole: ClinicRole.RECEPTION,
          }),
        ),
      ).rejects.toMatchObject({ message: 'Pagador no encontrado.' });
      await expect(
        inA(() =>
          repo.update(cov.id, {
            payerId: spare,
            updatedById: by,
            editorRole: ClinicRole.RECEPTION,
          }),
        ),
      ).rejects.toMatchObject({ message: 'Ese pagador está desactivado.' });
    });

    it('altas simultáneas de la primera cobertura: las dos valen y queda exactamente una principal', async () => {
      const { patientId, payerId } = await seedPatient(0);
      const results = await Promise.allSettled([
        inA(() => repo.create(input(patientId, payerId, false))),
        inA(() => repo.create(input(patientId, payerId, false))),
        inA(() => repo.create(input(patientId, payerId, true))),
      ]);
      expect(results.map((r) => r.status)).toEqual([
        'fulfilled',
        'fulfilled',
        'fulfilled',
      ]);
      const rows = await live(patientId);
      expect(rows).toHaveLength(3);
      expect(rows.filter((r) => r.isPrimary)).toHaveLength(1);
    });

    it('el tope de 5 aguanta altas simultáneas: sobran las que no caben, con 400', async () => {
      const { patientId, payerId } = await seedPatient(3);
      const results = await Promise.allSettled(
        [false, false, false, false].map((p) =>
          inA(() => repo.create(input(patientId, payerId, p))),
        ),
      );
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(2);
      const rejected = results.filter(
        (r): r is PromiseRejectedResult => r.status === 'rejected',
      );
      expect(rejected).toHaveLength(2);
      for (const r of rejected) {
        expect(r.reason).toMatchObject({
          status: 400,
          message: 'Un paciente admite hasta 5 coberturas.',
        });
      }
      const rows = await live(patientId);
      expect(rows).toHaveLength(5);
      expect(rows.filter((r) => r.isPrimary)).toHaveLength(1);
    });

    it('dos altas a la vez con 4 vivas: exactamente una entra y la otra recibe 400 con el mensaje del tope, nunca 500', async () => {
      const { patientId, payerId } = await seedPatient(4);
      const results = await Promise.allSettled([
        inA(() => repo.create(input(patientId, payerId, false))),
        inA(() => repo.create(input(patientId, payerId, false))),
      ]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const rejected = results.filter(
        (r): r is PromiseRejectedResult => r.status === 'rejected',
      );
      expect(rejected).toHaveLength(1);
      expect(rejected[0].reason).toMatchObject({
        status: 400,
        message: 'Un paciente admite hasta 5 coberturas.',
      });
      expect(await live(patientId)).toHaveLength(5);
    });

    it('marcar principal a la vez (PATCH y POST): todas valen, sin 422, y queda una sola principal', async () => {
      const { patientId, payerId, ids } = await seedPatient(3);
      for (let round = 0; round < 4; round++) {
        const results = await Promise.allSettled([
          inA(() =>
            repo.update(ids[1], {
              isPrimary: true,
              updatedById: by,
              editorRole: ClinicRole.RECEPTION,
            }),
          ),
          inA(() =>
            repo.update(ids[2], {
              isPrimary: true,
              updatedById: by,
              editorRole: ClinicRole.RECEPTION,
            }),
          ),
          inA(() => repo.create(input(patientId, payerId, true))),
        ]);
        expect(results.map((r) => r.status)).toEqual([
          'fulfilled',
          'fulfilled',
          'fulfilled',
        ]);
        const rows = await live(patientId);
        expect(rows.filter((r) => r.isPrimary)).toHaveLength(1);
        // Deja sitio para la siguiente ronda.
        const extra = rows.find((r) => r.planName === 'Nueva');
        if (extra) {
          await raw.patientCoverage.update({
            where: { id: extra.id },
            data: { deletedAt: new Date(), isPrimary: false },
          });
        }
      }
    });

    it('retirar la principal y la más antigua de las otras a la vez deja una principal entre las vivas', async () => {
      const { patientId, ids } = await seedPatient(3);
      const results = await Promise.all([
        inA(() => repo.softDelete(ids[0], by)),
        inA(() => repo.softDelete(ids[1], by)),
      ]);
      expect(results).toEqual([true, true]);
      const rows = await live(patientId);
      expect(rows.map((r) => [r.id, r.isPrimary])).toEqual([[ids[2], true]]);
    });

    it('marcar principal una cobertura que otra petición retira: no se resucita ni se pierde la principal', async () => {
      const { patientId, ids } = await seedPatient(3);
      const [removed, marked] = await Promise.all([
        inA(() => repo.softDelete(ids[1], by)),
        inA(() =>
          repo.update(ids[1], {
            isPrimary: true,
            updatedById: by,
            editorRole: ClinicRole.RECEPTION,
          }),
        ),
      ]);
      expect(removed).toBe(true);
      const rows = await live(patientId);
      expect(rows.map((r) => r.id)).not.toContain(ids[1]);
      expect(rows.filter((r) => r.isPrimary)).toHaveLength(1);
      // Según quién entre primero, el PATCH ve la fila viva (la marca y luego
      // se retira, promoviendo otra) o ya retirada (null).
      expect(marked === null || marked.coverage.id === ids[1]).toBe(true);
    });

    it('un POST con isPrimary:true que falla (FK) no deja la marca de la anterior desmarcada', async () => {
      const { patientId, ids } = await seedPatient(2);
      await expect(
        inA(() => repo.create(input(patientId, randomUUID(), true))),
      ).rejects.toBeDefined();
      const rows = await live(patientId);
      expect(rows).toHaveLength(2);
      expect(rows.find((r) => r.id === ids[0])?.isPrimary).toBe(true);
    });

    it('un PATCH con isPrimary:true que falla (FK) no guarda la edición ni desmarca la anterior', async () => {
      const { patientId, ids } = await seedPatient(2);
      await expect(
        inA(() =>
          repo.update(ids[1], {
            payerId: randomUUID(),
            planName: 'Cambiado',
            isPrimary: true,
            updatedById: by,
            editorRole: ClinicRole.RECEPTION,
          }),
        ),
      ).rejects.toBeDefined();
      const rows = await live(patientId);
      expect(rows.find((r) => r.id === ids[0])?.isPrimary).toBe(true);
      expect(rows.find((r) => r.id === ids[1])).toMatchObject({
        isPrimary: false,
        planName: null,
      });
    });
  });

  describe('verificación de la cobertura (SEC-049)', () => {
    const repo = new PrismaPatientCoverageRepository(prisma, tenantContext);
    const admin = randomUUID();
    const editor = randomUUID();
    const inA = <T>(fn: () => Promise<T>) => tenantContext.run(a.tenantId, fn);

    async function seedCoverage(memberNumber: string) {
      const patientId = (
        await raw.patient.create({
          data: {
            tenantId: a.tenantId,
            firstName: 'Verifica',
            lastName: 'Int',
          },
        })
      ).id;
      // Los bloques del relleno borran lo sembrado: pagador propio.
      const payerId = (
        await raw.payer.create({
          data: {
            tenantId: a.tenantId,
            name: `Verifica ${patientId}`,
            type: 'EMPLOYER',
          },
        })
      ).id;
      const row = await raw.patientCoverage.create({
        data: coverage(a, patientId, {
          payerId,
          memberNumber,
          isPrimary: true,
        }),
      });
      return { patientId, payerId, id: row.id };
    }

    it('CHECK: quién verificó y cuándo, los dos o ninguno', async () => {
      const { id } = await seedCoverage('A1234');
      await expect(
        raw.patientCoverage.update({
          where: { id },
          data: { verifiedById: admin },
        }),
      ).rejects.toThrow(/patient_coverages_verified_check/);
      await expect(
        raw.patientCoverage.update({
          where: { id },
          data: { verifiedAt: new Date() },
        }),
      ).rejects.toThrow(/patient_coverages_verified_check/);
      await raw.patientCoverage.update({
        where: { id },
        data: { verifiedById: admin, verifiedAt: new Date() },
      });
    });

    it('otra clínica no la verifica (RLS): null y la fila no cambia', async () => {
      const { id, payerId } = await seedCoverage('A1234');
      await expect(
        tenantContext.run(b.tenantId, () =>
          repo.verify(id, {
            checkedMemberNumber: 'A1234',
            expectedPayerId: payerId,
            verifiedById: admin,
          }),
        ),
      ).resolves.toBeNull();
      const row = await raw.patientCoverage.findUniqueOrThrow({
        where: { id },
      });
      expect(row.verifiedAt).toBeNull();
    });

    it('si el pagador cambió mientras el ADMIN la revisaba: 409 y sin verificar', async () => {
      const { id, payerId } = await seedCoverage('A1234');
      const other = (
        await raw.payer.create({
          data: { tenantId: a.tenantId, name: `Otro ${id}`, type: 'OTHER' },
        })
      ).id;
      await raw.patientCoverage.update({
        where: { id },
        data: { payerId: other },
      });
      await expect(
        inA(() =>
          repo.verify(id, {
            checkedMemberNumber: 'A1234',
            expectedPayerId: payerId,
            verifiedById: admin,
          }),
        ),
      ).rejects.toMatchObject({ status: 409 });
      const row = await raw.patientCoverage.findUniqueOrThrow({
        where: { id },
      });
      expect(row.verifiedAt).toBeNull();
    });

    it('verificar a la vez que otro cambia el nº: nunca queda verificado un nº que el ADMIN no vio', async () => {
      for (let round = 0; round < 8; round++) {
        const { id, payerId } = await seedCoverage('A1234');
        const [verified, edited] = await Promise.allSettled([
          inA(() =>
            repo.verify(id, {
              checkedMemberNumber: 'A1234',
              expectedPayerId: payerId,
              verifiedById: admin,
            }),
          ),
          inA(() =>
            repo.update(id, {
              memberNumber: 'B5678',
              updatedById: editor,
              editorRole: ClinicRole.RECEPTION,
            }),
          ),
        ]);
        expect(edited.status).toBe('fulfilled');
        const row = await raw.patientCoverage.findUniqueOrThrow({
          where: { id },
        });
        expect(row).toMatchObject({
          memberNumber: 'B5678',
          verifiedAt: null,
          verifiedById: null,
          declaredById: editor,
        });
        if (verified.status === 'rejected') {
          expect(verified.reason).toMatchObject({ status: 409 });
        }
      }
    });

    describe('vigencia (SEC-053)', () => {
      const verifiedAt = new Date('2025-02-01T10:00:00.000Z');

      async function seedVerifiedExpired() {
        const seeded = await seedCoverage('A1234');
        await raw.patientCoverage.update({
          where: { id: seeded.id },
          data: {
            validFrom: new Date('2025-01-01T00:00:00.000Z'),
            validTo: new Date('2026-06-30T00:00:00.000Z'),
            declaredById: admin,
            verifiedById: admin,
            verifiedAt,
          },
        });
        return seeded;
      }

      const stored = (id: string) =>
        raw.patientCoverage.findUniqueOrThrow({
          where: { id },
          select: {
            validTo: true,
            verifiedAt: true,
            verifiedById: true,
            declaredById: true,
          },
        });

      it.each([ClinicRole.RECEPTION, ClinicRole.ASSISTANT, ClinicRole.DENTIST])(
        '%s quita el fin de una verificada: queda sin verificar y declarada por él, con lo de antes en el resultado',
        async (role) => {
          const { id } = await seedVerifiedExpired();
          const out = await inA(() =>
            repo.update(id, {
              validTo: null,
              updatedById: editor,
              editorRole: role,
            }),
          );
          expect(out?.previous).toEqual({
            validFrom: '2025-01-01',
            validTo: '2026-06-30',
            verified: true,
          });
          expect(out?.coverage).toMatchObject({
            validTo: null,
            verifiedAt: null,
            declaredById: editor,
          });
          expect(await stored(id)).toEqual({
            validTo: null,
            verifiedAt: null,
            verifiedById: null,
            declaredById: editor,
          });
        },
      );

      it('ADMIN la alarga y sigue verificada; las notas solas no la tocan', async () => {
        const { id } = await seedVerifiedExpired();
        await inA(() =>
          repo.update(id, {
            validTo: '2027-06-30',
            updatedById: admin,
            editorRole: ClinicRole.ADMIN,
          }),
        );
        await inA(() =>
          repo.update(id, {
            notes: 'Carné renovado',
            validTo: '2027-06-30',
            updatedById: editor,
            editorRole: ClinicRole.RECEPTION,
          }),
        );
        expect(await stored(id)).toEqual({
          validTo: new Date('2027-06-30T00:00:00.000Z'),
          verifiedAt,
          verifiedById: admin,
          declaredById: admin,
        });
      });

      it('se decide con el candado tomado: si la verifican mientras espera, el cambio de recepción igual la deja sin verificar', async () => {
        const { id, patientId } = await seedCoverage('A1234');
        let edit: Promise<unknown> = Promise.resolve();
        // Otra transacción tiene el candado del paciente y verifica la
        // cobertura; la edición de recepción ya leyó «sin verificar» fuera
        // del candado (para saber el paciente) y espera.
        await raw.$transaction(
          async (tx) => {
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${a.tenantId} || ':' || ${patientId}))`;
            const holder = await backendPid(tx);
            edit = inA(() =>
              repo.update(id, {
                validTo: '2027-06-30',
                updatedById: editor,
                editorRole: ClinicRole.RECEPTION,
              }),
            );
            // La edición ya espera el candado (visto en Postgres).
            await waitForLockWaiters(raw, [holder], 1);
            await tx.patientCoverage.update({
              where: { id },
              data: { verifiedById: admin, verifiedAt: new Date() },
            });
          },
          { timeout: 10_000 },
        );
        // Leyó con el candado: vio la verificación que se acababa de hacer
        // (fuera del candado habría leído «sin verificar»).
        expect(await edit).toMatchObject({
          previous: { verified: true },
        });
        expect(await stored(id)).toMatchObject({
          validTo: new Date('2027-06-30T00:00:00.000Z'),
          verifiedAt: null,
          verifiedById: null,
          declaredById: editor,
        });
      });
    });
  });

  it('los FORCE se restauran tras el relleno', async () => {
    const rows = await raw.$queryRaw<{ relname: string; force: boolean }[]>`
      SELECT relname, relforcerowsecurity AS force FROM pg_class
       WHERE relname IN ('patients', 'payers', 'patient_coverages')`;
    expect(rows).toHaveLength(3);
    expect(rows.every((r) => r.force)).toBe(true);
  });
});
