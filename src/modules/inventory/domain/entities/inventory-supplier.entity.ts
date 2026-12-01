/** DX-078: proveedor de insumos de la clínica (no de una sede). */
export interface InventorySupplier {
  id: string;
  name: string;
  contact: string | null;
  notes: string | null;
  createdById: string | null;
  createdAt: Date;
  updatedAt: Date;
}
