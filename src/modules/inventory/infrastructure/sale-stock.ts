import { InventoryMovementType, Prisma } from '@prisma/client';
import type { AuditRequestContext } from '../../audit/domain/audit-request-context';
import { allocateFefo } from '../domain/fefo';
import { civilDateOf } from './repositories/prisma-inventory.repository';
import {
  type LockedLot,
  type PlannedMovement,
  lockLotsWithStock,
  sedeToday,
  writeStockMovement,
} from './stock-movements';

/** Lo que se lee como motivo en el historial del artículo. */
export const SALE_OUT_REASON = 'Venta de producto';
export const SALE_RETURN_REASON = 'Venta anulada';

/** DX-579: un artículo con su fila bloqueada para venderlo. */
export interface LockedProduct {
  id: string;
  locationId: string;
  name: string;
  unit: string;
  sellable: boolean;
  salePrice: number | null;
  salePriceCurrency: string | null;
  tracksLots: boolean;
  /** Lo que se puede vender: el stock o, con lotes, el de los vigentes. */
  available: number;
  /** Los lotes ya bloqueados y el día de la sede (artículos con lotes). */
  lots: LockedLot[];
  today: string;
}

/**
 * DX-579: bloquea los artículos SIEMPRE por id (dos ventas con los mismos
 * productos en otro orden no se interbloquean) y lee lo que queda. Los
 * borrados o de otra clínica no vienen.
 */
export async function lockProductsForSale(
  tx: Prisma.TransactionClient,
  itemIds: readonly string[],
): Promise<Map<string, LockedProduct>> {
  const rows = await tx.$queryRaw<
    {
      id: string;
      locationId: string;
      name: string;
      unit: string;
      sellable: boolean;
      salePrice: Prisma.Decimal | null;
      salePriceCurrency: string | null;
      tracksLots: boolean;
      stock: Prisma.Decimal;
    }[]
  >`
    SELECT "id", "locationId", "name", "unit", "sellable", "salePrice",
           "salePriceCurrency", "tracksLots", "stock"
      FROM "inventory_items"
     WHERE "id" = ANY(${[...itemIds]}::uuid[]) AND "deletedAt" IS NULL
     ORDER BY "id"
       FOR UPDATE`;
  const products = new Map<string, LockedProduct>();
  for (const row of rows) {
    const lots = row.tracksLots ? await lockLotsWithStock(tx, row.id) : [];
    const today = row.tracksLots ? await sedeToday(tx, row.locationId) : '';
    const available = row.tracksLots
      ? lots
          .filter((lot) => civilDateOf(lot.expiresOn) >= today)
          .reduce((sum, lot) => sum.add(lot.quantity), new Prisma.Decimal(0))
      : row.stock;
    products.set(row.id, {
      ...row,
      salePrice: row.salePrice?.toNumber() ?? null,
      available: available.toNumber(),
      lots,
      today,
    });
  }
  return products;
}

/**
 * DX-579: la salida de una línea vendida, con el artículo ya bloqueado y las
 * existencias ya comprobadas por quien llama. Con lotes reparte por FEFO y
 * nunca pasa de los vigentes; sin lotes puede dejar el stock en negativo.
 */
export async function takeSoldStock(
  tx: Prisma.TransactionClient,
  input: {
    tenantId: string;
    product: LockedProduct;
    quantity: number;
    productSaleLineId: string;
  },
  audit: AuditRequestContext,
): Promise<void> {
  const { product } = input;
  const quantity = new Prisma.Decimal(input.quantity);
  let steps: PlannedMovement[];
  if (product.tracksLots) {
    const result = allocateFefo(
      product.lots.map((lot) => ({
        ...lot,
        expiresOn: civilDateOf(lot.expiresOn),
      })),
      quantity,
      product.today,
    );
    if (!result.ok) {
      throw new Error('takeSoldStock: existencias sin comprobar (DX-579)');
    }
    steps = result.allocations.map((a) => ({ ...a, unitCost: null }));
  } else {
    steps = [
      {
        lotId: null,
        quantity,
        unitCost: null,
        lotNumber: null,
        expiresOn: null,
      },
    ];
  }
  for (const step of steps) {
    await writeStockMovement(
      tx,
      {
        tenantId: input.tenantId,
        locationId: product.locationId,
        itemId: product.id,
        type: InventoryMovementType.OUT,
        reason: SALE_OUT_REASON,
        productSaleLineId: input.productSaleLineId,
        step,
      },
      audit,
    );
  }
}

/**
 * DX-579: devuelve lo que sacó una venta, cada parte a SU lote. Es un ajuste
 * y no una entrada: no hay compra, coste ni lote nuevos. Vale también si el
 * artículo se borró o dejó de venderse. Quien llama ya marcó la venta como
 * anulada (una sola vez), así que no se devuelve dos veces.
 */
export async function returnSoldStock(
  tx: Prisma.TransactionClient,
  input: { tenantId: string; saleId: string },
  audit: AuditRequestContext,
): Promise<void> {
  const sold = await tx.inventoryMovement.findMany({
    where: {
      tenantId: input.tenantId,
      type: InventoryMovementType.OUT,
      saleLine: { saleId: input.saleId },
    },
    select: {
      itemId: true,
      locationId: true,
      quantity: true,
      productSaleLineId: true,
      lotId: true,
      lot: { select: { lotNumber: true, expiresOn: true } },
    },
    orderBy: [{ itemId: 'asc' }, { id: 'asc' }],
  });
  if (sold.length === 0) return;
  // Mismo orden de bloqueo que la venta.
  await tx.$queryRaw`
    SELECT "id" FROM "inventory_items"
     WHERE "id" = ANY(${sold.map((m) => m.itemId)}::uuid[])
     ORDER BY "id" FOR UPDATE`;
  for (const out of sold) {
    await writeStockMovement(
      tx,
      {
        tenantId: input.tenantId,
        locationId: out.locationId,
        itemId: out.itemId,
        type: InventoryMovementType.ADJUSTMENT,
        reason: SALE_RETURN_REASON,
        productSaleLineId: out.productSaleLineId ?? undefined,
        step: {
          lotId: out.lotId,
          quantity: out.quantity,
          unitCost: null,
          lotNumber: out.lot?.lotNumber ?? null,
          expiresOn: out.lot ? civilDateOf(out.lot.expiresOn) : null,
        },
      },
      audit,
    );
  }
}
