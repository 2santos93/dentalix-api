/** DX-078: un lote que caduca pronto o ya caducó, en «Caducan pronto». */
export interface ExpiringLot {
  lotId: string;
  lotNumber: string;
  /** `YYYY-MM-DD`. */
  expiresOn: string;
  /** Días civiles hasta la caducidad en la zona de la sede (negativo: caducado). */
  daysToExpiry: number;
  expired: boolean;
  quantity: number;
  itemId: string;
  itemName: string;
  unit: string;
  locationId: string;
  locationName: string;
}

export interface ExpiringLotsReport {
  days: number;
  items: ExpiringLot[];
  total: number;
}

/** DX-078: una línea de «Por pedir». `unitCost`/`estimatedCost` solo ADMIN. */
export interface ToOrderLine {
  itemId: string;
  name: string;
  sku: string | null;
  unit: string;
  locationId: string;
  locationName: string;
  stock: number;
  minStock: number;
  maxStock: number | null;
  suggestedQuantity: number;
  currency: string | null;
  unitCost: number | null;
  estimatedCost: number | null;
}

export interface ToOrderGroup {
  supplierId: string | null;
  supplierName: string | null;
  supplierContact: string | null;
  items: ToOrderLine[];
  /** Coste estimado por moneda (una sede, una moneda). Solo ADMIN. */
  estimatedTotals: { currency: string; amount: number }[];
}

export interface ToOrderReport {
  groups: ToOrderGroup[];
  totalItems: number;
}

/** DX-078: valoración del stock de una sede (solo ADMIN). */
export interface LocationValuation {
  locationId: string;
  locationName: string;
  currency: string | null;
  total: number;
  /** Lotes con existencias (insumos con lotes). */
  lotLines: number;
  /** Insumos sin lotes con existencias. */
  itemLines: number;
  /** Líneas con existencias sin coste (ni del lote ni de referencia). */
  uncostedLines: number;
}

export interface StockValuationReport {
  locations: LocationValuation[];
}
