import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { INVENTORY_REPOSITORY } from '../../domain/ports/inventory-repository.port';
import type { InventoryRepository } from '../../domain/ports/inventory-repository.port';
import { InventoryItemDetail } from '../../domain/entities/inventory-item.entity';
import { stockStatus } from '../../domain/reorder';
import { nextExpiryOf } from './list-inventory-items.use-case';

@Injectable()
export class GetInventoryItemUseCase {
  constructor(
    @Inject(INVENTORY_REPOSITORY)
    private readonly repo: InventoryRepository,
  ) {}

  async execute(id: string): Promise<InventoryItemDetail> {
    const item = await this.repo.findItemById(id);
    if (!item) {
      // Same rationale as GetTreatmentPlanUseCase: a missing row and a row
      // that belongs to another tenant are indistinguishable here (RLS
      // makes cross-tenant rows invisible), so both surface as NotFound.
      throw new NotFoundException('Insumo no encontrado');
    }

    // DX-044: el stock es el materializado del ítem (sin agregar movimientos).
    const stock = item.stock;
    const [movements, lots] = await Promise.all([
      this.repo.listMovements(id),
      // DX-078: los lotes con existencias, por caducidad (el primero es la
      // próxima caducidad).
      item.tracksLots ? this.repo.listLots(id, false) : Promise.resolve([]),
    ]);

    return {
      ...item,
      stock,
      lowStock: stock <= item.minStock,
      stockStatus: stockStatus(stock, item.minStock),
      nextExpiry: nextExpiryOf(lots[0]),
      movements,
      lots,
    };
  }
}
