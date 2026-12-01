import { Inject, Injectable } from '@nestjs/common';
import { INVENTORY_REPOSITORY } from '../../domain/ports/inventory-repository.port';
import type { InventoryRepository } from '../../domain/ports/inventory-repository.port';
import {
  InventoryItemWithStock,
  NextExpiry,
} from '../../domain/entities/inventory-item.entity';
import type { InventoryLot } from '../../domain/entities/inventory-lot.entity';
import { stockStatus } from '../../domain/reorder';

const DEFAULT_PAGE = 1;
const DEFAULT_PAGE_SIZE = 20;
const MAX_PAGE_SIZE = 100;

export interface ListInventoryItemsInput {
  query?: string;
  page?: number;
  pageSize?: number;
  lowStockOnly?: boolean;
}

export interface ListInventoryItemsOutput {
  items: InventoryItemWithStock[];
  total: number;
  page: number;
  pageSize: number;
}

// Same normalization as `ListPatientsUseCase` (list-patients.use-case.ts):
// page < 1 (or non-finite/omitted) -> 1; pageSize < 1 (or non-finite/
// omitted) -> the default, capped at MAX_PAGE_SIZE.
function normalizePage(page?: number): number {
  if (page === undefined || !Number.isFinite(page) || page < 1) {
    return DEFAULT_PAGE;
  }
  return Math.floor(page);
}

function normalizePageSize(pageSize?: number): number {
  if (pageSize === undefined || !Number.isFinite(pageSize) || pageSize < 1) {
    return DEFAULT_PAGE_SIZE;
  }
  return Math.min(Math.floor(pageSize), MAX_PAGE_SIZE);
}

/** DX-078: la columna «Caduca» de un lote (o `null` sin lotes con stock). */
export function nextExpiryOf(lot: InventoryLot | undefined): NextExpiry | null {
  return lot
    ? {
        lotId: lot.id,
        lotNumber: lot.lotNumber,
        expiresOn: lot.expiresOn,
        quantity: lot.quantity,
      }
    : null;
}

@Injectable()
export class ListInventoryItemsUseCase {
  constructor(
    @Inject(INVENTORY_REPOSITORY)
    private readonly repo: InventoryRepository,
  ) {}

  /**
   * DX-044 (DB-009): el repositorio filtra (texto y «bajo mínimo»), cuenta y
   * pagina en la BD sobre el stock materializado: dos lecturas en total
   * (página + conteo en un lote, y la próxima caducidad de la página), sin
   * importar cuántos insumos o movimientos haya, y ninguna lee
   * inventory_movements. `lowStock` y el semáforo se derivan aquí del mismo
   * `stock` que filtró la BD (`stock <= minStock`, `isBelowMinimum`).
   */
  async execute(
    input: ListInventoryItemsInput = {},
  ): Promise<ListInventoryItemsOutput> {
    const page = normalizePage(input.page);
    const pageSize = normalizePageSize(input.pageSize);

    const { items, total } = await this.repo.listItems({
      query: input.query,
      lowStockOnly: input.lowStockOnly === true,
      page: { skip: (page - 1) * pageSize, take: pageSize },
    });

    const pageSlice = items.map((item) => ({
      ...item,
      lowStock: item.stock <= item.minStock,
      stockStatus: stockStatus(item.stock, item.minStock),
    }));

    // DX-078: la próxima caducidad, solo de la página y en UNA consulta.
    const nextByItem = await this.repo.nextExpiryByItem(
      pageSlice.filter((item) => item.tracksLots).map((item) => item.id),
    );
    const pageItems: InventoryItemWithStock[] = pageSlice.map((item) => ({
      ...item,
      nextExpiry: nextExpiryOf(nextByItem[item.id]),
    }));

    return { items: pageItems, total, page, pageSize };
  }
}
