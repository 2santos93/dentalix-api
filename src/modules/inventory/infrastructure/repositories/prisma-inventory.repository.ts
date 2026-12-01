import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../../shared/prisma/prisma.service';
import { TenantContextService } from '../../../../shared/tenancy/tenant-context.service';
import {
  InventoryLocationInfo,
  InventoryRepository,
  ListInventoryItemsRepoParams,
  ScopedLotRow,
  ValuationRow,
} from '../../domain/ports/inventory-repository.port';
import { InventoryItem } from '../../domain/entities/inventory-item.entity';
import { InventoryMovement } from '../../domain/entities/inventory-movement.entity';
import type { InventoryLot } from '../../domain/entities/inventory-lot.entity';
import type { InventorySupplier } from '../../domain/entities/inventory-supplier.entity';
import { signedQuantity } from '../../domain/stock-signing';

/** DX-078: el ítem se lee siempre con el nombre de su proveedor habitual. */
export const ITEM_INCLUDE = {
  supplier: { select: { name: true } },
} satisfies Prisma.InventoryItemInclude;

/** DX-078: el movimiento se lee con el nº y la caducidad de su lote. */
export const MOVEMENT_INCLUDE = {
  lot: { select: { lotNumber: true, expiresOn: true } },
} satisfies Prisma.InventoryMovementInclude;

export type PrismaInventoryItem = Prisma.InventoryItemGetPayload<{
  include: typeof ITEM_INCLUDE;
}>;
type PrismaInventoryMovement = Prisma.InventoryMovementGetPayload<{
  include: typeof MOVEMENT_INCLUDE;
}>;
type PrismaInventoryLot = Prisma.InventoryLotGetPayload<Record<string, never>>;
type PrismaInventorySupplier = Prisma.InventorySupplierGetPayload<
  Record<string, never>
>;

/** Un `DATE` de Postgres (medianoche UTC en Prisma) como `YYYY-MM-DD`. */
export function civilDateOf(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/** `YYYY-MM-DD` → el `Date` que Prisma escribe en una columna `DATE`. */
export function dateColumn(day: string): Date {
  return new Date(`${day}T00:00:00.000Z`);
}

const decimalOrNull = (value: Prisma.Decimal | null): number | null =>
  value === null ? null : value.toNumber();

export function mapToEntity(item: PrismaInventoryItem): InventoryItem {
  return {
    id: item.id,
    tenantId: item.tenantId,
    name: item.name,
    sku: item.sku,
    unit: item.unit,
    minStock: item.minStock.toNumber(),
    notes: item.notes,
    locationId: item.locationId,
    unitCost: decimalOrNull(item.unitCost),
    supplierId: item.supplierId,
    supplierName: item.supplier?.name ?? null,
    maxStock: decimalOrNull(item.maxStock),
    tracksLots: item.tracksLots,
    createdById: item.createdById,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  };
}

export function mapLotToEntity(lot: PrismaInventoryLot): InventoryLot {
  return {
    id: lot.id,
    itemId: lot.itemId,
    lotNumber: lot.lotNumber,
    expiresOn: civilDateOf(lot.expiresOn),
    unitCost: decimalOrNull(lot.unitCost),
    quantity: lot.quantity.toNumber(),
    createdAt: lot.createdAt,
  };
}

export function mapSupplierToEntity(
  supplier: PrismaInventorySupplier,
): InventorySupplier {
  return {
    id: supplier.id,
    name: supplier.name,
    contact: supplier.contact,
    notes: supplier.notes,
    createdById: supplier.createdById,
    createdAt: supplier.createdAt,
    updatedAt: supplier.updatedAt,
  };
}

// `quantity` is a Prisma `Decimal` at the DB layer; the API-facing entity
// exposes it as a plain `number` — same convention as
// `PrismaTreatmentPlanRepository.mapItemToEntity` for `price`.
export function mapMovementToEntity(
  movement: PrismaInventoryMovement,
): InventoryMovement {
  return {
    id: movement.id,
    tenantId: movement.tenantId,
    itemId: movement.itemId,
    type: movement.type,
    quantity: movement.quantity.toNumber(),
    reason: movement.reason,
    lotId: movement.lotId,
    lotNumber: movement.lot?.lotNumber ?? null,
    lotExpiresOn: movement.lot ? civilDateOf(movement.lot.expiresOn) : null,
    unitCost: decimalOrNull(movement.unitCost),
    occurredAt: movement.occurredAt,
    createdById: movement.createdById,
    createdAt: movement.createdAt,
  };
}

/**
 * Lecturas del inventario. Las escrituras, con su auditoría en la misma
 * transacción, están en `PrismaInventoryAuditedWritesRepository` (DX-360).
 */
@Injectable()
export class PrismaInventoryRepository implements InventoryRepository {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tenantContext: TenantContextService,
  ) {}

  async findItemById(id: string): Promise<InventoryItem | null> {
    const item = await this.prisma.runWithTenant(async (tx) => {
      return tx.inventoryItem.findFirst({
        where: { id, deletedAt: null },
        include: ITEM_INCLUDE,
      });
    });
    // DX-089: el stock es de una sede; un ítem de otra no permitida es 403
    // (no 404: existe). Leer, editar, borrar y moverlo pasan por aquí.
    if (item) this.tenantContext.assertLocationAllowed(item.locationId);
    return item ? mapToEntity(item) : null;
  }

  async listItems(
    params?: ListInventoryItemsRepoParams,
  ): Promise<InventoryItem[]> {
    return this.prisma.runWithTenant(async (tx) => {
      const items = await tx.inventoryItem.findMany({
        // El stock es físico: pertenece a una sede.
        where: {
          deletedAt: null,
          ...this.tenantContext.locationScope(),
          ...(params?.query
            ? {
                OR: [
                  {
                    name: {
                      contains: params.query,
                      mode: 'insensitive' as const,
                    },
                  },
                  {
                    sku: {
                      contains: params.query,
                      mode: 'insensitive' as const,
                    },
                  },
                ],
              }
            : {}),
        },
        // Orden estable: sin él, cortar por página podría repetir o
        // saltarse filas entre una llamada y la siguiente.
        orderBy: { name: 'asc' },
        include: ITEM_INCLUDE,
      });
      return items.map(mapToEntity);
    });
  }

  // listMovements NO filtra por sede: los movimientos ya cuelgan de un ítem,
  // que a su vez es de una sede — volver a filtrar sería redundante y podría
  // ocultar el historial del propio ítem que se está consultando.
  async listMovements(itemId: string): Promise<InventoryMovement[]> {
    return this.prisma.runWithTenant(async (tx) => {
      const movements = await tx.inventoryMovement.findMany({
        where: { itemId },
        orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }],
        include: MOVEMENT_INCLUDE,
      });
      return movements.map(mapMovementToEntity);
    });
  }

  /**
   * Aggregates in the DB via `groupBy(['type'])` instead of pulling every
   * movement row over the wire — one query regardless of how many movements
   * the item has. Summing `quantity` per `type` first and THEN applying
   * `signedQuantity` per group (rather than per row) is mathematically
   * equivalent because summation is linear, e.g.
   * `Σ signed(m) = Σ_type signed(type, Σ_{m.type=type} m.quantity)`.
   */
  async sumSignedQuantity(itemId: string): Promise<number> {
    return this.prisma.runWithTenant(async (tx) => {
      const groups = await tx.inventoryMovement.groupBy({
        by: ['type'],
        where: { itemId },
        _sum: { quantity: true },
      });
      return groups.reduce((total, group) => {
        const sum = group._sum.quantity?.toNumber() ?? 0;
        return total + signedQuantity(group.type, sum);
      }, 0);
    });
  }

  /**
   * Same `groupBy` aggregation as `sumSignedQuantity`, but grouped by
   * `[itemId, type]` across ALL items in one query — this is what lets
   * `ListInventoryItemsUseCase` compute stock for every item without an
   * N+1. An item with no movements never appears in any group and is
   * therefore simply absent from the returned map.
   */
  async sumSignedQuantityAll(): Promise<Record<string, number>> {
    return this.prisma.runWithTenant(async (tx) => {
      const groups = await tx.inventoryMovement.groupBy({
        by: ['itemId', 'type'],
        _sum: { quantity: true },
      });
      const totals: Record<string, number> = {};
      for (const group of groups) {
        const sum = group._sum.quantity?.toNumber() ?? 0;
        const delta = signedQuantity(group.type, sum);
        totals[group.itemId] = (totals[group.itemId] ?? 0) + delta;
      }
      return totals;
    });
  }

  // ---- DX-078 ----------------------------------------------------------

  async listLots(
    itemId: string,
    includeEmpty: boolean,
  ): Promise<InventoryLot[]> {
    return this.prisma.runWithTenant(async (tx) => {
      const lots = await tx.inventoryLot.findMany({
        where: { itemId, ...(includeEmpty ? {} : { quantity: { gt: 0 } }) },
        orderBy: [{ expiresOn: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
      });
      return lots.map(mapLotToEntity);
    });
  }

  /**
   * Una consulta para todos los insumos de la página: sus lotes con
   * existencias por caducidad, y el primero de cada uno.
   */
  async nextExpiryByItem(
    itemIds: readonly string[],
  ): Promise<Record<string, InventoryLot>> {
    if (itemIds.length === 0) return {};
    return this.prisma.runWithTenant(async (tx) => {
      const lots = await tx.inventoryLot.findMany({
        where: { itemId: { in: [...itemIds] }, quantity: { gt: 0 } },
        orderBy: [{ expiresOn: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
      });
      const first: Record<string, InventoryLot> = {};
      for (const lot of lots) {
        if (!first[lot.itemId]) first[lot.itemId] = mapLotToEntity(lot);
      }
      return first;
    });
  }

  async listLotsExpiringBy(until: string): Promise<ScopedLotRow[]> {
    return this.prisma.runWithTenant(async (tx) => {
      const lots = await tx.inventoryLot.findMany({
        where: {
          quantity: { gt: 0 },
          expiresOn: { lte: dateColumn(until) },
          item: {
            deletedAt: null,
            tracksLots: true,
            ...this.tenantContext.locationScope(),
          },
        },
        orderBy: [{ expiresOn: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
        include: {
          item: {
            select: { id: true, name: true, unit: true, locationId: true },
          },
        },
      });
      return lots.map((lot) => ({
        lotId: lot.id,
        lotNumber: lot.lotNumber,
        expiresOn: civilDateOf(lot.expiresOn),
        quantity: lot.quantity.toNumber(),
        itemId: lot.item.id,
        itemName: lot.item.name,
        unit: lot.item.unit,
        locationId: lot.item.locationId,
      }));
    });
  }

  async locationsInfo(
    ids: readonly string[],
  ): Promise<InventoryLocationInfo[]> {
    if (ids.length === 0) return [];
    return this.prisma.runWithTenant((tx) =>
      tx.location.findMany({
        where: { id: { in: [...ids] } },
        select: { id: true, name: true, currency: true, timeZone: true },
        orderBy: { name: 'asc' },
      }),
    );
  }

  /**
   * Insumos con lotes: una línea por lote con existencias (coste del lote o,
   * si no tiene, el de referencia). Insumos sin lotes: una línea con su stock
   * (Σ con signo de los movimientos, agregado en la BD) y el coste de
   * referencia. Dos consultas, sin N+1.
   */
  async valuationRows(): Promise<ValuationRow[]> {
    return this.prisma.runWithTenant(async (tx) => {
      const items = await tx.inventoryItem.findMany({
        where: { deletedAt: null, ...this.tenantContext.locationScope() },
        select: {
          id: true,
          locationId: true,
          unitCost: true,
          tracksLots: true,
          lots: {
            where: { quantity: { gt: 0 } },
            select: { quantity: true, unitCost: true },
          },
        },
      });
      const plainIds = items.filter((i) => !i.tracksLots).map((i) => i.id);
      const groups =
        plainIds.length === 0
          ? []
          : await tx.inventoryMovement.groupBy({
              by: ['itemId', 'type'],
              where: { itemId: { in: plainIds } },
              _sum: { quantity: true },
            });
      const stock = new Map<string, Prisma.Decimal>();
      for (const g of groups) {
        const sum = g._sum.quantity ?? new Prisma.Decimal(0);
        const signed = g.type === 'OUT' ? sum.neg() : sum;
        stock.set(
          g.itemId,
          (stock.get(g.itemId) ?? new Prisma.Decimal(0)).add(signed),
        );
      }
      const rows: ValuationRow[] = [];
      for (const item of items) {
        if (item.tracksLots) {
          for (const lot of item.lots) {
            rows.push({
              locationId: item.locationId,
              kind: 'LOT',
              quantity: lot.quantity,
              unitCost: lot.unitCost ?? item.unitCost,
            });
          }
        } else {
          rows.push({
            locationId: item.locationId,
            kind: 'ITEM',
            quantity: stock.get(item.id) ?? new Prisma.Decimal(0),
            unitCost: item.unitCost,
          });
        }
      }
      return rows;
    });
  }

  async listSuppliers(): Promise<InventorySupplier[]> {
    return this.prisma.runWithTenant(async (tx) => {
      const rows = await tx.inventorySupplier.findMany({
        where: { deletedAt: null },
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
      });
      return rows.map(mapSupplierToEntity);
    });
  }

  async findSupplierById(id: string): Promise<InventorySupplier | null> {
    return this.prisma.runWithTenant(async (tx) => {
      const row = await tx.inventorySupplier.findFirst({
        where: { id, deletedAt: null },
      });
      return row ? mapSupplierToEntity(row) : null;
    });
  }
}
