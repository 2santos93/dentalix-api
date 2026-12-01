import { BadRequestException, Injectable } from '@nestjs/common';
import {
  GetRatesForDateUseCase,
  invalidRateDate,
  isValidRateDate,
  type RatesLookup,
  type RatesLookupOptions,
} from './get-rates-for-date.use-case';
import {
  MissingBcvRateError,
  MissingExchangeRateError,
  UnsupportedCurrencyRateError,
} from '../../domain/missing-exchange-rate.error';
import { BASE_CURRENCY } from '../../domain/exchange-rate-source';
import { BCV_CURRENCIES } from '../../domain/bcv-rate';
import { AMOUNT_NON_NEGATIVE_MESSAGE } from '../../../../shared/money/currency-messages';
import {
  convertWithQuote,
  quoteRef,
  type ExchangeRateQuote,
} from '../../domain/exchange-rate-quote';

export { convertWithQuote, type ExchangeRateQuote };

export interface ConvertAmountInput {
  amount: number;
  from: string;
  to: string;
  date: string;
}

export interface ConvertAmountResult {
  amount: number;
  from: string;
  to: string;
  date: string;
  result: number;
  /** DX-384: día civil de la tasa usada (anterior a `date` solo con tasa manual de respaldo). */
  rateDate: string;
  /** Effective from→to rate actually applied (see rounding note below). */
  rateUsed: number;
}

export interface QuoteInput {
  from: string;
  to: string;
  date: string;
  /**
   * DX-586: el instante para el que se cotiza (con tasa manual, la de mayor
   * `effectiveFrom` ≤ él dentro del día). Por defecto, ahora.
   */
  asOf?: Date;
}

/** Lo que necesita quien convierte: `ConvertAmountUseCase` o su versión memoizada. */
export interface AmountConverter {
  execute(input: ConvertAmountInput): Promise<ConvertAmountResult>;
  /**
   * DX-375: la tasa de `from` a `to` ese día con su fuente, sin convertir
   * nada (lo que congela un abono). Lanza lo mismo que `execute` cuando una
   * moneda no tiene tasa.
   */
  quote(input: QuoteInput): Promise<ExchangeRateQuote>;
}

/**
 * DX-044 (DB-007): el convertidor memoizado de un cálculo, que además precarga
 * en UNA lectura las tasas guardadas de los días que va a convertir.
 */
export interface PrefetchingConverter extends AmountConverter {
  prefetchRates(dates: Iterable<string>): Promise<void>;
}

function isFiniteNonNegativeAmount(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

/**
 * Converts an amount between currencies using the historical rate of a
 * given date (so a payment always converts by the rate of ITS date, not
 * today's). Rates come from `GetRatesForDateUseCase` — this reuses that
 * use case (instead of talking to the repo/provider directly) so the
 * cache-then-fetch logic lives in exactly one place. DX-374: también la
 * fuente de la clínica del contexto (proveedor o tasa manual).
 */
@Injectable()
export class ConvertAmountUseCase implements AmountConverter {
  constructor(private readonly getRatesForDate: GetRatesForDateUseCase) {}

  execute(input: ConvertAmountInput): Promise<ConvertAmountResult> {
    return this.convertWith(input, (date, options) =>
      this.getRatesForDate.execute(date, options),
    );
  }

  quote(input: QuoteInput): Promise<ExchangeRateQuote> {
    return this.quoteWith(input, (date, options) =>
      this.getRatesForDate.execute(date, options),
    );
  }

  /**
   * SEC-054: la conversión de `GET /exchange/convert`, que solo pide al
   * proveedor los días de la ventana de la clínica (`forRequest`).
   */
  forRequest(input: ConvertAmountInput): Promise<ConvertAmountResult> {
    return this.convertWith(input, (date, options) =>
      this.getRatesForDate.forRequest(date, options),
    );
  }

  /**
   * Un convertidor para UN caso de uso de UNA clínica (saldo, totales): lee
   * los ajustes y las tasas de cada día una sola vez. Cada abono se sigue
   * convirtiendo por su importe (sin reutilizar `rateUsed`, ver IMP-4a).
   */
  memoized(options: RatesLookupOptions = {}): PrefetchingConverter {
    const lookup = this.getRatesForDate.memoized(options);
    return {
      execute: (input) => this.convertWith(input, lookup),
      quote: (input) => this.quoteWith(input, lookup),
      prefetchRates: (dates) => lookup.prefetch(dates),
    };
  }

  private async quoteWith(
    input: QuoteInput,
    ratesFor: RatesLookup,
  ): Promise<ExchangeRateQuote> {
    if (!isValidRateDate(input.date)) throw invalidRateDate();
    const { from, to, date, asOf } = input;
    // DX-384: las dos monedas, para que con tasa manual la del día pueda ser
    // la última registrada dentro del plazo de la clínica.
    const currencies = [from, to];
    let read = await ratesFor(date, { currencies, asOf });
    // DX-402: la tasa de respaldo solo vale si cubre las dos monedas; si no,
    // la cotización entera sale del camino automático (una sola fuente).
    const covered = (currency: string) =>
      currency === BASE_CURRENCY || read.rates[currency] !== undefined;
    if (read.backup && !(covered(from) && covered(to))) {
      read = await ratesFor(date, { noBackup: true, currencies, asOf });
    }
    const { rates, source, backup, rateDate } = read;
    // DX-374: con tasa manual, una moneda ausente es la tasa que la clínica
    // aún no registró ese día (error de dominio en español); con el
    // proveedor, una moneda que no trae.
    const perBase = (currency: string): number => {
      // Rates are "units of currency per 1 USD" (base USD); USD itself never
      // has (nor needs) a snapshot row.
      if (currency === BASE_CURRENCY) return 1;
      const rate = rates[currency];
      if (rate !== undefined) return rate;
      if (source === 'MANUAL')
        throw new MissingExchangeRateError(currency, date);
      // DX-585: con BCV, VES y EUR solo salen del BCV.
      if (source === 'BCV' && BCV_CURRENCIES.includes(currency)) {
        throw new MissingBcvRateError(currency, date);
      }
      throw new UnsupportedCurrencyRateError(currency, date);
    };
    const fromPerBase = perBase(from);
    const toPerBase = perBase(to);
    // DX-586: qué tasa exactamente (la referencia que congela el abono).
    const bcvValueDate =
      source === 'BCV' && read.bcv ? read.bcv.valueDate : null;
    const usesBcv = (c: string) =>
      bcvValueDate !== null && BCV_CURRENCIES.includes(c);
    const manualIds = new Map(
      (read.manualRates ?? []).map((m) => [m.currency, m.id]),
    );
    const ref = quoteRef(currencies, source, rateDate, (c) => {
      if (usesBcv(c)) return `BCV:${bcvValueDate}`;
      const manualId = manualIds.get(c);
      if (manualId) return `MANUAL:${manualId}`;
      return `AUTOMATIC:${rateDate}`;
    });
    return {
      from,
      to,
      date,
      rateDate,
      source,
      fromPerBase,
      toPerBase,
      ref,
      valueDate: currencies.some(usesBcv) ? bcvValueDate : null,
      ...(backup ? { backup } : {}),
    };
  }

  private async convertWith(
    input: ConvertAmountInput,
    ratesFor: RatesLookup,
  ): Promise<ConvertAmountResult> {
    if (!isValidRateDate(input.date)) throw invalidRateDate();
    if (!isFiniteNonNegativeAmount(input.amount)) {
      throw new BadRequestException(AMOUNT_NON_NEGATIVE_MESSAGE);
    }

    const { amount, from, to, date } = input;

    if (from === to) {
      return {
        amount,
        from,
        to,
        date,
        rateDate: date,
        result: amount,
        rateUsed: 1,
      };
    }

    const quote = await this.quoteWith({ from, to, date }, ratesFor);

    // Rounding policy: the converted amount is a monetary value, so it is
    // rounded to 2 decimal places (round-half-away-from-zero on the cent
    // value via Math.round) — sub-cent precision isn't meaningful for a
    // stored/displayed payment amount. This rounding is applied ONLY to the
    // returned `result`, never to the intermediate USD figure, to avoid
    // compounding rounding error on the from→USD→to chain.
    const result = convertWithQuote(amount, quote);

    // rateUsed is the effective from→to rate: derived from the (rounded)
    // result when amount != 0 (what the caller actually experienced), or
    // the unrounded from→to factor (rateTo / rateFrom) when amount is 0 and
    // result/amount would be an undefined division.
    const rateUsed =
      amount !== 0 ? result / amount : quote.toPerBase / quote.fromPerBase;

    return {
      amount,
      from,
      to,
      date,
      rateDate: quote.rateDate,
      result,
      rateUsed,
    };
  }
}
