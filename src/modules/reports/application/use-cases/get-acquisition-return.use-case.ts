import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import { todayIn } from '../../../../shared/time/civil-day';
import { GetRatesForDateUseCase } from '../../../exchange/application/use-cases/get-rates-for-date.use-case';
import { BASE_CURRENCY } from '../../../exchange/domain/exchange-rate-source';
import {
  CURRENCY_WHITELIST,
  type CurrencyWhitelist,
} from '../../../treatment-plans/domain/ports/currency-whitelist.port';
import { ACQUISITION_NO_SOURCE_LABEL } from '../../domain/acquisition';
import {
  buildInvestment,
  coversWholeMonths,
  monthOf,
  paidGroupIn,
  spendIn,
  type ConvertedAmount,
  type InvestmentFigures,
  type InvestmentRow,
  type RatesOf,
} from '../../domain/acquisition-investment';
import type { CivilPeriod } from '../../domain/comparison-period';
import {
  ACQUISITION_REPOSITORY,
  type AcquisitionRepository,
} from '../../domain/ports/acquisition-repository.port';
import {
  ACQUISITION_RETURN_REPOSITORY,
  type AcquisitionReturnRepository,
} from '../../domain/ports/acquisition-return-repository.port';
import { memoizedDailyRates } from '../../domain/scheduled-production';
import {
  resolveAcquisitionScope,
  type AcquisitionInput,
} from './get-acquisition.use-case';

export const ACQUISITION_RETURN_CLOCK = Symbol('ACQUISITION_RETURN_CLOCK');

export const ACQUISITION_RETURN_CURRENCY_MESSAGE =
  'La moneda no está en la lista de monedas.';

export interface AcquisitionReturnReport {
  period: CivilPeriod;
  /** Los meses cuya inversión cuenta, enteros. */
  spendMonths: { from: string; to: string };
  /** false: la inversión cubre más días que el período. */
  wholeMonths: boolean;
  currency: string;
  clinicWideExcluded: boolean;
  rows: InvestmentRow[];
  totals: InvestmentFigures;
}

function countBy(
  list: readonly { sourceId: string | null; count: number }[],
): Map<string | null, number> {
  const map = new Map<string | null, number>();
  for (const { sourceId, count } of list) {
    map.set(sourceId, (map.get(sourceId) ?? 0) + count);
  }
  return map;
}

/**
 * Lo invertido en cada fuente de captación y lo que trajo (DX-557), en UNA
 * moneda. Los pacientes nuevos y sus abonos son los de «Captación» (DX-172).
 * Solo tasas ya guardadas: nunca llama al proveedor.
 */
@Injectable()
export class GetAcquisitionReturnUseCase {
  constructor(
    @Inject(ACQUISITION_REPOSITORY)
    private readonly acquisition: AcquisitionRepository,
    @Inject(ACQUISITION_RETURN_REPOSITORY)
    private readonly repo: AcquisitionReturnRepository,
    @Inject(CURRENCY_WHITELIST)
    private readonly currencies: CurrencyWhitelist,
    @Inject(GetRatesForDateUseCase)
    private readonly rates: Pick<GetRatesForDateUseCase, 'storedReader'>,
    @Inject(ACQUISITION_RETURN_CLOCK)
    private readonly clock: () => Date,
  ) {}

  private ratesOf(target: string): RatesOf {
    const stored = this.rates.storedReader();
    return memoizedDailyRates(async (day, currency) => {
      const currencies = [currency, target].filter((c) => c !== BASE_CURRENCY);
      return (await stored(day, { currencies }))?.rates ?? null;
    });
  }

  async execute(
    input: AcquisitionInput & { currency?: string },
  ): Promise<AcquisitionReturnReport> {
    if (
      input.currency !== undefined &&
      !(await this.currencies.has(input.currency))
    ) {
      throw new BadRequestException(ACQUISITION_RETURN_CURRENCY_MESSAGE);
    }
    const { period, scope } = await resolveAcquisitionScope(
      this.acquisition,
      input,
    );
    const data = await this.repo.aggregate(
      period,
      scope,
      input.locationId ?? null,
    );
    const currency = input.currency ?? data.reference.currency;
    const today = todayIn(data.reference.timeZone, this.clock());
    const ratesOf = this.ratesOf(currency);
    // De una en una: en 24 meses puede haber cientos de días distintos, y a
    // la vez agotarían las conexiones de la base.
    const spends: ConvertedAmount[] = [];
    for (const spend of data.spends) {
      spends.push({
        sourceId: spend.sourceId,
        amount: await spendIn(spend, currency, today, ratesOf),
      });
    }
    const paid: ConvertedAmount[] = [];
    for (const group of data.paid) {
      paid.push({
        sourceId: group.sourceId,
        amount: await paidGroupIn(group, currency, ratesOf),
      });
    }
    return {
      period,
      spendMonths: { from: monthOf(period.from), to: monthOf(period.to) },
      wholeMonths: coversWholeMonths(period),
      currency,
      clinicWideExcluded: data.clinicWideExcluded,
      ...buildInvestment({
        sources: data.sources,
        spends,
        paid,
        leads: countBy(data.leads),
        newPatients: countBy(data.newPatients),
        noSourceLabel: ACQUISITION_NO_SOURCE_LABEL,
      }),
    };
  }
}
