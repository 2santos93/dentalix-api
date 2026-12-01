import { Prisma } from '@prisma/client';

/**
 * DX-078: «Por pedir». Un insumo está bajo mínimo con `stock <= minStock`
 * (la misma regla que `lowStock` de siempre). La cantidad sugerida es
 * `maxStock − stock` si el insumo tiene máximo, o `minStock × 2` si no lo
 * tiene (regla del ticket, literal: con máximo se completa hasta él; sin
 * máximo se pide un lote fijo de dos mínimos). Un stock negativo (salidas de
 * un insumo sin lotes por encima de lo registrado) cuenta como 0: no se pide
 * por encima del máximo. Sugerencia 0 (mínimo 0 y sin máximo) = no se pide.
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
  const suggested =
    input.maxStock !== null
      ? new Prisma.Decimal(input.maxStock).sub(onHand)
      : new Prisma.Decimal(input.minStock).mul(2);
  return Prisma.Decimal.max(0, suggested).toNumber();
}

export type StockStatus = 'OUT' | 'LOW' | 'OK';

/** Semáforo: sin stock (≤ 0), bajo mínimo (≤ mínimo) o suficiente. */
export function stockStatus(stock: number, minStock: number): StockStatus {
  if (stock <= 0) return 'OUT';
  if (stock <= minStock) return 'LOW';
  return 'OK';
}
