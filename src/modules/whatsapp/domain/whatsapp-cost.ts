import { Prisma } from '@prisma/client';

/**
 * DX-126: coste ESTIMADO de un mensaje por categoría de Meta. Los
 * recordatorios son plantillas UTILITY. La tarifa por mensaje (USD) la fija la
 * clínica (`whatsapp_channels.utilityRateUsd`) o, si no, la plataforma
 * (`WHATSAPP_UTILITY_RATE_USD`); sin ninguna, no se estima (null). Es una
 * estimación: Meta factura por su tabla de precios vigente y su ventana.
 */
export type MessageCategory = 'UTILITY';

export const REMINDER_CATEGORY: MessageCategory = 'UTILITY';

const RATE = /^\d{1,2}(\.\d{1,4})?$/;

/** «0.0080» → 0.008; texto inválido o fuera de 0..10 → null. */
export function parseRateUsd(raw: string | null | undefined): number | null {
  const value = raw?.trim();
  if (!value || !RATE.test(value)) return null;
  const rate = Number(value);
  return rate >= 0 && rate <= 10 ? rate : null;
}

/** La de la clínica si la tiene; si no, la de la plataforma. */
export function effectiveRateUsd(
  clinicRate: number | null,
  platformRate: number | null,
): number | null {
  return clinicRate ?? platformRate;
}

/**
 * Suma exacta de los costes (Decimal de la BD, sin pasar por coma flotante
 * hasta el final).
 */
export function sumCostsUsd(costs: readonly (Prisma.Decimal | null)[]): number {
  return costs
    .reduce<Prisma.Decimal>(
      (acc, c) => (c === null ? acc : acc.add(c)),
      new Prisma.Decimal(0),
    )
    .toNumber();
}
