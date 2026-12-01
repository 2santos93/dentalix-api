import { Prisma } from '@prisma/client';

/**
 * DX-078: «Por pedir». Un insumo está bajo mínimo con `stock <= minStock`
 * (la misma regla que `lowStock` de siempre). Se pide hasta un OBJETIVO: el
 * `maxStock` si el insumo lo tiene o, si no, `minStock × 2`. La cantidad
 * sugerida es `max(0, objetivo − stock)`: sin máximo no se pide un lote fijo
 * de dos mínimos (compraría de más), se completa hasta ellos (decisión del
 * coordinador). Un stock negativo (salidas de un insumo sin lotes por encima
 * de lo registrado) cuenta como 0: nunca se pide por encima del objetivo.
 * Sugerencia 0 (mínimo 0 y sin máximo) = no se pide.
 */
export interface ReorderInput {
  stock: number;
  minStock: number;
  maxStock: number | null;
}

export function isBelowMinimum({ stock, minStock }: ReorderInput): boolean {
  return stock <= minStock;
}

/** En Decimal: las cantidades tienen 3 decimales y 0,1 + 0,2 debe ser 0,3. */
export function suggestedOrderQuantity(input: ReorderInput): number {
  if (!isBelowMinimum(input)) return 0;
  const onHand = Prisma.Decimal.max(0, new Prisma.Decimal(input.stock));
  const target =
    input.maxStock !== null
      ? new Prisma.Decimal(input.maxStock)
      : new Prisma.Decimal(input.minStock).mul(2);
  return Prisma.Decimal.max(0, target.sub(onHand)).toNumber();
}

export type StockStatus = 'OUT' | 'LOW' | 'OK';

/** Semáforo: sin stock (≤ 0), bajo mínimo (≤ mínimo) o suficiente. */
export function stockStatus(stock: number, minStock: number): StockStatus {
  if (stock <= 0) return 'OUT';
  if (stock <= minStock) return 'LOW';
  return 'OK';
}
