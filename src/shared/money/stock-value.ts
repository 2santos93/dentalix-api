import { Prisma } from '@prisma/client';
import { type RoundingDigits, roundingDigits } from './line-rounding';

/**
 * DX-078: valor de una línea de stock (cantidad × coste unitario), en
 * Decimal exacto y redondeado UNA vez a los decimales de redondeo de su
 * moneda, la mitad hacia arriba (regla por línea de DX-340). El total de una
 * sede es la suma exacta de sus líneas y no se vuelve a redondear.
 */
export function stockLineValue(
  quantity: Prisma.Decimal,
  unitCost: Prisma.Decimal,
  digits: RoundingDigits,
): Prisma.Decimal {
  return quantity
    .mul(unitCost)
    .toDecimalPlaces(roundingDigits(digits), Prisma.Decimal.ROUND_HALF_UP);
}
