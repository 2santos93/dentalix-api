import { referenceCurrencyDigitsCatalog } from '../../../../shared/money/__fixtures__/reference-currency-digits';
import { SalePriceRules } from '../sale-price-rules';

/** Reglas del precio con la moneda del catálogo dada (`null`: sin ella). */
export function salePriceRules(currency: string | null = 'USD') {
  return new SalePriceRules(
    { current: () => Promise.resolve(currency) },
    referenceCurrencyDigitsCatalog(),
  );
}
