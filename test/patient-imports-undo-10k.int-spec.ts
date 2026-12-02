import { createHash } from 'node:crypto';
import { Prisma, PrismaClient } from '@prisma/client';
import { PrismaService } from '../src/shared/prisma/prisma.service';
import { TenantContextService } from '../src/shared/tenancy/tenant-context.service';
import {
  PrismaPatientImportRepository,
  type UndoResult,
} from '../src/modules/patient-imports/infrastructure/prisma-patient-import.repository';
import type { ImportPatientData } from '../src/modules/patient-imports/domain/import-fields';
import {
  REGIONAL_CARACAS_FIXTURE,
  locationData,
} from './support/location-fixtures';
import { vacuumAnalyzeTables } from './support/analyze-tables';

// DX-294: deshacer un lote RECIÉN importado de 10.000 pacientes, por la ruta
// de la app (runWithTenant, rol dentalix_app, RLS de verdad), con las
// estadísticas de `patients` de ANTES de la importación (VACUUM ANALYZE antes
// de importar: lo normal, el autoanalyze llega hasta un minuto después).
//
// Con el plan genérico de `patient_ledgers_refresh` (el trigger de cartera de
// cada UPDATE de pacientes) esto tardaba ~10 s (30 s con más pacientes en la
// clínica) y el proxy de la web cortaba la petición; con
// `plan_cache_mode = force_custom_plan` (migración 20261112090000) ~1 s.
// Mediciones y planes en REPORT-DX-294.
//
// DX-294-ter: seguía siendo bimodal porque el refresco cruzaba los ids con un
// join que el planificador estima en 5 filas, y el plan caía en un Materialize
// de todo el tenant cuando las estadísticas viejas iban sobre páginas vacías.
// Mediciones y planes en REPORT-DX-294-ter.
//
// `raw` (DIRECT_URL) solo siembra, lee, mide y limpia.
const raw = new PrismaClient<Prisma.PrismaClientOptions>({
  datasources: { db: { url: process.env.DIRECT_URL } },
});
const tenantContext = new TenantContextService();
const prisma = new PrismaService(tenantContext);
const repo = new PrismaPatientImportRepository(prisma, tenantContext);

/**
 * Cliente de la app con plan genérico por defecto en su conexión: lo que
 * PostgreSQL acaba eligiendo tras 5 ejecuciones de una sentencia preparada si
 * le sale barato. Solo para la prueba que lo pide; las demás miden con el
 * comportamiento normal.
 */
async function genericPlanPrisma(): Promise<PrismaService> {
  const original = process.env.DATABASE_URL;
  const url = new URL(original ?? '');
  url.searchParams.set('options', '-c plan_cache_mode=force_generic_plan');
  process.env.DATABASE_URL = url.toString();
  try {
    const client = new PrismaService(tenantContext);
    await client.onModuleInit();
    return client;
  } finally {
    process.env.DATABASE_URL = original;
  }
}

const SUBDOMAINS = ['imports-undo-10k-a', 'imports-undo-10k-b'];
const ROWS = 10_000;
/** Criterio de DX-294: por debajo del corte del proxy (30 s) con margen. */
const UNDO_BUDGET_MS = 3_000;
const AUTOVACUUM_OFF = ['patients', 'patient_ledgers'];

interface Seeded {
  tenantId: string;
  locationId: string;
  userId: string;
}

async function purge(): Promise<void> {
  const tenants = await raw.tenant.findMany({
    where: { subdomain: { startsWith: 'imports-undo-10k-' } },
  });
  const ids = tenants.map((t) => t.id);
  if (ids.length > 0) {
    const where = { tenantId: { in: ids } };
    await raw.appointment.deleteMany({ where });
    await raw.job.deleteMany({ where });
    await raw.patientImportRow.deleteMany({ where });
    await raw.patient.updateMany({ where, data: { importBatchId: null } });
    await raw.patientImportBatch.deleteMany({ where });
    await raw.patientLedger.deleteMany({ where });
    await raw.patient.deleteMany({ where });
    await raw.location.deleteMany({ where });
    await raw.tenant.deleteMany({ where: { id: { in: ids } } });
  }
  await raw.user.deleteMany({
    where: { email: { in: SUBDOMAINS.map((s) => `admin@${s}.test`) } },
  });
}

async function seed(subdomain: string): Promise<Seeded> {
  const tenant = await raw.tenant.create({
    data: { name: subdomain, subdomain },
  });
  const location = await raw.location.create({
    data: locationData(REGIONAL_CARACAS_FIXTURE, {
      tenantId: tenant.id,
      name: 'Sede',
    }),
  });
  const user = await raw.user.create({
    data: {
      email: `admin@${subdomain}.test`,
      passwordHash: 'x',
      fullName: 'Admin',
    },
  });
  return { tenantId: tenant.id, locationId: location.id, userId: user.id };
}

const people = (n: number, prefix: string): ImportPatientData[] =>
  Array.from({ length: n }, (_, i) => ({
    docType: 'NATIONAL_ID',
    docNumber: `${prefix}${String(i).padStart(6, '0')}`,
    firstName: `Paciente${i}`,
    lastName: 'Importado Masivo',
    email: `p${prefix}${i}@example.com`,
  }));

/** Un lote importado entero por la ruta de la app: dry-run, confirmar, bloques de 250 y terminar. */
async function imported(s: Seeded, rows: ImportPatientData[]): Promise<string> {
  const inTenant = <T>(fn: () => Promise<T>) =>
    tenantContext.run(s.tenantId, fn);
  const batch = await inTenant(() =>
    repo.createBatch({
      createdById: s.userId,
      locationId: s.locationId,
      fileName: 'pacientes.csv',
      fileSha256: createHash('sha256')
        .update(`${s.tenantId}${Math.random()}`)
        .digest('hex'),
      fileFormat: 'CSV',
      fileSizeBytes: 100,
      columnMapping: { columns: {} },
      totalRows: rows.length,
      validRows: rows.length,
      duplicateRows: 0,
      errorRows: 0,
      issues: [],
      rows: rows.map((data, i) => ({ rowNumber: i + 2, data })),
    }),
  );
  const confirmed = await inTenant(() =>
    repo.confirm(batch.id, {
      mode: 'SKIP',
      confirmedById: s.userId,
      validatedAfter: new Date(Date.now() - 3_600_000),
      enqueue: () => Promise.resolve(),
    }),
  );
  if (confirmed?.kind !== 'confirmed') throw new Error('no confirmado');
  const running = await inTenant(() => repo.start(batch.id));
  for (;;) {
    const r = await inTenant(() => repo.processChunk(running!, 250, 'EMAIL'));
    if (r.processed === 0) break;
  }
  await inTenant(() => repo.finish(batch.id, 'COMPLETED'));
  return batch.id;
}

/**
 * Las estadísticas que dan el modo lento: `patients` analizada con pocas filas
 * sobre las páginas vacías de borrados anteriores (densidad baja), y con
 * índices que ya crecieron. Es lo que deja un ciclo de importar y purgar.
 */
async function staleStatsOverEmptyPages(tenantId: string): Promise<void> {
  for (let cycle = 0; cycle < 3; cycle += 1) {
    await raw.$executeRaw`
      INSERT INTO "patients" ("id", "tenantId", "documentType", "docNumber", "firstName", "lastName", "updatedAt")
      SELECT gen_random_uuid(), ${tenantId}::uuid, 'NATIONAL_ID', 'relleno-' || g, 'Relleno', 'Purgado', now()
        FROM generate_series(1, ${ROWS}) g`;
    await raw.$executeRaw`
      DELETE FROM "patients"
       WHERE "tenantId" = ${tenantId}::uuid AND "docNumber" LIKE 'relleno-%'`;
    await raw.$executeRawUnsafe('VACUUM (TRUNCATE off) "patients"');
  }
  // `patient_ledgers` y demás, analizadas vacías, como tras cualquier autovacuum.
  await raw.$executeRawUnsafe('ANALYZE');
  await raw.$executeRawUnsafe('VACUUM (ANALYZE, TRUNCATE off) "patients"');
}

/**
 * Fila de cartera para todo el lote (lo que dejan unos saldos migrados), con
 * valores que el refresco tiene que sobrescribir: si deja de tocarlas, se ve.
 */
async function withLedgerRows(
  tenantId: string,
  batchId: string,
): Promise<void> {
  await raw.$transaction([
    raw.$executeRaw`SELECT set_config('dentalix.ledgers_refresh', 'on', true)`,
    raw.$executeRaw`
      INSERT INTO "patient_ledgers" ("tenantId", "patientId", "owing", "ledger", "updatedAt")
      SELECT "tenantId", "id", true, '{"viejo": true}'::jsonb, TIMESTAMP '2000-01-01'
        FROM "patients"
       WHERE "tenantId" = ${tenantId}::uuid AND "import_batch_id" = ${batchId}::uuid`,
  ]);
}

async function timed<T>(
  fn: () => Promise<T>,
): Promise<{ value: T; ms: number }> {
  const start = performance.now();
  const value = await fn();
  return { value, ms: Math.round(performance.now() - start) };
}

const alive = (where: Prisma.PatientWhereInput) =>
  raw.patient.count({ where: { ...where, deletedAt: null } });

describe('DX-294: deshacer 10.000 pacientes recién importados en < 3 s (int)', () => {
  jest.setTimeout(300_000);
  let a: Seeded;
  let b: Seeded;

  beforeAll(async () => {
    await prisma.onModuleInit();
    // Por si una ejecución anterior murió a mitad sin su `finally`.
    for (const table of AUTOVACUUM_OFF) {
      await raw.$executeRawUnsafe(
        `ALTER TABLE "${table}" RESET (autovacuum_enabled)`,
      );
    }
    await purge();
    a = await seed(SUBDOMAINS[0]);
    b = await seed(SUBDOMAINS[1]);
  });

  afterAll(async () => {
    await purge();
    await prisma.onModuleDestroy();
    await raw.$disconnect();
  });

  it('el refresco de cartera fija plan_cache_mode = force_custom_plan (un CREATE OR REPLACE sin él lo quitaría)', async () => {
    const [fn] = await raw.$queryRaw<
      { config: string[] | null; source: string }[]
    >`
      SELECT p.proconfig AS config, p.prosrc AS source FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public' AND p.proname = 'patient_ledgers_refresh'`;
    expect(fn.config).toEqual(
      expect.arrayContaining([
        'plan_cache_mode=force_custom_plan',
        'search_path=pg_catalog, public, pg_temp',
      ]),
    );
    // DX-294-ter: ni un join contra el unnest de los ids: su plan depende de
    // las estadísticas (ver la migración 20261115120000).
    expect(fn.source).not.toMatch(/JOIN\s*\(\s*SELECT\s+DISTINCT/i);
  });

  it('con estadísticas de antes de importar: bloqueado por actividad sin tocar nada, y después deshecho solo lo del lote, todo en < 3 s', async () => {
    // Otra clínica con su propio lote (mismo documento) y un paciente de A que
    // no es del lote: nada de esto se toca.
    const otherBatch = await imported(b, people(50, '9'));
    const manual = await raw.patient.create({
      data: {
        tenantId: a.tenantId,
        documentType: 'NATIONAL_ID',
        docNumber: '8000001',
        firstName: 'Manual',
        lastName: 'Fuera del lote',
      },
    });

    // Estadísticas de `patients` de ANTES de la importación (el caso real).
    await vacuumAnalyzeTables(raw, 'patients');
    const batchId = await imported(a, people(ROWS, '9'));
    expect(await alive({ importBatchId: batchId })).toBe(ROWS);

    // Uno de los 10.000 ya tiene una cita: se niega, sin retirar a nadie.
    const busy = await raw.patient.findFirstOrThrow({
      where: { importBatchId: batchId },
      orderBy: { id: 'desc' },
    });
    const start = new Date(Date.now() + 86_400_000);
    const appointment = await raw.appointment.create({
      data: {
        tenantId: a.tenantId,
        patientId: busy.id,
        providerId: a.userId,
        locationId: a.locationId,
        start,
        end: new Date(start.getTime() + 1_800_000),
      },
    });
    const blocked = await timed(() =>
      tenantContext
        .run(a.tenantId, () => repo.undo(batchId, a.userId))
        .then(
          () => null,
          (err: unknown) => err,
        ),
    );
    console.info(
      `[DX-294] deshacer ${ROWS} bloqueado por una cita: ${blocked.ms} ms`,
    );
    expect(blocked.value).toMatchObject({ patients: 1 });
    expect(blocked.ms).toBeLessThan(UNDO_BUDGET_MS);
    expect(await alive({ importBatchId: batchId })).toBe(ROWS);
    expect(
      (
        await raw.patientImportBatch.findUniqueOrThrow({
          where: { id: batchId },
        })
      ).status,
    ).toBe('COMPLETED');

    // Sin la cita: se deshace entero.
    await raw.appointment.delete({ where: { id: appointment.id } });
    const undone = await timed(() =>
      tenantContext.run(a.tenantId, () => repo.undo(batchId, a.userId)),
    );
    console.info(`[DX-294] deshacer ${ROWS}: ${undone.ms} ms`);
    expect(undone.value).toEqual({
      undoneCreated: ROWS,
      undoneFilled: 0,
      undoneBalances: 0,
      undoneAppointments: 0,
    });
    expect(undone.ms).toBeLessThan(UNDO_BUDGET_MS);

    expect(await alive({ importBatchId: batchId })).toBe(0);
    expect(await raw.patient.count({ where: { importBatchId: batchId } })).toBe(
      ROWS,
    );
    const after = await raw.patientImportBatch.findUniqueOrThrow({
      where: { id: batchId },
    });
    expect(after).toMatchObject({
      status: 'UNDONE',
      undoneById: a.userId,
      undoneCreated: ROWS,
      undoneFilled: 0,
    });
    // Aislamiento: la otra clínica y el paciente manual siguen vivos.
    expect(await alive({ importBatchId: otherBatch })).toBe(50);
    expect(await alive({ id: manual.id })).toBe(1);
    expect(
      (
        await raw.patientImportBatch.findUniqueOrThrow({
          where: { id: otherBatch },
        })
      ).status,
    ).toBe('COMPLETED');
  });

  it('DX-294-ter: con estadísticas viejas sobre páginas vacías y fila de cartera en todo el lote, también < 3 s', async () => {
    await purge();
    a = await seed(SUBDOMAINS[0]);
    b = await seed(SUBDOMAINS[1]);
    await imported(b, people(50, '9'));
    await raw.patient.create({
      data: {
        tenantId: a.tenantId,
        documentType: 'NATIONAL_ID',
        docNumber: '8000001',
        firstName: 'Manual',
        lastName: 'Fuera del lote',
      },
    });
    // Sin autovacuum mientras dura: si analiza a mitad, la prueba no prueba nada.
    for (const table of AUTOVACUUM_OFF) {
      await raw.$executeRawUnsafe(
        `ALTER TABLE "${table}" SET (autovacuum_enabled = false)`,
      );
    }
    let batchId: string;
    let stats: { reltuples: number; relpages: number };
    let undone: Awaited<ReturnType<typeof timed<UndoResult>>>;
    try {
      await staleStatsOverEmptyPages(b.tenantId);
      batchId = await imported(a, people(ROWS, '7'));
      await withLedgerRows(a.tenantId, batchId);
      [stats] = await raw.$queryRaw<{ reltuples: number; relpages: number }[]>`
        SELECT reltuples, relpages FROM pg_class WHERE oid = '"patients"'::regclass`;
      undone = await timed(() =>
        tenantContext.run(a.tenantId, () => repo.undo(batchId, a.userId)),
      );
    } finally {
      for (const table of AUTOVACUUM_OFF) {
        await raw.$executeRawUnsafe(
          `ALTER TABLE "${table}" RESET (autovacuum_enabled)`,
        );
      }
    }
    console.info(
      `[DX-294-ter] deshacer ${ROWS} con cartera y reltuples=${stats.reltuples}, relpages=${stats.relpages}: ${undone.ms} ms`,
    );
    // El estado que da el modo lento: si deja de darse, esta prueba no vale.
    expect(stats.reltuples).toBeLessThan(ROWS / 10);
    expect(undone.value.undoneCreated).toBe(ROWS);
    expect(undone.ms).toBeLessThan(UNDO_BUDGET_MS);
    expect(await alive({ importBatchId: batchId })).toBe(0);
    // Cada fila de cartera del lote, recalculada: paciente retirado, sin
    // planes ni saldos, no debe nada (la misma cartera que con el join).
    const ledgers = await raw.$queryRaw<
      { owing: boolean; ledger: unknown; refreshed: boolean; n: number }[]
    >`
      SELECT l."owing", l."ledger", l."updatedAt" > TIMESTAMP '2000-01-02' AS refreshed,
             count(*)::int AS n
        FROM "patient_ledgers" l
        JOIN "patients" p ON p."tenantId" = l."tenantId" AND p."id" = l."patientId"
       WHERE p."import_batch_id" = ${batchId}::uuid
       GROUP BY 1, 2, 3`;
    expect(ledgers).toEqual([
      {
        owing: false,
        ledger: { plans: [], paymentPlans: [], openings: [] },
        refreshed: true,
        n: ROWS,
      },
    ]);
  });

  it('DX-294-ter: con plan genérico en la conexión y la clínica pequeña en las estadísticas, también < 3 s', async () => {
    await purge();
    a = await seed(SUBDOMAINS[0]);
    b = await seed(SUBDOMAINS[1]);
    // La forma del e2e: muchas clínicas pequeñas en las estadísticas. El plan
    // genérico no sabe cuál es la clínica y estima filas / n_distinct(tenant).
    const others = await Promise.all(
      Array.from({ length: 73 }, (_, i) =>
        raw.tenant.create({
          data: { name: `Otra ${i}`, subdomain: `${SUBDOMAINS[0]}-otra-${i}` },
        }),
      ),
    );
    await raw.patient.createMany({
      data: [a.tenantId, ...others.map((t) => t.id)].flatMap((tenantId, n) =>
        Array.from({ length: n === 0 ? 33 : 1 }, (_, i) => ({
          tenantId,
          documentType: 'NATIONAL_ID' as const,
          docNumber: `5${n}${i}`,
          firstName: 'Previo',
          lastName: 'Sembrado',
        })),
      ),
    });
    for (const table of AUTOVACUUM_OFF) {
      await raw.$executeRawUnsafe(
        `ALTER TABLE "${table}" SET (autovacuum_enabled = false)`,
      );
    }
    const generic = await genericPlanPrisma();
    const genericRepo = new PrismaPatientImportRepository(
      generic,
      tenantContext,
    );
    let batchId: string;
    let undone: Awaited<ReturnType<typeof timed<UndoResult>>>;
    try {
      await vacuumAnalyzeTables(raw, 'patients');
      batchId = await imported(a, people(ROWS, '7'));
      undone = await timed(() =>
        tenantContext.run(a.tenantId, () =>
          genericRepo.undo(batchId, a.userId),
        ),
      );
    } finally {
      await generic.onModuleDestroy();
      for (const table of AUTOVACUUM_OFF) {
        await raw.$executeRawUnsafe(
          `ALTER TABLE "${table}" RESET (autovacuum_enabled)`,
        );
      }
    }
    console.info(
      `[DX-294-ter] deshacer ${ROWS} con plan genérico en la conexión: ${undone.ms} ms`,
    );
    expect(undone.value.undoneCreated).toBe(ROWS);
    expect(undone.ms).toBeLessThan(UNDO_BUDGET_MS);
    expect(await alive({ importBatchId: batchId })).toBe(0);
  });
});
