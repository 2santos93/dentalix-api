import { BASE_CURRENCY } from '../../exchange/domain/exchange-rate-source';
import { round2 } from '../../../shared/money/money';
import { toCatalogAmount, type StoredRates } from './scheduled-production';

/**
 * DX-557: lo invertido en cada fuente de captación frente a lo que trajo. La
 * inversión se anota por meses enteros y el informe va por días: cuenta la de
 * cada mes que toca el período, sin prorratear.
 */

/** El mes AAAA-MM de un día AAAA-MM-DD. */
export const monthOf = (day: string): string => day.slice(0, 7);

/** El último día (AAAA-MM-DD) de un mes AAAA-MM. */
export function lastDayOfMonth(month: string): string {
  const [year, m] = month.split('-').map(Number);
  return new Date(Date.UTC(year, m, 0)).toISOString().slice(0, 10);
}

/** ¿El período son meses completos? Si no, la inversión cubre más días que él. */
export function coversWholeMonths(period: {
  from: string;
  to: string;
}): boolean {
  return (
    period.from.endsWith('-01') &&
    period.to === lastDayOfMonth(monthOf(period.to))
  );
}

/** Días que se retrocede para dar con una tasa guardada de fin de mes. */
export const SPEND_RATE_LOOKBACK_DAYS = 7;

/**
 * Los días cuya tasa guardada vale para la inversión de un mes, por orden: el
 * último del mes (hoy, si aún no ha terminado) y los anteriores del tope.
 */
export function spendRateDays(month: string, today: string): string[] {
  const last = lastDayOfMonth(month);
  const start = new Date(`${last > today ? today : last}T00:00:00.000Z`);
  return Array.from({ length: SPEND_RATE_LOOKBACK_DAYS + 1 }, (_, i) =>
    new Date(start.getTime() - i * 86_400_000).toISOString().slice(0, 10),
  );
}

export interface InvestmentSpend {
  sourceId: string;
  month: string;
  currency: string;
  amount: number;
}

/** Abonos de una fuente con la misma moneda, tasa congelada y día. */
export interface InvestmentPaidGroup {
  sourceId: string | null;
  currency: string;
  amount: number;
  /** Día civil del abono en su sede. */
  paidOn: string;
  exchangeRateCurrency: string | null;
  fromPerBase: number | null;
  toPerBase: number | null;
}

export type RatesOf = (
  day: string,
  currency: string,
) => Promise<StoredRates | null>;

/**
 * El importe de un grupo de abonos en `target`, sin redondear: con su tasa
 * congelada si lleva a esa moneda (o a USD); un abono «sin tasa» en ella es
 * `null`; si no, con la tasa guardada de su día (como `paymentAmountIn`, DX-375).
 */
export async function paidGroupIn(
  group: InvestmentPaidGroup,
  target: string,
  ratesOf: RatesOf,
): Promise<number | null> {
  if (group.currency === target) return group.amount;
  const { fromPerBase, toPerBase, exchangeRateCurrency } = group;
  if (fromPerBase !== null && toPerBase !== null) {
    if (target === exchangeRateCurrency) {
      return (group.amount * toPerBase) / fromPerBase;
    }
    if (target === BASE_CURRENCY) return group.amount / fromPerBase;
  } else if (target === exchangeRateCurrency) {
    return null;
  }
  return toCatalogAmount(
    group.amount,
    group.currency,
    target,
    await ratesOf(group.paidOn, group.currency),
  );
}

/** La inversión en `target`, con la primera tasa guardada de sus días. */
export async function spendIn(
  spend: InvestmentSpend,
  target: string,
  today: string,
  ratesOf: RatesOf,
): Promise<number | null> {
  if (spend.amount === 0 || spend.currency === target) return spend.amount;
  for (const day of spendRateDays(spend.month, today)) {
    const amount = toCatalogAmount(
      spend.amount,
      spend.currency,
      target,
      await ratesOf(day, spend.currency),
    );
    if (amount !== null) return amount;
  }
  return null;
}

export interface InvestmentSource {
  id: string;
  name: string;
  isActive: boolean;
}

export interface InvestmentFigures {
  /** En la moneda del informe; `null` = sin inversión anotada. */
  invested: number | null;
  /** Prospectos del período que llegaron por la fuente (DX-556). */
  leads: number;
  newPatients: number;
  collected: number;
  /** invertido ÷ pacientes nuevos. */
  costPerNewPatient: number | null;
  /** cobrado ÷ invertido (1 = se recupera lo invertido). */
  returnRatio: number | null;
  /** Falta la tasa de algún importe: no está sumado y no hay coste o retorno. */
  spendWithoutRate: boolean;
  collectedWithoutRate: boolean;
}

export interface InvestmentRow extends InvestmentFigures {
  sourceId: string | null;
  name: string;
  isActive: boolean | null;
}

/** Los importes ya en la moneda del informe, sin redondear; `null` = sin tasa. */
export interface ConvertedAmount {
  sourceId: string | null;
  amount: number | null;
}

function figures(
  spends: readonly ConvertedAmount[],
  paid: readonly ConvertedAmount[],
  leads: number,
  newPatients: number,
): InvestmentFigures {
  const sum = (list: readonly ConvertedAmount[]) =>
    list.reduce((total, a) => total + (a.amount ?? 0), 0);
  const spendWithoutRate = spends.some((s) => s.amount === null);
  const collectedWithoutRate = paid.some((p) => p.amount === null);
  const invested = round2(sum(spends));
  const collected = round2(sum(paid));
  const known = invested > 0 && !spendWithoutRate;
  return {
    invested: invested > 0 ? invested : null,
    leads,
    newPatients,
    collected,
    costPerNewPatient:
      known && newPatients > 0 ? round2(invested / newPatients) : null,
    returnRatio:
      known && !collectedWithoutRate ? round2(collected / invested) : null,
    spendWithoutRate,
    collectedWithoutRate,
  };
}

/**
 * Una fila por fuente activa o con algún dato, en el orden del catálogo, «Sin
 * dato» al final si trajo pacientes, y el total. En el total, el coste y el
 * retorno solo miran las fuentes CON inversión: mezclar lo que llega gratis
 * haría parecer mejor la publicidad.
 */
export function buildInvestment(input: {
  sources: readonly InvestmentSource[];
  spends: readonly ConvertedAmount[];
  paid: readonly ConvertedAmount[];
  leads: ReadonlyMap<string | null, number>;
  newPatients: ReadonlyMap<string | null, number>;
  noSourceLabel: string;
}): { rows: InvestmentRow[]; totals: InvestmentFigures } {
  const { sources, spends, paid, leads, newPatients } = input;
  const of = (id: string | null) =>
    figures(
      spends.filter((s) => s.sourceId === id),
      paid.filter((p) => p.sourceId === id),
      leads.get(id) ?? 0,
      newPatients.get(id) ?? 0,
    );
  const rows: InvestmentRow[] = sources
    .map((s) => ({
      sourceId: s.id,
      name: s.name,
      isActive: s.isActive,
      ...of(s.id),
    }))
    .filter(
      (r) =>
        r.isActive ||
        r.invested !== null ||
        r.spendWithoutRate ||
        r.newPatients > 0 ||
        r.leads > 0,
    );
  const none = of(null);
  if (none.newPatients > 0 || none.leads > 0) {
    rows.push({
      sourceId: null,
      name: input.noSourceLabel,
      isActive: null,
      ...none,
    });
  }

  const count = (map: ReadonlyMap<string | null, number>) =>
    [...map.values()].reduce((n, v) => n + v, 0);
  const all = figures(spends, paid, count(leads), count(newPatients));
  const withSpend = new Set(
    rows
      .filter((r) => r.invested !== null || r.spendWithoutRate)
      .map((r) => r.sourceId),
  );
  const paidMedia = figures(
    spends,
    paid.filter((p) => withSpend.has(p.sourceId)),
    0,
    rows
      .filter((r) => withSpend.has(r.sourceId))
      .reduce((n, r) => n + r.newPatients, 0),
  );
  return {
    rows,
    totals: {
      ...all,
      costPerNewPatient: paidMedia.costPerNewPatient,
      returnRatio: paidMedia.returnRatio,
    },
  };
}
