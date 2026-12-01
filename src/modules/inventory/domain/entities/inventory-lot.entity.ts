/**
 * DX-078: lote de un insumo con caducidad. `quantity` es la suma con signo de
 * sus movimientos (la mantiene la BD en la transacción de cada movimiento) y
 * nunca es negativa. `unitCost` (moneda de la sede) solo lo ve el ADMIN.
 */
export interface InventoryLot {
  id: string;
  itemId: string;
  lotNumber: string;
  /** Día civil de caducidad, `YYYY-MM-DD`. */
  expiresOn: string;
  unitCost: number | null;
  quantity: number;
  createdAt: Date;
}
