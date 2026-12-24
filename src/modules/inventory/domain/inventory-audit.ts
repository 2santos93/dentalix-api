import type { ConfigSnapshot } from '../../audit/domain/config-audit';

/** Columnas de un artículo que entran en su foto de auditoría. */
export interface InventoryItemAuditRow {
  name: string;
  sku: string | null;
  unit: string;
  minStock: number;
  notes: string | null;
  // DX-078
  unitCost: number | null;
  supplierId: string | null;
  maxStock: number | null;
  tracksLots: boolean;
  // DX-579
  sellable: boolean;
  salePrice: number | null;
  salePriceCurrency: string | null;
}

/**
 * DX-360: las notas de un artículo y el motivo de un movimiento son texto
 * libre: solo figuran por su nombre de campo (`changedFields`).
 */
export const INVENTORY_ITEM_HIDDEN_FIELDS = ['notes'] as const;

export function inventoryItemSnapshot(
  item: InventoryItemAuditRow,
): ConfigSnapshot {
  return {
    name: item.name,
    sku: item.sku,
    unit: item.unit,
    minStock: item.minStock,
    notes: item.notes,
    unitCost: item.unitCost,
    supplierId: item.supplierId,
    maxStock: item.maxStock,
    tracksLots: item.tracksLots,
    sellable: item.sellable,
    salePrice: item.salePrice,
    salePriceCurrency: item.salePriceCurrency,
  };
}

/** DX-078: columnas de un proveedor en su foto de auditoría. */
export interface InventorySupplierAuditRow {
  name: string;
  contact: string | null;
  notes: string | null;
}

/** El contacto y las notas son texto libre: solo por nombre de campo. */
export const INVENTORY_SUPPLIER_HIDDEN_FIELDS = ['contact', 'notes'] as const;

export function inventorySupplierSnapshot(
  supplier: InventorySupplierAuditRow,
): ConfigSnapshot {
  return {
    name: supplier.name,
    contact: supplier.contact,
    notes: supplier.notes,
  };
}
