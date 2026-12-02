import { Logger } from '@nestjs/common';
import { TreatmentPlanStatus } from '@prisma/client';
import { GetPaymentsTotalsUseCase } from './get-payments-totals.use-case';
import { GetPlanBalanceUseCase } from './get-plan-balance.use-case';
import { InMemoryPaymentRepository } from './__fixtures__/in-memory-payment.repository';
import { ConvertAmountUseCase } from '../../../exchange/application/use-cases/convert-amount.use-case';
import { GetRatesForDateUseCase } from '../../../exchange/application/use-cases/get-rates-for-date.use-case';
import type { ExchangeRateRepository } from '../../../exchange/domain/ports/exchange-rate-repository.port';
import {
  ExchangeRateUnavailableError,
  type ExchangeRateProvider,
} from '../../../exchange/domain/ports/exchange-rate-provider.port';
import type { ExchangeRateSnapshot } from '../../../exchange/domain/entities/exchange-rate-snapshot.entity';
import {
  makeManualRates,
  makeSettings,
} from '../../../exchange/application/__fixtures__/in-memory-exchange-settings';
import { TenantContextService } from '../../../../shared/tenancy/tenant-context.service';
import { paymentAmountIn } from '../payment-exchange-rate';
import { PlanBalanceCalculator } from '../plan-balance-calculator';
import { round2 } from '../../../../shared/money/money';
import type { GetTreatmentPlanUseCase } from '../../../treatment-plans/application/use-cases/get-treatment-plan.use-case';
import type { PlanAllocationRepository } from '../../domain/ports/plan-allocation-repository.port';

// DX-044 (DB-007): los totales y el saldo hacen un número de consultas que NO
// depende del número de abonos (1 de abonos + 1 de tasas, `IN` de fechas), y
// dan lo mismo, céntimo a céntimo, que la implementación anterior (abono a
// abono, una lectura de tasas por día), que aquí se reproduce como oráculo.
// Invariantes de recuento, nunca milisegundos.

const N = 1000;
const DAYS = 60;
const FIRST = Date.UTC(2026, 8, 1, 15, 0, 0); // 2026-09-01 15:00Z
const DAY_MS = 86_400_000;
const dayOf = (i: number) =>
  new Date(FIRST + (i % DAYS) * DAY_MS).toISOString().slice(0, 10);

/** Generador determinista (LCG): el mismo fixture en cada corrida. */
function rng(seed: number): () => number {
  let x = seed;
  return () => {
    x = (x * 1_103_515_245 + 12_345) % 2_147_483_648;
    return x / 2_147_483_648;
  };
}

/** Tasas por día (unidades por 1 USD), con algunos días SIN snapshot. */
function ratesByDay(missingDays: ReadonlySet<string>) {
  const out = new Map<string, ExchangeRateSnapshot[]>();
  for (let d = 0; d < DAYS; d++) {
    const date = dayOf(d);
    if (missingDays.has(date)) continue;
    out.set(date, [
      {
        id: `${date}:VES`,
        date,
        currency: 'VES',
        rate: 36.5 + d * 0.137,
        fetchedAt: new Date(0),
      },
      {
        id: `${date}:EUR`,
        date,
        currency: 'EUR',
        rate: 0.9123 + d * 0.0007,
        fetchedAt: new Date(0),
      },
    ]);
  }
  return out;
}

/** Repositorio de tasas que cuenta sus lecturas. */
function countingRates(
  byDay: Map<string, ExchangeRateSnapshot[]>,
  batch: boolean,
) {
  const counts = { findByDate: 0, findByDates: 0 };
  const repo: ExchangeRateRepository = {
    findByDate: (date) => {
      counts.findByDate++;
      return Promise.resolve(byDay.get(date) ?? []);
    },
    upsertMany: () => Promise.reject(new Error('no se escribe')),
    ...(batch
      ? {
          findByDates: (dates: readonly string[]) => {
            counts.findByDates++;
            return Promise.resolve(
              new Map(
                dates
                  .filter((d) => byDay.has(d))
                  .map((d) => [d, byDay.get(d)!] as const),
              ),
            );
          },
        }
      : {}),
  };
  const provider: ExchangeRateProvider = {
    fetchRates: () =>
      Promise.reject(new ExchangeRateUnavailableError('sin tasa ese día')),
  };
  const convert = new ConvertAmountUseCase(
    new GetRatesForDateUseCase(
      repo,
      provider,
      makeSettings({}),
      makeManualRates({}),
      new TenantContextService(),
    ),
  );
  return { counts, convert };
}

/** Abonos multimoneda: misma moneda, congelados, «sin tasa» y anteriores a DX-375. */
function seedPayments(repo: InMemoryPaymentRepository, planCurrency: string) {
  const next = rng(44);
  for (let i = 0; i < N; i++) {
    const currency = ['USD', 'VES', 'EUR'][Math.floor(next() * 3)];
    const amount =
      currency === 'VES'
        ? round2(100 + next() * 90_000)
        : round2(1 + next() * 400);
    const kind = Math.floor(next() * 3); // 0 congelado, 1 sin tasa, 2 legacy
    const other = currency !== planCurrency;
    repo.seedPayment({
      id: `pay-${i}`,
      treatmentPlanId: 'plan-1',
      currency,
      // Importes repetidos: el agregado en la BD los agrupa.
      amount: i % 7 === 0 ? 50 : amount,
      paidAt: new Date(FIRST + (i % DAYS) * DAY_MS + (i % 5) * 60_000),
      exchangeRateCurrency: !other
        ? planCurrency
        : kind === 2
          ? null
          : planCurrency,
      frozenRate:
        other && kind === 0
          ? {
              currency: planCurrency,
              fromPerBase:
                currency === 'USD' ? 1 : currency === 'VES' ? 37.25 : 0.91,
              toPerBase:
                planCurrency === 'USD'
                  ? 1
                  : planCurrency === 'VES'
                    ? 37.25
                    : 0.91,
              source: 'AUTOMATIC',
              date: dayOf(i),
            }
          : null,
    });
  }
}

/** La implementación ANTERIOR de los totales (abono a abono), como oráculo. */
async function oldTotals(
  repo: InMemoryPaymentRepository,
  convertUseCase: ConvertAmountUseCase,
  input: { from: string; to: string; currency: string },
) {
  const payments = await repo.listReceivedInRange(input);
  let totalConverted = 0;
  const byCurrency: Record<string, number> = {};
  const convert = convertUseCase.memoized();
  for (const payment of payments) {
    byCurrency[payment.currency] = round2(
      (byCurrency[payment.currency] ?? 0) + payment.amount,
    );
    const converted = await paymentAmountIn(convert, payment, input.currency);
    if (converted === null) continue;
    totalConverted += converted;
  }
  return {
    from: input.from,
    to: input.to,
    currency: input.currency,
    totalConverted: round2(totalConverted),
    count: payments.length,
    byCurrency,
  };
}

const PERIOD = { from: dayOf(0), to: dayOf(DAYS - 1) };

describe('DX-044: totales y saldo por conjuntos (contador de consultas)', () => {
  // Los abonos «sin tasa» del fixture avisan por el log: aquí no hace falta.
  beforeAll(() => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterAll(() => jest.restoreAllMocks());

  describe.each(['USD', 'VES', 'EUR'])('en %s', (target) => {
    it(`totales de ${N} abonos: 1 lectura de abonos y 1 de tasas, iguales al céntimo que antes`, async () => {
      const repo = new InMemoryPaymentRepository('America/Caracas');
      seedPayments(repo, target);
      const aggregate = jest.spyOn(repo, 'aggregateReceivedInRange');
      const list = jest.spyOn(repo, 'listReceivedInRange');
      const byDay = ratesByDay(new Set([dayOf(3), dayOf(17)]));
      const fresh = countingRates(byDay, true);
      const legacy = countingRates(byDay, false);

      const result = await new GetPaymentsTotalsUseCase(
        repo,
        fresh.convert,
      ).execute({ ...PERIOD, currency: target });

      // Una consulta de abonos (agregada) y una de tasas (IN de fechas).
      expect(aggregate).toHaveBeenCalledTimes(1);
      expect(fresh.counts.findByDates).toBe(1);
      // Los días sin snapshot van al proveedor, que antes de gastar cupo
      // vuelve a mirar lo guardado: solo esos 2 días, no uno por abono.
      expect(fresh.counts.findByDate).toBeLessThanOrEqual(2);

      list.mockClear();
      const before = await oldTotals(repo, legacy.convert, {
        ...PERIOD,
        currency: target,
      });
      expect(result).toEqual(before);
      expect(result.count).toBe(N);
      // El oráculo sí leía día a día.
      expect(legacy.counts.findByDate).toBeGreaterThan(DAYS / 2);
    });

    it(`saldo de un plan con ${N} abonos: 1 lectura de abonos y 1 de tasas, igual al céntimo que antes`, async () => {
      const repo = new InMemoryPaymentRepository('America/Caracas');
      seedPayments(repo, target);
      const balanceRead = jest.spyOn(repo, 'balancePayments');
      const byDay = ratesByDay(new Set([dayOf(5)]));
      const fresh = countingRates(byDay, true);
      const legacy = countingRates(byDay, false);
      const plan = {
        id: 'plan-1',
        status: TreatmentPlanStatus.ACCEPTED,
        currency: target,
        items: [
          { status: 'ACCEPTED', price: 1_000_000, discount: 0 },
          { status: 'DONE', price: 2_345.67, discount: 45.67 },
        ],
      };
      const getPlan = {
        execute: () => Promise.resolve(plan),
      } as unknown as GetTreatmentPlanUseCase;

      const result = await new GetPlanBalanceUseCase(
        repo,
        getPlan,
        fresh.convert,
        {} as PlanAllocationRepository,
      ).execute('plan-1');

      expect(balanceRead).toHaveBeenCalledTimes(1);
      expect(fresh.counts.findByDates).toBe(1);
      expect(fresh.counts.findByDate).toBeLessThanOrEqual(1);

      // La implementación anterior: todos los abonos uno a uno.
      const before = (
        await new PlanBalanceCalculator(legacy.convert).computeMany([
          {
            plan: { id: plan.id, status: plan.status, currency: target },
            items: plan.items as never,
            payments: await repo.listByPlan('plan-1'),
            baseOf: new Map(),
            creditMovements: 0,
          },
        ])
      ).get('plan-1')!;
      expect(result).toEqual(before);
      expect(result.paymentsCount).toBe(N);
    });
  });

  it('el recuento no crece con los abonos: 10 y 1.000 hacen las mismas lecturas', async () => {
    const reads = async (n: number) => {
      const repo = new InMemoryPaymentRepository('America/Caracas');
      for (let i = 0; i < n; i++) {
        repo.seedPayment({
          currency: 'VES',
          amount: 1000 + i,
          paidAt: new Date(FIRST + (i % DAYS) * DAY_MS),
        });
      }
      const fresh = countingRates(ratesByDay(new Set()), true);
      const aggregate = jest.spyOn(repo, 'aggregateReceivedInRange');
      await new GetPaymentsTotalsUseCase(repo, fresh.convert).execute({
        ...PERIOD,
        currency: 'USD',
      });
      return [
        aggregate.mock.calls.length,
        fresh.counts.findByDates,
        fresh.counts.findByDate,
      ];
    };
    expect(await reads(1000)).toEqual(await reads(10));
    expect(await reads(1000)).toEqual([1, 1, 0]);
  });
});
