import { Prisma, PrismaClient } from '@prisma/client';
import { PrismaService } from '../src/shared/prisma/prisma.service';
import { TenantContextService } from '../src/shared/tenancy/tenant-context.service';

// DX-573, capa DB de perio_diagnoses: RLS, solo sobre FINAL, CHECKs y
// append-only. Se escribe por la misma ruta que la app (runWithTenant, rol
// dentalix_app); `raw` (owner) solo siembra y limpia.
const raw = new PrismaClient<Prisma.PrismaClientOptions>({
  datasources: { db: { url: process.env.DIRECT_URL } },
});
const prisma = new PrismaService(new TenantContextService());

interface Seeded {
  tenantId: string;
  userId: string;
  draftId: string;
  finalId: string;
}

async function seedClinic(subdomain: string): Promise<Seeded> {
  const { id: tenantId } = await raw.tenant.create({
    data: { name: subdomain, subdomain },
  });
  const patient = await raw.patient.create({
    data: { tenantId, firstName: 'Ana', lastName: subdomain },
  });
  const user = await raw.user.create({
    data: {
      email: `dx@${subdomain}.test`,
      passwordHash: 'x',
      fullName: 'Dra. Perio',
    },
  });
  const base = {
    tenantId,
    patientId: patient.id,
    providerId: user.id,
    examDate: new Date('2026-10-01T00:00:00.000Z'),
  };
  const draft = await raw.perioExam.create({ data: base });
  const final = await raw.perioExam.create({
    data: { ...base, status: 'FINAL', finalizedAt: new Date() },
  });
  return {
    tenantId,
    userId: user.id,
    draftId: draft.id,
    finalId: final.id,
  };
}

describe('perio_diagnoses: RLS, CHECKs e inmutabilidad (DX-573, int)', () => {
  let a: Seeded;
  let b: Seeded;

  beforeAll(async () => {
    await prisma.onModuleInit();
    a = await seedClinic('perio-dx-a');
    b = await seedClinic('perio-dx-b');
  });

  afterAll(async () => {
    const tenantId = { in: [a.tenantId, b.tenantId] };
    await raw.perioDiagnosis.deleteMany({ where: { tenantId } });
    await raw.perioExam.deleteMany({ where: { tenantId } });
    await raw.patient.deleteMany({ where: { tenantId } });
    await raw.user.deleteMany({ where: { id: { in: [a.userId, b.userId] } } });
    await raw.tenant.deleteMany({ where: { id: tenantId } });
    await raw.$disconnect();
    await prisma.onModuleDestroy();
  });

  const row = (
    over: Partial<Prisma.PerioDiagnosisUncheckedCreateInput> = {},
  ): Prisma.PerioDiagnosisUncheckedCreateInput => ({
    tenantId: a.tenantId,
    examId: a.finalId,
    version: 1,
    condition: 'PERIODONTITIS',
    stage: 'III',
    extent: 'GENERALIZED',
    grade: 'B',
    inputs: {},
    suggestion: {},
    authorId: a.userId,
    ...over,
  });
  const create = (over?: Partial<Prisma.PerioDiagnosisUncheckedCreateInput>) =>
    prisma.runWithTenant(a.tenantId, (tx) =>
      tx.perioDiagnosis.create({ data: row(over) }),
    );

  it('guarda la confirmación y su adenda; la hora la pone el servidor', async () => {
    const first = await create({ createdAt: new Date('2001-01-01T00:00:00Z') });
    expect(first.createdAt.getUTCFullYear()).toBeGreaterThan(2001);
    await create({ version: 2, reason: 'Llegaron las radiografías' });
    // La misma versión dos veces: gana la primera.
    await expect(
      create({ version: 2, reason: 'Llegaron las radiografías' }),
    ).rejects.toMatchObject({ code: 'P2002' });
  });

  it.each([
    ['sin grado', { grade: null }],
    ['sin periodontitis pero con estadio', { condition: 'NO_PERIODONTITIS' }],
    ['adenda sin motivo', { version: 3 }],
    ['adenda con un motivo de relleno', { version: 3, reason: '   corto   ' }],
    ['confirmación con motivo', { reason: 'No tocaba escribir motivo' }],
    ['versión 0', { version: 0 }],
  ] as [string, Partial<Prisma.PerioDiagnosisUncheckedCreateInput>][])(
    'CHECK: rechaza %s',
    async (_, over) => {
      await expect(create(over)).rejects.toThrow(/_check/);
    },
  );

  it('solo se diagnostica un examen finalizado', async () => {
    await expect(create({ examId: a.draftId })).rejects.toThrow(
      /solo se diagnostica un examen finalizado/,
    );
  });

  it('RLS: A no escribe en B ni sobre un examen de B, y no ve los suyos', async () => {
    await expect(
      create({ tenantId: b.tenantId, examId: b.finalId }),
    ).rejects.toThrow();
    await expect(create({ examId: b.finalId })).rejects.toThrow();
    await raw.perioDiagnosis.create({
      data: row({
        tenantId: b.tenantId,
        examId: b.finalId,
        authorId: b.userId,
      }),
    });
    const seen = await prisma.runWithTenant(a.tenantId, (tx) =>
      tx.perioDiagnosis.findMany({ select: { tenantId: true } }),
    );
    expect(new Set(seen.map((s) => s.tenantId))).toEqual(new Set([a.tenantId]));
  });

  it('append-only: la app no la cambia ni la borra', async () => {
    for (const sql of [
      Prisma.sql`UPDATE "perio_diagnoses" SET "grade" = 'A'`,
      Prisma.sql`DELETE FROM "perio_diagnoses"`,
    ]) {
      await expect(
        prisma.runWithTenant(a.tenantId, (tx) => tx.$executeRaw(sql)),
      ).rejects.toThrow(/permission denied/);
    }
    // El dueño tampoco la reescribe: lo frena el trigger.
    await expect(
      raw.$executeRaw`UPDATE "perio_diagnoses" SET "grade" = 'A'`,
    ).rejects.toThrow(/se corrige con una adenda/);
  });
});
