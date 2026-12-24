import { fromCents, toCents } from '../../../shared/money/money';

/** DX-579: topes de una venta de mostrador. */
export const SALE_MAX_LINES = 50;
export const SALE_MAX_QUANTITY = 9999;
export const SALE_MAX_PAYMENTS = 5;

export const SALE_LINES_COUNT_MESSAGE = `Una venta lleva de 1 a ${SALE_MAX_LINES} productos.`;
export const SALE_PAYMENTS_COUNT_MESSAGE = `Indica de 1 a ${SALE_MAX_PAYMENTS} formas de pago.`;
export const SALE_QUANTITY_MESSAGE = `La cantidad tiene que ser un número entero entre 1 y ${SALE_MAX_QUANTITY}.`;
export const SALE_DUPLICATE_ITEM_MESSAGE =
  'Un producto va en una sola línea: suma las cantidades.';
export const SALE_PRODUCT_NOT_FOUND_MESSAGE = 'Producto no encontrado.';
export const SALE_PATIENT_NOT_FOUND_MESSAGE = 'Paciente no encontrado.';
export const SALE_MIXED_CURRENCIES_MESSAGE =
  'Los productos tienen el precio en monedas distintas: véndelos por separado o actualiza su precio.';
export const SALE_CHANGE_SPLIT_MESSAGE =
  'El vuelto solo se registra si la venta se cobra con una forma de pago.';

/** Un producto tal como se lee para venderlo. */
export interface SaleProduct {
  id: string;
  locationId: string;
  name: string;
  unit: string;
  sellable: boolean;
  salePrice: number | null;
  salePriceCurrency: string | null;
  tracksLots: boolean;
  available: number;
}

export interface SaleLine {
  itemId: string;
  name: string;
  unit: string;
  quantity: number;
  unitPrice: number;
  amount: number;
}

/** Líneas valoradas: cantidad entera × precio, exacto en céntimos. */
export function priceLines(
  lines: readonly { itemId: string; quantity: number }[],
  products: ReadonlyMap<string, SaleProduct & { salePrice: number }>,
): { lines: SaleLine[]; total: number } {
  let total = 0;
  const priced = lines.map(({ itemId, quantity }) => {
    const product = products.get(itemId);
    if (!product) throw new Error(`Producto sin leer: ${itemId}`);
    const cents = toCents(product.salePrice) * quantity;
    total += cents;
    return {
      itemId,
      name: product.name,
      unit: product.unit,
      quantity,
      unitPrice: product.salePrice,
      amount: fromCents(cents),
    };
  });
  return { lines: priced, total: fromCents(total) };
}

/** Una forma de pago, ya convertida a la moneda de la venta. */
export interface CollectedLine {
  amount: number;
  currency: string;
  converted: number;
  /** El menor importe que se puede pagar en su moneda (0,01; 1 sin decimales). */
  unit: number;
}

/**
 * ¿Cubren las formas de pago el total, ni más ni menos? Pagada en la moneda
 * de la venta, al céntimo. En otra, el importe no siempre puede ser exacto:
 * se admite la diferencia de una unidad mínima de esa moneda más el céntimo
 * del redondeo de la conversión.
 */
export function coversTotal(
  total: number,
  currency: string,
  payments: readonly CollectedLine[],
): boolean {
  let collected = 0;
  let tolerance = 0;
  for (const payment of payments) {
    collected += toCents(payment.converted);
    if (payment.currency !== currency) {
      tolerance +=
        Math.ceil((payment.converted / payment.amount) * payment.unit * 100) +
        1;
    }
  }
  return Math.abs(collected - toCents(total)) <= tolerance;
}

/** Un producto del que no quedan bastantes existencias. */
export interface StockShortage {
  itemId: string;
  name: string;
  unit: string;
  requested: number;
  available: number;
  /** Con lotes nunca se vende lo que no hay, ni confirmándolo. */
  tracksLots: boolean;
}

export function shortagesOf(
  lines: readonly { itemId: string; quantity: number }[],
  products: ReadonlyMap<string, SaleProduct>,
): StockShortage[] {
  return lines.flatMap(({ itemId, quantity }) => {
    const product = products.get(itemId);
    return product && product.available < quantity
      ? [
          {
            itemId,
            name: product.name,
            unit: product.unit,
            requested: quantity,
            available: product.available,
            tracksLots: product.tracksLots,
          },
        ]
      : [];
  });
}
