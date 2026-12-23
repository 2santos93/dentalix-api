import { randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import {
  ClinicRole,
  InventoryMovementType,
  Prisma,
  PrismaClient,
  TreatmentPlanStatus,
} from '@prisma/client';
import { PrismaService } from '../src/shared/prisma/prisma.service';
import { TenantContextService } from '../src/shared/tenancy/tenant-context.service';
import { PrismaPaymentRepository } from '../src/modules/payments/infrastructure/repositories/prisma-payment.repository';
import { GetPaymentsTotalsUseCase } from '../src/modules/payments/application/use-cases/get-payments-totals.use-case';
import { GetPlanBalanceUseCase } from '../src/modules/payments/application/use-cases/get-plan-balance.use-case';
import { PlanBalanceCalculator } from '../src/modules/payments/application/plan-balance-calculator';
import { paymentAmountIn } from '../src/modules/payments/application/payment-exchange-rate';
import { ConvertAmountUseCase } from '../src/modules/exchange/application/use-cases/convert-amount.use-case';
import { GetRatesForDateUseCase } from '../src/modules/exchange/application/use-cases/get-rates-for-date.use-case';
import { PrismaExchangeRateRepository } from '../src/modules/exchange/infrastructure/repositories/prisma-exchange-rate.repository';
import {
  ExchangeRateUnavailableError,
  type ExchangeRateProvider,
} from '../src/modules/exchange/domain/ports/exchange-rate-provider.port';
import {
  makeManualRates,
  makeSettings,
} from '../src/modules/exchange/application/__fixtures__/in-memory-exchange-settings';
import { PrismaInventoryRepository } from '../src/modules/inventory/infrastructure/repositories/prisma-inventory.repository';
import { PrismaInventoryAuditedWritesRepository } from '../src/modules/inventory/infrastructure/repositories/prisma-inventory-audited-writes.repository';
import { ListInventoryItemsUseCase } from '../src/modules/inventory/application/use-cases/list-inventory-items.use-case';
import type { GetTreatmentPlanUseCase } from '../src/modules/treatment-plans/application/use-cases/get-treatment-plan.use-case';
import type { PlanAllocationRepository } from '../src/modules/payments/domain/ports/plan-allocation-repository.port';
import type { AuditRequestContext } from '../src/modules/audit/domain/audit-request-context';
import { round2 } from '../src/shared/money/money';
import {
  REGIONAL_CARACAS_FIXTURE,
  locationData,
} from './support/location-fixtures';
import { purgeTenants } from './support/tenant-purge';

// DX-044 contra Postgres (rol dentalix_app, RLS):
// - totales y saldo: las SENTENCIAS SQL que tocan `payments` y
//   `exchange_rate_snapshots` son las mismas con 10 que con 1.000 abonos, y
//   el resultado es el de la implementación anterior al céntimo;
// - inventario: listar (con y sin «bajo mínimo») no lee
//   `inventory_movements`; tras 100 movimientos concurrentes el stock
//   materializado = Σ de los movimientos (tres rondas sobre la misma base).
// Invariantes de recuento, nunca milisegundos.

// Las 100 transacciones de movimientos se ponen en cola (FOR UPDATE del
// insumo): más espera de conexión que el defecto de 2 s.
process.env.TENANT_TX_MAX_WAIT_MS = '30000';
process.env.TENANT_TX_TIMEOUT_MS = '30000';

const raw = new PrismaClient<Prisma.PrismaClientOptions>({
  datasources: { db: { url: process.env.DIRECT_URL } },
});
const tenantContext = new TenantContextService();
const prisma = new PrismaService(tenantContext);

/**
 * Un cliente que registra cada sentencia SQL y hace de PrismaService
 * (`runWithTenant`/`readWithTenant` del servicio real, sobre él).
 */
// eslint-disable-next-line no-restricted-syntax
const observed = new PrismaClient({ log: [{ emit: 'event', level: 'query' }] });
const statements: string[] = [];
observed.$on('query', (event) => statements.push(event.query));
// Los métodos del servicio real, con `this` = el cliente observado (que
// además lleva el `tenantContext` que leen).
const service = PrismaService.prototype;
const observedService = Object.assign(observed, {
  tenantContext,
  runWithTenant: (...args: unknown[]) =>
    // eslint-disable-next-line @typescript-eslint/unbound-method -- this = observed
    Reflect.apply(service.runWithTenant, observed, args) as unknown,
  readWithTenant: (...args: unknown[]) =>
    // eslint-disable-next-line @typescript-eslint/unbound-method -- this = observed
    Reflect.apply(service.readWithTenant, observed, args) as unknown,
}) as unknown as PrismaService;

/**
 * Prisma avisa de cada sentencia de forma asíncrona, en orden: se lanza una
 * marca y se espera a verla. Sin esto, el último aviso de una medición puede
 * llegar tarde y contarse en la siguiente.
 */
let marks = 0;
async function settled(): Promise<void> {
  const mark = `dx044-marca-${++marks}`;
  await observed.$queryRawUnsafe(`SELECT 1 /* ${mark} */`);
  const deadline = Date.now() + 10_000;
  while (!statements.some((q) => q.includes(mark))) {
    if (Date.now() > deadline) throw new Error(`No llega el aviso de ${mark}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function touching(table: string): number {
  return statements.filter((q) => q.includes(`"${table}"`)).length;
}

const SUBDOMAIN = 'dx044-set-based';
const FIRST = Date.UTC(2026, 8, 1, 15, 0, 0);
const DAY_MS = 86_400_000;
const DAYS = 30;
const dayOf = (i: number) =>
  new Date(FIRST + (i % DAYS) * DAY_MS).toISOString().slice(0, 10);

interface Seeded {
  tenantId: string;
  locationId: string;
  patientId: string;
  planId: string;
  userId: string;
}

let s: Seeded;
const rateDays: string[] = [];

function inTenant<T>(fn: () => Promise<T>): Promise<T> {
  return tenantContext.run(s.tenantId, fn);
}

function converter(client: PrismaService) {
  const provider: ExchangeRateProvider = {
    fetchRates: () =>
      Promise.reject(new ExchangeRateUnavailableError('sin tasa')),
  };
  return new ConvertAmountUseCase(
    new GetRatesForDateUseCase(
      new PrismaExchangeRateRepository(client),
      provider,
      makeSettings({}),
      makeManualRates({}),
      tenantContext,
    ),
  );
}

/** `n` abonos más (VES sin congelar, USD y VES congelados) en el plan. */
async function addPayments(n: number, from: number): Promise<void> {
  await raw.payment.createMany({
    data: Array.from({ length: n }, (_, k) => {
      const i = from + k;
      const currency = i % 3 === 0 ? 'USD' : 'VES';
      const frozen = currency === 'VES' && i % 3 === 2;
      return {
        tenantId: s.tenantId,
        locationId: s.locationId,
        patientId: s.patientId,
        treatmentPlanId: s.planId,
        currency,
        amount:
          currency === 'USD' ? 10 + (i % 17) * 1.37 : 1000 + (i % 23) * 3.11,
        paidAt: new Date(FIRST + (i % DAYS) * DAY_MS + (i % 7) * 60_000),
        exchangeRateCurrency: currency === 'USD' || frozen ? 'USD' : null,
        ...(frozen
          ? {
              exchangeRateFrom: 37.123,
              exchangeRateTo: 1,
              exchangeRateSource: 'AUTOMATIC' as const,
              exchangeRateDate: new Date(`${dayOf(i)}T00:00:00.000Z`),
            }
          : {}),
      };
    }),
  });
}

beforeAll(async () => {
  // Los abonos «sin tasa» del fixture avisan por el log: aquí no hace falta.
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  await prisma.onModuleInit();
  const tenant = await raw.tenant.create({
    data: { name: SUBDOMAIN, subdomain: SUBDOMAIN },
  });
  const location = await raw.location.create({
    data: locationData(REGIONAL_CARACAS_FIXTURE, {
      tenantId: tenant.id,
      name: 'Sede principal',
    }),
  });
  const user = await raw.user.create({
    data: {
      email: `dx044-${randomUUID()}@dx044.test`,
      passwordHash: 'x',
      fullName: 'Admin DX-044',
    },
  });
  await raw.clinicMembership.create({
    data: { tenantId: tenant.id, userId: user.id, role: 'ADMIN' },
  });
  const patient = await raw.patient.create({
    data: { tenantId: tenant.id, firstName: 'Ana', lastName: 'Conjuntos' },
  });
  const plan = await raw.treatmentPlan.create({
    data: {
      tenantId: tenant.id,
      patientId: patient.id,
      currency: 'USD',
      status: TreatmentPlanStatus.ACCEPTED,
    },
  });
  s = {
    tenantId: tenant.id,
    locationId: location.id,
    patientId: patient.id,
    planId: plan.id,
    userId: user.id,
  };
  // Tasas guardadas de todos los días menos dos (esos salen «sin tasa»).
  for (let d = 0; d < DAYS; d++) {
    if (d === 4 || d === 11) continue;
    const date = dayOf(d);
    const taken = await raw.exchangeRateSnapshot.findFirst({ where: { date } });
    if (taken) continue;
    rateDays.push(date);
    await raw.exchangeRateSnapshot.createMany({
      data: [
        { date, currency: 'VES', rate: 36.5 + d * 0.211 },
        { date, currency: 'EUR', rate: 0.91 + d * 0.0013 },
      ],
    });
  }
});

afterAll(async () => {
  await purgeTenants(raw, [s.tenantId]);
  await raw.user.deleteMany({ where: { id: s.userId } });
  await raw.exchangeRateSnapshot.deleteMany({
    where: { date: { in: rateDays } },
  });
  await raw.$disconnect();
  await observed.$disconnect();
  await prisma.onModuleDestroy();
});

describe('DX-044: totales y saldo por conjuntos (int, recuento de sentencias)', () => {
  const PERIOD = { from: dayOf(0), to: dayOf(DAYS - 1) };

  async function totalsRun(target: string) {
    statements.length = 0;
    const result = await inTenant(() =>
      new GetPaymentsTotalsUseCase(
        new PrismaPaymentRepository(observedService, tenantContext),
        converter(observedService),
      ).execute({ ...PERIOD, currency: target }),
    );
    await settled();
    return {
      result,
      payments: touching('payments'),
      rates: touching('exchange_rate_snapshots'),
    };
  }

  /** La implementación anterior (abono a abono), sobre las mismas filas. */
  async function oldTotals(target: string) {
    return inTenant(async () => {
      const payments = await new PrismaPaymentRepository(
        prisma,
        tenantContext,
      ).listReceivedInRange(PERIOD);
      const convert = converter(prisma).memoized();
      let total = 0;
      const byCurrency: Record<string, number> = {};
      for (const p of payments) {
        byCurrency[p.currency] = round2(
          (byCurrency[p.currency] ?? 0) + p.amount,
        );
        const c = await paymentAmountIn(convert, p, target);
        if (c !== null) total += c;
      }
      return {
        ...PERIOD,
        currency: target,
        totalConverted: round2(total),
        count: payments.length,
        byCurrency,
      };
    });
  }

  async function balanceRun() {
    statements.length = 0;
    const getPlan = {
      execute: () =>
        Promise.resolve({
          id: s.planId,
          status: TreatmentPlanStatus.ACCEPTED,
          currency: 'USD',
          items: [{ status: 'ACCEPTED', price: 500_000, discount: 0 }],
        }),
    } as unknown as GetTreatmentPlanUseCase;
    const result = await inTenant(() =>
      new GetPlanBalanceUseCase(
        new PrismaPaymentRepository(observedService, tenantContext),
        getPlan,
        converter(observedService),
        {} as PlanAllocationRepository,
      ).execute(s.planId),
    );
    await settled();
    return {
      result,
      payments: touching('payments'),
      rates: touching('exchange_rate_snapshots'),
    };
  }

  async function oldBalance() {
    return inTenant(async () => {
      const payments = await new PrismaPaymentRepository(
        prisma,
        tenantContext,
      ).listByPlan(s.planId);
      return (
        await new PlanBalanceCalculator(converter(prisma)).computeMany([
          {
            plan: {
              id: s.planId,
              status: TreatmentPlanStatus.ACCEPTED,
              currency: 'USD',
            },
            items: [
              {
                status: 'ACCEPTED',
                price: 500_000,
                discount: 0,
              } as never,
            ],
            payments,
            baseOf: new Map(),
            creditMovements: 0,
          },
        ])
      ).get(s.planId)!;
    });
  }

  it('10 y 1.000 abonos: mismas sentencias (1 de abonos, 1 de tasas) y mismo resultado que antes', async () => {
    await addPayments(10, 0);
    const small = {
      totals: await totalsRun('USD'),
      balance: await balanceRun(),
    };
    await addPayments(990, 10);
    const big = { totals: await totalsRun('USD'), balance: await balanceRun() };

    // Una lectura de tasas (IN de fechas) y, por cada DÍA sin snapshot
    // guardado (no por abono), la relectura que el proveedor hace antes de
    // gastar cupo (SEC-058), como mucho: con 10 abonos cae 1 de esos días (el
    // 4), con 1.000 los 2 (4 y 11); el cupo del proveedor puede ahorrarla.
    for (const [run, daysWithoutRate] of [
      [small, 1],
      [big, 2],
    ] as const) {
      expect(run.totals.payments).toBe(1);
      expect(run.totals.rates).toBeGreaterThanOrEqual(1);
      expect(run.totals.rates).toBeLessThanOrEqual(1 + daysWithoutRate);
      expect(run.balance.payments).toBe(1);
      expect(run.balance.rates).toBeGreaterThanOrEqual(1);
      expect(run.balance.rates).toBeLessThanOrEqual(1 + daysWithoutRate);
    }
    expect(big.totals.result.count).toBe(1000);
    expect(big.balance.result.paymentsCount).toBe(1000);

    // Al céntimo, en las dos monedas de destino.
    expect(big.totals.result).toEqual(await oldTotals('USD'));
    expect((await totalsRun('VES')).result).toEqual(await oldTotals('VES'));
    expect((await totalsRun('EUR')).result).toEqual(await oldTotals('EUR'));
    expect(big.balance.result).toEqual(await oldBalance());
    // Los dos días sin tasa dejan abonos fuera, como antes.
    expect(big.balance.result.paymentsWithoutRate.length).toBeGreaterThan(0);
  });
});

describe('DX-044: stock materializado (int)', () => {
  const audit = (): AuditRequestContext => ({
    tenantId: s.tenantId,
    locationId: null,
    actor: { userId: s.userId, role: ClinicRole.ADMIN },
    requestId: null,
    ip: null,
    userAgent: null,
  });

  async function stockMatchesMovements(itemId: string) {
    const [row] = await raw.$queryRaw<{ stock: string; sum: string }[]>`
      SELECT i."stock"::text AS "stock",
             COALESCE(sum(CASE WHEN m."type" = 'OUT' THEN -m."quantity" ELSE m."quantity" END), 0)::text AS "sum"
        FROM "inventory_items" i
        LEFT JOIN "inventory_movements" m ON m."itemId" = i."id" AND m."tenantId" = i."tenantId"
       WHERE i."id" = ${itemId}::uuid
       GROUP BY i."stock"`;
    return row;
  }

  it('listar (con y sin «bajo mínimo») no lee inventory_movements y filtra en la BD', async () => {
    const low = await raw.inventoryItem.create({
      data: {
        tenantId: s.tenantId,
        locationId: s.locationId,
        name: 'Anestesia (bajo mínimo)',
        unit: 'cartucho',
        minStock: 10,
      },
    });
    const ok = await raw.inventoryItem.create({
      data: {
        tenantId: s.tenantId,
        locationId: s.locationId,
        name: 'Guantes (suficiente)',
        unit: 'caja',
        minStock: 2,
      },
    });
    await raw.inventoryMovement.createMany({
      data: [
        {
          tenantId: s.tenantId,
          locationId: s.locationId,
          itemId: low.id,
          type: 'IN',
          quantity: 4,
        },
        {
          tenantId: s.tenantId,
          locationId: s.locationId,
          itemId: ok.id,
          type: 'IN',
          quantity: 9,
        },
        {
          tenantId: s.tenantId,
          locationId: s.locationId,
          itemId: ok.id,
          type: 'OUT',
          quantity: 1.5,
        },
      ],
    });
    const list = new ListInventoryItemsUseCase(
      new PrismaInventoryRepository(observedService, tenantContext),
    );

    statements.length = 0;
    const all = await inTenant(() => list.execute({}));
    const lowOnly = await inTenant(() =>
      list.execute({ lowStockOnly: true, pageSize: 1 }),
    );
    await settled();
    expect(touching('inventory_movements')).toBe(0);

    expect(all.items.map((i) => [i.name, i.stock, i.lowStock])).toEqual([
      ['Anestesia (bajo mínimo)', 4, true],
      ['Guantes (suficiente)', 7.5, false],
    ]);
    expect(lowOnly.total).toBe(1);
    expect(lowOnly.items.map((i) => i.id)).toEqual([low.id]);
  });

  it('readWithTenant no cambia la RLS: el insumo de otra clínica no se ve ni se cuenta', async () => {
    const other = await raw.tenant.create({
      data: { name: `${SUBDOMAIN}-b`, subdomain: `${SUBDOMAIN}-b` },
    });
    try {
      const otherLocation = await raw.location.create({
        data: locationData(REGIONAL_CARACAS_FIXTURE, {
          tenantId: other.id,
          name: 'Sede B',
        }),
      });
      const foreign = await raw.inventoryItem.create({
        data: {
          tenantId: other.id,
          locationId: otherLocation.id,
          name: 'Insumo de la clínica B',
          unit: 'u',
          minStock: 99,
        },
      });
      const repo = new PrismaInventoryRepository(prisma, tenantContext);
      const listed = await inTenant(() =>
        repo.listItems({ lowStockOnly: true }),
      );
      expect(listed.items.map((i) => i.id)).not.toContain(foreign.id);
      expect(listed.items.every((i) => i.tenantId === s.tenantId)).toBe(true);
      expect(await inTenant(() => repo.findItemById(foreign.id))).toBeNull();
    } finally {
      await purgeTenants(raw, [other.id]);
    }
  });

  it('100 movimientos concurrentes: el stock = Σ movimientos (tres rondas)', async () => {
    const writes = new PrismaInventoryAuditedWritesRepository(
      prisma,
      tenantContext,
    );
    for (let round = 0; round < 3; round++) {
      const item = await raw.inventoryItem.create({
        data: {
          tenantId: s.tenantId,
          locationId: s.locationId,
          name: `Concurrente ${round}`,
          unit: 'u',
          minStock: 0,
        },
      });
      const moves = Array.from({ length: 100 }, (_, i) => ({
        type:
          i % 3 === 0
            ? InventoryMovementType.OUT
            : i % 3 === 1
              ? InventoryMovementType.IN
              : InventoryMovementType.ADJUSTMENT,
        quantity: i % 3 === 2 ? (i % 2 === 0 ? -0.25 : 1.125) : 1 + (i % 5),
      }));
      await Promise.all(
        moves.map((m) =>
          inTenant(() =>
            writes.createMovement(
              { itemId: item.id, type: m.type, quantity: m.quantity },
              audit(),
            ),
          ),
        ),
      );
      const expected = moves.reduce(
        (sum, m) =>
          sum +
          (m.type === InventoryMovementType.OUT ? -m.quantity : m.quantity),
        0,
      );
      const check = await stockMatchesMovements(item.id);
      expect(Number(check.stock)).toBeCloseTo(expected, 3);
      expect(check.stock).toBe(check.sum);
      expect(
        await raw.inventoryMovement.count({ where: { itemId: item.id } }),
      ).toBe(100);
    }
  });
});
