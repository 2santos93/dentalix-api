import { Prisma } from '@prisma/client';
import type { RoundingDigits } from '../../../shared/money/line-rounding';
import { stockLineValue } from '../../../shared/money/stock-value';

/**
 * Una línea de la valoración: un LOTE (cantidad del lote × su coste, o el de
 * referencia del insumo si el lote no tiene) o un insumo SIN lotes (su stock
 * × el coste de referencia). Un stock negativo de un insumo sin lotes vale 0.
 */
export interface ValuationLine {
  quantity: Prisma.Decimal;
  unitCost: Prisma.Decimal | null;
}

export interface ValuationTotal {
  total: Prisma.Decimal;
  /** Líneas con existencias y sin coste (ni del lote ni de referencia). */
  uncostedLines: number;
}

/**
 * DX-078: valor del stock de una sede = Σ cantidad × coste, cada línea
 * redondeada una vez a los decimales de la moneda de la sede y sumada exacta.
 */
export function valueStock(
  lines: readonly ValuationLine[],
  digits: RoundingDigits,
): ValuationTotal {
  let total = new Prisma.Decimal(0);
  let uncostedLines = 0;
  for (const line of lines) {
    if (line.quantity.lte(0)) continue;
    if (line.unitCost === null) {
      uncostedLines += 1;
      continue;
    }
    total = total.add(stockLineValue(line.quantity, line.unitCost, digits));
  }
  return { total, uncostedLines };
}
