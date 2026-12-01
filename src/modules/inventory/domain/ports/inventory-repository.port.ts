import { InventoryMovementType } from '@prisma/client';
import { InventoryItem } from '../entities/inventory-item.entity';
import { InventoryMovement } from '../entities/inventory-movement.entity';
import type { InventoryLot } from '../entities/inventory-lot.entity';
import type { InventorySupplier } from '../entities/inventory-supplier.entity';
import type { Prisma } from '@prisma/client';

// NOTE: deliberately NO `tenantId`/`id` field — the tenant comes from the
// guarded request context (never the client), same convention as
// CreateTreatmentPlanRepoInput/CreateSaleRepoInput. `minStock` is REQUIRED
// here (the use case resolves the "omitted → default 0" fallback BEFORE
// calling the repository), so by the time this input reaches the repo the
// value is always resolved.
export interface CreateInventoryItemRepoInput {
  name: string;
  sku?: string;
  unit: string;
  minStock: number;
  notes?: string;
  // DX-078
  unitCost?: number | null;
  supplierId?: string | null;
  maxStock?: number | null;
  tracksLots?: boolean;
  createdById?: string;
}

export interface UpdateInventoryItemRepoInput {
  name?: string;
  sku?: string | null;
  unit?: string;
  minStock?: number;
  notes?: string | null;
  // DX-078
  unitCost?: number | null;
  supplierId?: string | null;
  maxStock?: number | null;
  tracksLots?: boolean;
}

// NOTE: deliberately NO `tenantId`/`id`/`occurredAt` field — tenant from
// context, `occurredAt` always defaults to `now()` at the schema level (v1
// has no "backdated movement" use case).
export interface CreateInventoryMovementRepoInput {
  itemId: string;
  type: InventoryMovementType;
  quantity: number;
  reason?: string;
  // DX-078 (las reglas de forma ya las comprobó el caso de uso):
  /** Lote elegido (salida o ajuste de un insumo con lotes). */
  lotId?: string;
  /** Entrada de un insumo con lotes: nº de lote y caducidad `YYYY-MM-DD`. */
  lotNumber?: string;
  expiresOn?: string;
  /** Coste unitario de una entrada (solo IN). */
  unitCost?: number;
  createdById?: string;
}

/** DX-078: datos de proveedor (alta). */
export interface CreateInventorySupplierRepoInput {
  name: string;
  contact?: string;
  notes?: string;
}

export interface UpdateInventorySupplierRepoInput {
  name?: string;
  contact?: string | null;
  notes?: string | null;
}

/** DX-078: un lote con existencias en el ámbito de sedes, para «Caducan pronto». */
export interface ScopedLotRow {
  lotId: string;
  lotNumber: string;
  expiresOn: string;
  quantity: number;
  itemId: string;
  itemName: string;
  unit: string;
  locationId: string;
}

/** DX-078: sede (nombre, moneda y zona) para los informes. */
export interface InventoryLocationInfo {
  id: string;
  name: string;
  currency: string | null;
  timeZone: string | null;
}

/** DX-078: línea de la valoración, por sede (ver `valueStock`). */
export interface ValuationRow {
  locationId: string;
  kind: 'LOT' | 'ITEM';
  quantity: Prisma.Decimal;
  unitCost: Prisma.Decimal | null;
}

export const INVENTORY_REPOSITORY = Symbol('INVENTORY_REPOSITORY');

export interface ListInventoryItemsRepoParams {
  /** Texto libre: nombre o SKU, sin distinguir mayúsculas. */
  query?: string;
}

/**
 * Lecturas del inventario. Las escrituras, con su auditoría, van por
 * `InventoryAuditedWrites` (DX-360).
 */
export interface InventoryRepository {
  /** A single active (non-deleted) item, or `null` if absent/soft-deleted/
   * another tenant (RLS makes those indistinguishable from "absent"). */
  findItemById(id: string): Promise<InventoryItem | null>;

  /** Active items only (`deletedAt: null`), no `stock`/`lowStock` attached —
   * computing those (and any `lowStockOnly` filter/pagination over them) is
   * `ListInventoryItemsUseCase`'s job, using `sumSignedQuantityAll` to avoid
   * an N+1. `params.query`, when present, is a case-insensitive match on
   * name OR sku — text filtering IS the repo's job (unlike stock, it needs
   * no cross-item aggregation, so there is no reason to pull every row and
   * filter in memory). Omitting `params` preserves today's behaviour. */
  listItems(params?: ListInventoryItemsRepoParams): Promise<InventoryItem[]>;

  /**
   * All movements for one item, ordered by `occurredAt` DESC (ties by id).
   * Sin tope a propósito (revisión DX-043): la lista tiene que cuadrar con el
   * stock, que suma todos los movimientos; acotarla exige paginar con aviso.
   */
  listMovements(itemId: string): Promise<InventoryMovement[]>;

  /**
   * Current stock for ONE item = Σ signed(movement) — see `signedQuantity`
   * in `../stock-signing`. Returns `0` for an item with no movements.
   */
  sumSignedQuantity(itemId: string): Promise<number>;

  /**
   * Current stock for ALL items in a single aggregation query, keyed by
   * `itemId` — this is what lets `ListInventoryItemsUseCase` compute
   * stock/lowStock for every item without an N+1 (one query for the items,
   * one query for every item's stock, regardless of how many items there
   * are). An item with no movements is simply absent from the map; callers
   * default the lookup to `0`.
   */
  sumSignedQuantityAll(): Promise<Record<string, number>>;

  // ---- DX-078 ----------------------------------------------------------

  /** Lotes de un insumo por caducidad; con `includeEmpty`, también los agotados. */
  listLots(itemId: string, includeEmpty: boolean): Promise<InventoryLot[]>;

  /** El lote con existencias que caduca antes de cada insumo dado. */
  nextExpiryByItem(
    itemIds: readonly string[],
  ): Promise<Record<string, InventoryLot>>;

  /**
   * Lotes con existencias de insumos vivos del ámbito de sedes con caducidad
   * `<= until` (`YYYY-MM-DD`), por caducidad.
   */
  listLotsExpiringBy(until: string): Promise<ScopedLotRow[]>;

  /** Nombre, moneda y zona de las sedes dadas (de esta clínica). */
  locationsInfo(ids: readonly string[]): Promise<InventoryLocationInfo[]>;

  /** Líneas de la valoración del ámbito de sedes (lotes y sin lotes). */
  valuationRows(): Promise<ValuationRow[]>;

  /** Proveedores vivos por nombre. */
  listSuppliers(): Promise<InventorySupplier[]>;

  /** Un proveedor vivo o `null`. */
  findSupplierById(id: string): Promise<InventorySupplier | null>;
}
