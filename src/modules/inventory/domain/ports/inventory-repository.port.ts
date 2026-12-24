import { InventoryMovementType } from '@prisma/client';
import type { StockedInventoryItem } from '../entities/inventory-item.entity';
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
  // DX-579
  sellable?: boolean;
  salePrice?: number | null;
  salePriceCurrency?: string | null;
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
  // DX-579
  sellable?: boolean;
  salePrice?: number | null;
  salePriceCurrency?: string | null;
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
  /** DX-044: solo los bajo mínimo (`stock <= minStock`), filtrado en la BD. */
  lowStockOnly?: boolean;
  /** DX-044: página en la BD; sin ella, todas las filas que casan. */
  page?: { skip: number; take: number };
}

/** DX-044: una página de insumos con su stock y el total que casa. */
export interface ListedInventoryItems {
  items: StockedInventoryItem[];
  total: number;
}

/**
 * Lecturas del inventario. Las escrituras, con su auditoría, van por
 * `InventoryAuditedWrites` (DX-360).
 */
export interface InventoryRepository {
  /** A single active (non-deleted) item with its materialized `stock`
   * (DX-044), or `null` if absent/soft-deleted/another tenant (RLS makes
   * those indistinguishable from "absent"). */
  findItemById(id: string): Promise<StockedInventoryItem | null>;

  /**
   * DX-044 (DB-009): insumos vivos del ámbito de sedes con su `stock`
   * materializado (columna `inventory_items.stock`, que mantiene el trigger
   * de los movimientos). El texto (`query`, nombre o SKU sin distinguir
   * mayúsculas), «bajo mínimo» (`lowStockOnly`: `stock <= minStock`) y la
   * página se resuelven en la BD; nunca lee `inventory_movements`. `total`
   * cuenta todo lo que casa con los filtros, no solo la página.
   */
  listItems(
    params?: ListInventoryItemsRepoParams,
  ): Promise<ListedInventoryItems>;

  /**
   * All movements for one item, ordered by `occurredAt` DESC (ties by id).
   * Sin tope a propósito (revisión DX-043): la lista tiene que cuadrar con el
   * stock, que suma todos los movimientos; acotarla exige paginar con aviso.
   */
  listMovements(itemId: string): Promise<InventoryMovement[]>;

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
