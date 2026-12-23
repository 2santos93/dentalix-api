import { randomUUID } from 'node:crypto';
import { LeadChannel, Prisma, PrismaClient } from '@prisma/client';
import { PrismaService } from '../src/shared/prisma/prisma.service';
import { TenantContextService } from '../src/shared/tenancy/tenant-context.service';
import type { AuditRequestContext } from '../src/modules/audit/domain/audit-request-context';
import { GetRatesForDateUseCase } from '../src/modules/exchange/application/use-cases/get-rates-for-date.use-case';
import { PrismaClinicExchangeSettingsRepository } from '../src/modules/exchange/infrastructure/repositories/prisma-clinic-exchange-settings.repository';
import { PrismaExchangeRateRepository } from '../src/modules/exchange/infrastructure/repositories/prisma-exchange-rate.repository';
import { PrismaManualExchangeRateRepository } from '../src/modules/exchange/infrastructure/repositories/prisma-manual-exchange-rate.repository';
import { PrismaAcquisitionSpendRepository } from '../src/modules/patient-sources/infrastructure/prisma-acquisition-spend.repository';
import { GetAcquisitionReturnUseCase } from '../src/modules/reports/application/use-cases/get-acquisition-return.use-case';
import { PrismaAcquisitionReturnRepository } from '../src/modules/reports/infrastructure/prisma-acquisition-return.repository';
import { PrismaAcquisitionRepository } from '../src/modules/reports/infrastructure/prisma-acquisition.repository';
import { scheduledProductionSeeding } from './support/scheduled-production-fixtures';
import { purgeTenants } from './support/tenant-purge';

// DX-557 contra Postgres: la tabla acquisition_spends (RLS FORCE, sin DELETE,
// CHECK, FK compuestas y única por mes) y el retorno con dos monedas. La app
// es DATABASE_URL (RLS FORZADA); `raw` (owner) solo siembra y comprueba.
const raw = new PrismaClient<Prisma.PrismaClientOptions>({
  datasources: { db: { url: process.env.DIRECT_URL } },
});
const {
  clinic: seedClinic,
  manualRate,
  withoutTriggers,
} = scheduledProductionSeeding(raw);
type Seeded = Awaited<ReturnType<typeof seedClinic>>;
type Clinic = Seeded & { sources: Record<string, string> };

const context = new TenantContextService();
const prisma = new PrismaService(context);
const spends = new PrismaAcquisitionSpendRepository(prisma, context);
// El proveedor externo NUNCA se toca: solo tasas guardadas.
const fetchRates = jest.fn(() =>
  Promise.reject(new Error('no se llama al proveedor')),
);
const report = new GetAcquisitionReturnUseCase(
  new PrismaAcquisitionRepository(prisma, context),
  new PrismaAcquisitionReturnRepository(prisma, context),
  { has: () => Promise.resolve(true) },
  new GetRatesForDateUseCase(
    new PrismaExchangeRateRepository(prisma),
    { fetchRates },
    new PrismaClinicExchangeSettingsRepository(prisma, context),
    new PrismaManualExchangeRateRepository(prisma, context),
    context,
  ),
  () => new Date('2026-12-15T16:00:00.000Z'),
);

const tenants: string[] = [];
const OCTOBER = { from: '2026-10-01', to: '2026-10-31' };
const MONTH = new Date('2026-10-01T00:00:00.000Z');

async function clinic(name: string): Promise<Clinic> {
  const seeded = await seedClinic(`dx557-${name}-${randomUUID().slice(0, 8)}`);
  tenants.push(seeded.tenantId);
  await prisma.runWithTenant(
    seeded.tenantId,
    (tx) =>
      tx.$queryRaw`SELECT dx_patient_sources_ensure(${seeded.tenantId}::uuid)`,
  );
  const rows = await raw.patientSource.findMany({
    where: { tenantId: seeded.tenantId },
    select: { id: true, systemKey: true },
  });
  return {
    ...seeded,
    sources: Object.fromEntries(rows.map((r) => [r.systemKey!, r.id])),
  };
}

const audit = (c: Clinic): AuditRequestContext => ({
  tenantId: c.tenantId,
  locationId: null,
  actor: { userId: c.dentist.userId, role: 'ADMIN' },
  requestId: 'int-dx557',
  ip: '203.0.113.57',
  userAgent: 'int-dx557',
});

const save = (
  c: Clinic,
  sourceId: string,
  amount: number,
  currency = 'USD',
  locationId: string | null = null,
) =>
  context.run(c.tenantId, () =>
    spends.save(
      { month: '2026-10', locationId },
      [{ sourceId, amount, currency }],
      audit(c),
    ),
  );

const run = (c: Clinic, query: { locationId?: string; currency?: string }) =>
  context.run(c.tenantId, () =>
    report.execute({ ...OCTOBER, ...query, allowedLocationIds: 'ALL' }),
  );

/** Un paciente nuevo del 10/10 con su primera cita en `locationId`. */
let visits = 0;
async function newPatient(
  c: Clinic,
  sourceId: string,
  locationId: string,
): Promise<string> {
  const { id } = await raw.patient.create({
    data: {
      tenantId: c.tenantId,
      firstName: 'Paciente',
      lastName: 'Nuevo',
      sourceId,
      createdAt: new Date('2026-10-10T16:00:00.000Z'),
    },
    select: { id: true },
  });
  const start = new Date(Date.UTC(2026, 9, 1 + visits++, 16, 0));
  await raw.appointment.create({
    data: {
      tenantId: c.tenantId,
      locationId,
      patientId: id,
      providerId: c.dentist.userId,
      start,
      end: new Date(start.getTime() + 30 * 60_000),
    },
  });
  return id;
}

async function pay(
  c: Clinic,
  patientId: string,
  amount: number,
  currency: string,
  opts: {
    locationId?: string;
    voided?: boolean;
    rate?: Partial<Prisma.PaymentUncheckedCreateInput>;
  } = {},
): Promise<void> {
  const plan = await raw.treatmentPlan.create({
    data: { tenantId: c.tenantId, patientId, currency },
    select: { id: true },
  });
  const { id } = await raw.payment.create({
    data: {
      tenantId: c.tenantId,
      locationId: opts.locationId ?? c.main,
      treatmentPlanId: plan.id,
      patientId,
      amount,
      currency,
      paidAt: new Date('2026-10-20T16:00:00.000Z'),
      method: 'CASH',
      ...opts.rate,
    },
    select: { id: true },
  });
  if (opts.voided) {
    await raw.payment.update({
      where: { id },
      data: {
        deletedAt: new Date(),
        voidedAt: new Date(),
        voidedById: c.dentist.userId,
        voidReason: 'Cobro duplicado',
      },
    });
  }
}

afterAll(async () => {
  await purgeTenants(raw, tenants);
  await raw.$disconnect();
  await prisma.$disconnect();
}, 60_000);

describe('DX-557 · acquisition_spends en la BD', () => {
  let a: Clinic;
  let b: Clinic;

  beforeAll(async () => {
    a = await clinic('a');
    b = await clinic('b');
  }, 60_000);

  const insert = (over: Partial<Prisma.AcquisitionSpendUncheckedCreateInput>) =>
    raw.acquisitionSpend.create({
      data: {
        tenantId: a.tenantId,
        sourceId: a.sources.GOOGLE,
        month: new Date('2026-05-01T00:00:00.000Z'),
        amount: 1,
        currency: 'USD',
        createdById: a.dentist.userId,
        updatedById: a.dentist.userId,
        ...over,
      },
    });

  it('RLS ENABLE + FORCE, y sin DELETE ni TRUNCATE para la app', async () => {
    const [state] = await raw.$queryRaw<Record<string, boolean>[]>`
      SELECT relrowsecurity AS rls, relforcerowsecurity AS force,
             has_table_privilege('dentalix_app', oid, 'DELETE') AS del,
             has_table_privilege('dentalix_app', oid, 'TRUNCATE') AS trunc
        FROM pg_class WHERE oid = 'public.acquisition_spends'::regclass`;
    expect(state).toEqual({ rls: true, force: true, del: false, trunc: false });
  });

  it('cada clínica ve solo lo suyo y no escribe en otra', async () => {
    await save(a, a.sources.FACEBOOK, 10);
    await save(b, b.sources.FACEBOOK, 20);
    const seen = await prisma.runWithTenant(b.tenantId, (tx) =>
      tx.acquisitionSpend.findMany({ select: { tenantId: true } }),
    );
    expect(seen).toEqual([{ tenantId: b.tenantId }]);
    await expect(
      prisma.runWithTenant(b.tenantId, (tx) =>
        tx.acquisitionSpend.create({
          data: {
            tenantId: a.tenantId,
            sourceId: a.sources.OTHER,
            month: MONTH,
            amount: 1,
            currency: 'USD',
            createdById: b.dentist.userId,
            updatedById: b.dentist.userId,
          },
        }),
      ),
    ).rejects.toThrow(/row-level security/);
    // La fuente de A no existe para B: nada se guarda.
    await expect(save(b, a.sources.GOOGLE, 5)).resolves.toBe(false);
  });

  it('CHECK, FK compuestas y una sola fila por fuente, mes y sede (también sin sede)', async () => {
    await expect(insert({ amount: -1 })).rejects.toThrow(/amount_check/);
    await expect(
      insert({ month: new Date('2026-05-02T00:00:00.000Z') }),
    ).rejects.toThrow(/month_check/);
    await expect(insert({ sourceId: b.sources.GOOGLE })).rejects.toThrow(
      /source_fkey|Foreign key/i,
    );
    await expect(insert({ locationId: b.main })).rejects.toThrow(
      /location_fkey|Foreign key/i,
    );
    await insert({});
    await expect(insert({})).rejects.toThrow(/Unique constraint/);
    await expect(insert({ locationId: a.main })).resolves.toBeDefined();
  });

  it('dos guardados a la vez del mismo mes: una fila, y el segundo audita como cambio', async () => {
    const source = a.sources.INSTAGRAM;
    await Promise.all([save(a, source, 100), save(a, source, 200)]);
    const rows = await raw.acquisitionSpend.findMany({
      where: { tenantId: a.tenantId, sourceId: source, month: MONTH },
      select: { id: true },
    });
    expect(rows).toHaveLength(1);
    const events = await raw.auditEvent.findMany({
      where: { tenantId: a.tenantId, resourceId: rows[0].id },
      select: { action: true },
    });
    expect(events.map((e) => e.action).sort()).toEqual(['CREATE', 'UPDATE']);
  });
});

describe('DX-557 · el retorno con dos monedas', () => {
  let c: Clinic;

  beforeAll(async () => {
    c = await clinic('retorno');
    // La inversión en VES se pasa con la tasa del 29/10 (la última guardada
    // de la semana final de octubre), no con la del 20/10.
    await manualRate(c, '2026-10-20', 'VES', '50');
    await manualRate(c, '2026-10-29', 'VES', '40');
    await save(c, c.sources.INSTAGRAM, 100);
    await save(c, c.sources.INSTAGRAM, 4_000, 'VES', c.main);
    await save(c, c.sources.GOOGLE, 100, 'EUR');

    const ana = await newPatient(c, c.sources.INSTAGRAM, c.main);
    const luis = await newPatient(c, c.sources.INSTAGRAM, c.norte);
    await newPatient(c, c.sources.GOOGLE, c.main);
    await pay(c, ana, 300, 'USD');
    // Tasa congelada en el abono (25 por USD): manda sobre la de su día.
    await pay(c, ana, 2_500, 'VES', {
      rate: {
        exchangeRateCurrency: 'USD',
        exchangeRateFrom: 25,
        exchangeRateTo: 1,
        exchangeRateSource: 'MANUAL',
        exchangeRateDate: new Date('2026-10-20T00:00:00.000Z'),
      },
    });
    // Sin nada congelado: la guardada de su día (50 por USD).
    await pay(c, luis, 5_000, 'VES', { locationId: c.norte });
    await pay(c, ana, 9_999, 'USD', { voided: true });

    const channels = [
      LeadChannel.INSTAGRAM,
      LeadChannel.INSTAGRAM,
      LeadChannel.WHATSAPP,
    ];
    // Sin triggers: la BD pone la fecha de alta del prospecto.
    await withoutTriggers((tx) =>
      tx.lead.createMany({
        data: channels.map((channel, i) => ({
          tenantId: c.tenantId,
          locationId: c.main,
          fullName: `Prospecto ${i}`,
          phone: `+58412555010${i}`,
          phoneE164: `+58412555010${i}`,
          channel,
          createdById: c.dentist.userId,
          createdAt: new Date('2026-10-12T16:00:00.000Z'),
        })),
      }),
    );
  }, 60_000);

  it('en USD: cada abono con su tasa, la inversión con la de fin de mes, y los anulados fuera', async () => {
    const r = await run(c, { currency: 'USD' });
    const row = (id: string | null) => r.rows.find((x) => x.sourceId === id);
    // Invertido 100 + 4.000/40 = 200; cobrado 300 + 2.500/25 + 5.000/50 = 500.
    expect(row(c.sources.INSTAGRAM)).toMatchObject({
      invested: 200,
      leads: 2,
      newPatients: 2,
      collected: 500,
      costPerNewPatient: 100,
      returnRatio: 2.5,
      spendWithoutRate: false,
      collectedWithoutRate: false,
    });
    // Sin tasa de EUR guardada: se avisa y no hay coste.
    expect(row(c.sources.GOOGLE)).toMatchObject({
      invested: null,
      spendWithoutRate: true,
      costPerNewPatient: null,
    });
    // WhatsApp no dice de dónde viene.
    expect(row(null)).toMatchObject({ leads: 1, newPatients: 0 });
    expect(r.totals).toMatchObject({
      invested: 200,
      leads: 3,
      newPatients: 3,
      collected: 500,
      costPerNewPatient: null,
      returnRatio: null,
      spendWithoutRate: true,
    });
    expect(fetchRates).not.toHaveBeenCalled();
  });

  it('en VES: al revés, con las mismas tasas', async () => {
    const r = await run(c, { currency: 'VES' });
    // Invertido 100×40 + 4.000 = 8.000; cobrado 300×50 + 2.500 + 5.000.
    expect(
      r.rows.find((x) => x.sourceId === c.sources.INSTAGRAM),
    ).toMatchObject({ invested: 8_000, collected: 22_500 });
  });

  it('con una sede: su inversión y sus pacientes; lo de toda la clínica, avisado', async () => {
    const r = await run(c, { currency: 'USD', locationId: c.main });
    expect(r.clinicWideExcluded).toBe(true);
    expect(
      r.rows.find((x) => x.sourceId === c.sources.INSTAGRAM),
    ).toMatchObject({ invested: 100, newPatients: 1, collected: 400 });
    const norte = await run(c, { currency: 'USD', locationId: c.norte });
    expect(
      norte.rows.find((x) => x.sourceId === c.sources.INSTAGRAM),
    ).toMatchObject({ invested: null, newPatients: 1, returnRatio: null });
  });
});
