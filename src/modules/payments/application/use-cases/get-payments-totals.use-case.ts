import { Inject, Injectable, Logger } from '@nestjs/common';
import { PAYMENT_REPOSITORY } from '../../domain/ports/payment-repository.port';
import type { PaymentRepository } from '../../domain/ports/payment-repository.port';
import { ConvertAmountUseCase } from '../../../exchange/application/use-cases/convert-amount.use-case';
import { paymentAmountIn, prefetchDayRates } from '../payment-exchange-rate';
import { fromCents, toCents } from '../../../../shared/money/money';

/**
 * Período en días CIVILES (YYYY-MM-DD, ambos inclusive, ya validados por quien
 * llama): cada sede lo corta en su zona (DX-097).
 */
export interface GetPaymentsTotalsInput {
  from: string;
  to: string;
  currency: string;
}

export interface GetPaymentsTotalsResult {
  from: string;
  to: string;
  currency: string;
  /** Σ of each active payment's `amount` converted to `currency` with the
   * rate it froze when it was recorded (DX-375) or, for an older payment not
   * frozen yet, at ITS OWN civil paid date in its location's zone (never
   * today's rate), rounded to 2 decimals. */
  totalConverted: number;
  /** Number of active payments in the range (regardless of currency). */
  count: number;
  /** Breakdown of the ORIGINAL (unconverted) amounts grouped by each
   * payment's own currency, e.g. `{ USD: 500, EUR: 30 }`. */
  byCurrency: Record<string, number>;
}

/**
 * Mirrors `GetSalesTotalsUseCase` over `Payment` instead of `Sale` — this is
 * what `GetDoctorDashboardUseCase` now sources the "incomes of the period"
 * metric from (see docs/plans/2026-07-24-payments-pivot.md PAY-T2).
 */
@Injectable()
export class GetPaymentsTotalsUseCase {
  private readonly logger = new Logger(GetPaymentsTotalsUseCase.name);

  constructor(
    @Inject(PAYMENT_REPOSITORY)
    private readonly repo: PaymentRepository,
    private readonly convertAmount: ConvertAmountUseCase,
  ) {}

  async execute(
    input: GetPaymentsTotalsInput,
  ): Promise<GetPaymentsTotalsResult> {
    const currency = input.currency.trim().toUpperCase();

    // DX-044 (DB-007): los abonos llegan AGRUPADOS de la BD por lo que
    // decide su conversión (día civil en su sede, moneda, importe y tasa
    // congelada): una consulta de abonos, y las tasas de todos los días que
    // hace falta convertir en otra (`prefetchDayRates`), no una por día.
    const groups = await this.repo.aggregateReceivedInRange({
      from: input.from,
      to: input.to,
    });

    // Céntimos enteros (money.ts): la suma es exacta, y cada importe
    // convertido ya viene redondeado al céntimo, uno a uno (IMP-4a).
    let totalCents = 0;
    let count = 0;
    const byCurrencyCents = new Map<string, number>();
    // DX-374: un convertidor por cálculo, que lee la fuente de la clínica y
    // las tasas de cada día una sola vez (no una lectura por abono).
    const convert = this.convertAmount.memoized();
    await prefetchDayRates(
      convert,
      groups.map((g) => ({ ...g, target: currency })),
    );

    for (const group of groups) {
      count += group.count;
      // Grouped in the payment's OWN currency, at its ORIGINAL (unconverted)
      // value — this is a breakdown of what was actually received, not a
      // converted figure. Computed unconditionally (not inside the
      // try/catch below): it never depends on the conversion succeeding.
      byCurrencyCents.set(
        group.currency,
        (byCurrencyCents.get(group.currency) ?? 0) +
          toCents(group.amount) * group.count,
      );

      // IMP-4a/4b: cada abono se convierte por su propio importe (los del
      // grupo son iguales: misma cifra cada uno) y uno sin tasa no tumba el
      // total (no suma en `totalConverted`; `count` y `byCurrency` no
      // cambian). DX-375: con su tasa congelada, siempre con ella; un abono
      // anterior aún sin congelar, con la tasa de su día civil en SU sede
      // (DX-097), como antes. Cualquier otro fallo se propaga.
      const converted = await paymentAmountIn(convert, group, currency);
      if (converted === null) {
        this.logger.warn(
          `Skipping ${group.count} payment(s) of ${group.paidOn}: no rate for ${group.currency}`,
        );
        continue;
      }
      totalCents += toCents(converted) * group.count;
    }

    const byCurrency: Record<string, number> = {};
    for (const [code, cents] of byCurrencyCents) {
      byCurrency[code] = fromCents(cents);
    }

    return {
      from: input.from,
      to: input.to,
      currency,
      totalConverted: fromCents(totalCents),
      count,
      byCurrency,
    };
  }
}
