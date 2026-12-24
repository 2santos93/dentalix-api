import { InventoryMovement } from './inventory-movement.entity';
import type { InventoryLot } from './inventory-lot.entity';
import type { StockStatus } from '../reorder';

/**
 * API-facing shape of an InventoryItem. Deliberately NOT the raw Prisma
 * model — same convention as TreatmentPlan/Sale. The bare CRUD operations
 * (`createItem`/`updateItem`/`listItems`/`findItemById` at the repository
 * boundary) return this shape, with no `stock`/`lowStock` attached — those
 * are computed by the use cases (`ListInventoryItemsUseCase`/
 * `GetInventoryItemUseCase`), never stored on the row.
 */
export interface InventoryItem {
  id: string;
  tenantId: string;
  name: string;
  sku: string | null;
  unit: string;
  minStock: number;
  notes: string | null;
  /** DX-078: sede del insumo (el stock es físico). */
  locationId: string;
  /** DX-078: coste unitario de referencia (moneda de la sede). Solo ADMIN. */
  unitCost: number | null;
  /** DX-078: proveedor habitual. */
  supplierId: string | null;
  supplierName: string | null;
  /** DX-078: stock máximo (para la cantidad sugerida de «Por pedir»). */
  maxStock: number | null;
  /** DX-078: si el insumo controla lotes con caducidad. */
  tracksLots: boolean;
  /** DX-579: si se vende en el mostrador, su precio y la moneda de este. */
  sellable: boolean;
  salePrice: number | null;
  salePriceCurrency: string | null;
  createdById: string | null;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * DX-044: el insumo leído con su stock materializado (columna
 * `inventory_items.stock` = Σ con signo de sus movimientos, ver
 * `signedQuantity`; la mantiene un trigger en la transacción del movimiento,
 * la app nunca la escribe). Lo devuelven las lecturas del repositorio; las
 * escrituras (alta, edición) devuelven `InventoryItem`, sin stock.
 */
export interface StockedInventoryItem extends InventoryItem {
  stock: number;
}

/**
 * Returned by `ListInventoryItemsUseCase` and as the base of
 * `InventoryItemDetail`. `lowStock` is `stock <= minStock`.
 */
export interface InventoryItemWithStock extends StockedInventoryItem {
  lowStock: boolean;
  /** DX-078: semáforo (sin stock / bajo mínimo / suficiente). */
  stockStatus: StockStatus;
  /** DX-078: el lote con existencias que caduca antes (columna «Caduca»). */
  nextExpiry: NextExpiry | null;
}

/** DX-078: el lote con existencias más próximo a caducar de un insumo. */
export interface NextExpiry {
  lotId: string;
  lotNumber: string;
  /** `YYYY-MM-DD`. */
  expiresOn: string;
  quantity: number;
}

/**
 * Returned by `GetInventoryItemUseCase` — item + computed stock/lowStock +
 * its full (immutable) movement history.
 */
export interface InventoryItemDetail extends InventoryItemWithStock {
  movements: InventoryMovement[];
  /** DX-078: lotes con existencias, por caducidad (vacío sin lotes). */
  lots: InventoryLot[];
}
