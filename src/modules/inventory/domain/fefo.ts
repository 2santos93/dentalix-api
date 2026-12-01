import { Prisma } from '@prisma/client';

/** Un lote con existencias, tal como lo lee la salida (bloqueado). */
export interface FefoLot {
  id: string;
  lotNumber: string;
  /** Día civil de caducidad, `YYYY-MM-DD`. */
  expiresOn: string;
  createdAt: Date;
  quantity: Prisma.Decimal;
}

export interface FefoAllocation {
  lotId: string;
  lotNumber: string;
  expiresOn: string;
  quantity: Prisma.Decimal;
}

export type FefoResult =
  | { ok: true; allocations: FefoAllocation[] }
  /** `available`: lo que hay en los lotes vigentes (sin los caducados). */
  | { ok: false; available: Prisma.Decimal };

/**
 * DX-078: reparto de una salida entre los lotes por FEFO (primero el que
 * caduca antes; a igual caducidad, el que entró antes; luego el id, para que
 * el orden sea total). Los lotes CADUCADOS (`expiresOn < today`, en el día
 * civil de la sede) no entran: el material vencido no se consume por defecto;
 * se retira eligiendo el lote. Un lote que caduca HOY todavía vale.
 *
 * Nunca deja un lote en negativo: si los vigentes no alcanzan, `ok: false`
 * con lo disponible y sin reparto (la salida entera se rechaza).
 */
export function allocateFefo(
  lots: readonly FefoLot[],
  quantity: Prisma.Decimal,
  today: string,
): FefoResult {
  const usable = lots
    .filter((lot) => lot.quantity.gt(0) && lot.expiresOn >= today)
    .sort(
      (a, b) =>
        a.expiresOn.localeCompare(b.expiresOn) ||
        a.createdAt.getTime() - b.createdAt.getTime() ||
        a.id.localeCompare(b.id),
    );

  const available = usable.reduce(
    (sum, lot) => sum.add(lot.quantity),
    new Prisma.Decimal(0),
  );
  if (available.lt(quantity)) return { ok: false, available };

  const allocations: FefoAllocation[] = [];
  let pending = quantity;
  for (const lot of usable) {
    if (pending.lte(0)) break;
    const take = Prisma.Decimal.min(pending, lot.quantity);
    allocations.push({
      lotId: lot.id,
      lotNumber: lot.lotNumber,
      expiresOn: lot.expiresOn,
      quantity: take,
    });
    pending = pending.sub(take);
  }
  return { ok: true, allocations };
}
