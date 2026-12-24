import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../../shared/prisma/prisma.service';
import { TenantContextService } from '../../../../shared/tenancy/tenant-context.service';
import {
  InventoryLocationInfo,
  InventoryRepository,
  ListedInventoryItems,
  ListInventoryItemsRepoParams,
  ScopedLotRow,
  ValuationRow,
} from '../../domain/ports/inventory-repository.port';
import type {
  InventoryItem,
  StockedInventoryItem,
} from '../../domain/entities/inventory-item.entity';
import { InventoryMovement } from '../../domain/entities/inventory-movement.entity';
import type { InventoryLot } from '../../domain/entities/inventory-lot.entity';
import type { InventorySupplier } from '../../domain/entities/inventory-supplier.entity';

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
    sellable: item.sellable,
    salePrice: decimalOrNull(item.salePrice),
    salePriceCurrency: item.salePriceCurrency,
    createdById: item.createdById,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  };
}

/** DX-044: el ítem con su stock materializado (lista, detalle y checks). */
export function mapToStockedEntity(
  item: PrismaInventoryItem,
): StockedInventoryItem {
  return { ...mapToEntity(item), stock: item.stock.toNumber() };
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

  async findItemById(id: string): Promise<StockedInventoryItem | null> {
    // DX-044 (DB-019): una sola sentencia, una ida y vuelta.
    const [item] = await this.prisma.readWithTenant((db) => [
      db.inventoryItem.findFirst({
        where: { id, deletedAt: null },
        include: ITEM_INCLUDE,
      }),
    ]);
    // DX-089: el stock es de una sede; un ítem de otra no permitida es 403
    // (no 404: existe). Leer, editar, borrar y moverlo pasan por aquí.
    if (item) this.tenantContext.assertLocationAllowed(item.locationId);
    return item ? mapToStockedEntity(item) : null;
  }

  /**
   * DX-044 (DB-009): el stock es la columna materializada (trigger de
   * sentencia de los movimientos), así que el filtro «bajo mínimo»
   * (`stock <= minStock`, la regla de `isBelowMinimum`) y la paginación van
   * en la BD y NUNCA se lee inventory_movements. Página y total en el mismo
   * lote y la misma foto (`RepeatableRead`), en una ida y vuelta.
   */
  async listItems(
    params: ListInventoryItemsRepoParams = {},
  ): Promise<ListedInventoryItems> {
    const where: Prisma.InventoryItemWhereInput = {
      deletedAt: null,
      // El stock es físico: pertenece a una sede.
      ...this.tenantContext.locationScope(),
      ...(params.query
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
      ...(params.lowStockOnly
        ? { stock: { lte: this.prisma.inventoryItem.fields.minStock } }
        : {}),
    };
    const [rows, total] = await this.prisma.readWithTenant(
      (db) => [
        db.inventoryItem.findMany({
          where,
          // Orden estable: sin él, cortar por página podría repetir o
          // saltarse filas entre una llamada y la siguiente.
          orderBy: [{ name: 'asc' }, { id: 'asc' }],
          include: ITEM_INCLUDE,
          ...(params.page
            ? { skip: params.page.skip, take: params.page.take }
            : {}),
        }),
        db.inventoryItem.count({ where }),
      ],
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
    return { items: rows.map(mapToStockedEntity), total };
  }

  // listMovements NO filtra por sede: los movimientos ya cuelgan de un ítem,
  // que a su vez es de una sede — volver a filtrar sería redundante y podría
  // ocultar el historial del propio ítem que se está consultando.
  async listMovements(itemId: string): Promise<InventoryMovement[]> {
    const [movements] = await this.prisma.readWithTenant((db) => [
      db.inventoryMovement.findMany({
        where: { itemId },
        orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }],
        include: MOVEMENT_INCLUDE,
      }),
    ]);
    return movements.map(mapMovementToEntity);
  }

  // ---- DX-078 ----------------------------------------------------------

  // DX-044 (DB-019): todas las lecturas de aquí abajo son de una sentencia:
  // `readWithTenant`, una ida y vuelta con la misma RLS.

  async listLots(
    itemId: string,
    includeEmpty: boolean,
  ): Promise<InventoryLot[]> {
    const [lots] = await this.prisma.readWithTenant((db) => [
      db.inventoryLot.findMany({
        where: { itemId, ...(includeEmpty ? {} : { quantity: { gt: 0 } }) },
        orderBy: [{ expiresOn: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
      }),
    ]);
    return lots.map(mapLotToEntity);
  }

  /**
   * Una consulta para todos los insumos de la página: sus lotes con
   * existencias por caducidad, y el primero de cada uno.
   */
  async nextExpiryByItem(
    itemIds: readonly string[],
  ): Promise<Record<string, InventoryLot>> {
    if (itemIds.length === 0) return {};
    const [lots] = await this.prisma.readWithTenant((db) => [
      db.inventoryLot.findMany({
        where: { itemId: { in: [...itemIds] }, quantity: { gt: 0 } },
        orderBy: [{ expiresOn: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
      }),
    ]);
    const first: Record<string, InventoryLot> = {};
    for (const lot of lots) {
      if (!first[lot.itemId]) first[lot.itemId] = mapLotToEntity(lot);
    }
    return first;
  }

  async listLotsExpiringBy(until: string): Promise<ScopedLotRow[]> {
    const [lots] = await this.prisma.readWithTenant((db) => [
      db.inventoryLot.findMany({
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
      }),
    ]);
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
  }

  async locationsInfo(
    ids: readonly string[],
  ): Promise<InventoryLocationInfo[]> {
    if (ids.length === 0) return [];
    const [rows] = await this.prisma.readWithTenant((db) => [
      db.location.findMany({
        where: { id: { in: [...ids] } },
        select: { id: true, name: true, currency: true, timeZone: true },
        orderBy: { name: 'asc' },
      }),
    ]);
    return rows;
  }

  /**
   * Insumos con lotes: una línea por lote con existencias (coste del lote o,
   * si no tiene, el de referencia). Insumos sin lotes: una línea con su stock
   * materializado (DX-044) y el coste de referencia. Una lectura, sin
   * agregar movimientos.
   */
  async valuationRows(): Promise<ValuationRow[]> {
    const [items] = await this.prisma.readWithTenant((db) => [
      db.inventoryItem.findMany({
        where: { deletedAt: null, ...this.tenantContext.locationScope() },
        select: {
          id: true,
          locationId: true,
          unitCost: true,
          tracksLots: true,
          stock: true,
          lots: {
            where: { quantity: { gt: 0 } },
            select: { quantity: true, unitCost: true },
          },
        },
      }),
    ]);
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
          quantity: item.stock,
          unitCost: item.unitCost,
        });
      }
    }
    return rows;
  }

  async listSuppliers(): Promise<InventorySupplier[]> {
    const [rows] = await this.prisma.readWithTenant((db) => [
      db.inventorySupplier.findMany({
        where: { deletedAt: null },
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
      }),
    ]);
    return rows.map(mapSupplierToEntity);
  }

  async findSupplierById(id: string): Promise<InventorySupplier | null> {
    const [row] = await this.prisma.readWithTenant((db) => [
      db.inventorySupplier.findFirst({ where: { id, deletedAt: null } }),
    ]);
    return row ? mapSupplierToEntity(row) : null;
  }
}
