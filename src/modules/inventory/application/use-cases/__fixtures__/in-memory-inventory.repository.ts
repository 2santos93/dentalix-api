import { InventoryMovementType } from '@prisma/client';
import type {
  InventoryItem,
  StockedInventoryItem,
} from '../../../domain/entities/inventory-item.entity';
import { InventoryMovement } from '../../../domain/entities/inventory-movement.entity';
import type { InventoryLot } from '../../../domain/entities/inventory-lot.entity';
import type { InventorySupplier } from '../../../domain/entities/inventory-supplier.entity';
import {
  CreateInventoryItemRepoInput,
  CreateInventoryMovementRepoInput,
  CreateInventorySupplierRepoInput,
  InventoryLocationInfo,
  InventoryRepository,
  ListedInventoryItems,
  ListInventoryItemsRepoParams,
  ScopedLotRow,
  UpdateInventoryItemRepoInput,
  UpdateInventorySupplierRepoInput,
  ValuationRow,
} from '../../../domain/ports/inventory-repository.port';
import type { InventoryAuditedWrites } from '../../../domain/ports/inventory-audited-writes.port';
import type { AuditRequestContext } from '../../../../audit/domain/audit-request-context';
import { signedQuantity } from '../../../domain/stock-signing';

// `InventoryItem` (the API-facing entity) deliberately has no `deletedAt`
// field — same convention as TreatmentPlan/Sale. The fake still has to
// honour "non-deleted only" like the real Prisma repo, so it tracks
// `deletedAt` on the stored row and strips it via `toItemEntity` (mirrors
// `mapToEntity` in prisma-inventory.repository.ts). Movements have no
// `deletedAt` at all (immutable), matching the real schema.
type StoredItem = InventoryItem & { deletedAt: Date | null };

let seq = 0;
const NOW = new Date('2026-01-01T00:00:00.000Z');

/**
 * Real in-memory fake for `InventoryRepository` — implements ACTUAL
 * filtering + aggregation logic (not a canned stub), so use-case specs built
 * on it genuinely exercise `deletedAt:null` filtering AND the signed-sum
 * stock computation via `signedQuantity` (the same helper the Prisma repo
 * uses), proving the two aggregation paths can't drift apart. Mirrors
 * `PrismaInventoryRepository`'s semantics.
 */
export class InMemoryInventoryRepository
  implements InventoryRepository, InventoryAuditedWrites
{
  private readonly items: StoredItem[] = [];
  private readonly movements: InventoryMovement[] = [];
  // DX-078
  readonly lots: InventoryLot[] = [];
  readonly suppliers: InventorySupplier[] = [];
  readonly locations: InventoryLocationInfo[] = [
    {
      id: 'loc-1',
      name: 'Sede Principal',
      currency: 'USD',
      timeZone: 'America/Caracas',
    },
  ];
  /** Filas de valoración que devuelve `valuationRows` (las fija el spec). */
  valuation: ValuationRow[] = [];

  /** Test spy: the `params` the use case last passed to `listItems`, so a
   * spec can assert the text filter reached the repo (that's where
   * filtering is supposed to happen — see the port's docs). */
  lastListItemsParams: ListInventoryItemsRepoParams | undefined;

  /** Test helper: seed an item row directly, bypassing use-case validation. */
  seedItem(overrides: Partial<StoredItem> = {}): InventoryItem {
    const row: StoredItem = {
      id: overrides.id ?? `item-seed-${++seq}`,
      tenantId: overrides.tenantId ?? 't1',
      name: overrides.name ?? 'Seed item',
      sku: overrides.sku ?? null,
      unit: overrides.unit ?? 'unidad',
      minStock: overrides.minStock ?? 0,
      notes: overrides.notes ?? null,
      locationId: overrides.locationId ?? 'loc-1',
      unitCost: overrides.unitCost ?? null,
      supplierId: overrides.supplierId ?? null,
      supplierName: overrides.supplierName ?? null,
      maxStock: overrides.maxStock ?? null,
      tracksLots: overrides.tracksLots ?? false,
      sellable: overrides.sellable ?? false,
      salePrice: overrides.salePrice ?? null,
      salePriceCurrency: overrides.salePriceCurrency ?? null,
      createdById: overrides.createdById ?? null,
      createdAt: overrides.createdAt ?? NOW,
      updatedAt: overrides.updatedAt ?? NOW,
      deletedAt: overrides.deletedAt ?? null,
    };
    this.items.push(row);
    return this.toItemEntity(row);
  }

  /** Test helper: seed a movement row directly, bypassing use-case
   * validation — lets specs set up a stock history without going through
   * `RecordInventoryMovementUseCase`. */
  seedMovement(overrides: Partial<InventoryMovement> = {}): InventoryMovement {
    const row: InventoryMovement = {
      id: overrides.id ?? `movement-seed-${++seq}`,
      tenantId: overrides.tenantId ?? 't1',
      itemId: overrides.itemId ?? 'item-seed-1',
      type: overrides.type ?? InventoryMovementType.IN,
      quantity: overrides.quantity ?? 1,
      reason: overrides.reason ?? null,
      lotId: overrides.lotId ?? null,
      lotNumber: overrides.lotNumber ?? null,
      lotExpiresOn: overrides.lotExpiresOn ?? null,
      unitCost: overrides.unitCost ?? null,
      occurredAt: overrides.occurredAt ?? NOW,
      createdById: overrides.createdById ?? null,
      createdAt: overrides.createdAt ?? NOW,
    };
    this.movements.push(row);
    return row;
  }

  // Explicit field-by-field mapping (mirrors `mapToEntity` in the Prisma
  // repo) rather than destructuring off `deletedAt`, so it stays obviously
  // in sync with the entity shape.
  private toItemEntity(row: StoredItem): InventoryItem {
    return {
      id: row.id,
      tenantId: row.tenantId,
      name: row.name,
      sku: row.sku,
      unit: row.unit,
      minStock: row.minStock,
      notes: row.notes,
      locationId: row.locationId,
      unitCost: row.unitCost,
      supplierId: row.supplierId,
      supplierName: row.supplierName,
      maxStock: row.maxStock,
      tracksLots: row.tracksLots,
      sellable: row.sellable,
      salePrice: row.salePrice,
      salePriceCurrency: row.salePriceCurrency,
      createdById: row.createdById,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  /** Con `audit` (camino del caso de uso, DX-360) el autor es su actor. */
  createItem(
    input: CreateInventoryItemRepoInput,
    audit?: AuditRequestContext,
  ): Promise<InventoryItem> {
    const row: StoredItem = {
      id: `item-${++seq}`,
      tenantId: 't1',
      name: input.name,
      sku: input.sku ?? null,
      unit: input.unit,
      minStock: input.minStock,
      notes: input.notes ?? null,
      locationId: 'loc-1',
      unitCost: input.unitCost ?? null,
      supplierId: input.supplierId ?? null,
      supplierName: null,
      maxStock: input.maxStock ?? null,
      tracksLots: input.tracksLots ?? false,
      sellable: input.sellable ?? false,
      salePrice: input.salePrice ?? null,
      salePriceCurrency: input.salePriceCurrency ?? null,
      createdById: audit?.actor.userId ?? input.createdById ?? null,
      createdAt: NOW,
      updatedAt: NOW,
      deletedAt: null,
    };
    this.items.push(row);
    return Promise.resolve(this.toItemEntity(row));
  }

  /** DX-044: el stock que la BD materializa (Σ con signo de los movimientos). */
  private stockOf(itemId: string): number {
    return this.movements
      .filter((m) => m.itemId === itemId)
      .reduce((sum, m) => sum + signedQuantity(m.type, m.quantity), 0);
  }

  private toStocked(row: StoredItem): StockedInventoryItem {
    return { ...this.toItemEntity(row), stock: this.stockOf(row.id) };
  }

  findItemById(id: string): Promise<StockedInventoryItem | null> {
    const row = this.items.find((i) => i.id === id && i.deletedAt === null);
    return Promise.resolve(row ? this.toStocked(row) : null);
  }

  /** Como el de Prisma: texto, «bajo mínimo» y página sobre el stock. */
  listItems(
    params: ListInventoryItemsRepoParams = {},
  ): Promise<ListedInventoryItems> {
    this.lastListItemsParams = params;
    const query = params.query?.toLowerCase();
    const rows = this.items
      .filter((i) => i.deletedAt === null)
      .filter(
        (i) =>
          !query ||
          i.name.toLowerCase().includes(query) ||
          (i.sku?.toLowerCase().includes(query) ?? false),
      )
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((i) => this.toStocked(i))
      .filter((i) => !params.lowStockOnly || i.stock <= i.minStock);
    const items = params.page
      ? rows.slice(params.page.skip, params.page.skip + params.page.take)
      : rows;
    return Promise.resolve({ items, total: rows.length });
  }

  updateItem(
    id: string,
    patch: UpdateInventoryItemRepoInput,
  ): Promise<InventoryItem> {
    const row = this.items.find((i) => i.id === id && i.deletedAt === null);
    if (!row) {
      return Promise.reject(
        new Error(`InMemoryInventoryRepository.updateItem: not found ${id}`),
      );
    }
    const definedPatch = Object.fromEntries(
      Object.entries(patch).filter(([, value]) => value !== undefined),
    );
    Object.assign(row, definedPatch, { updatedAt: NOW });
    return Promise.resolve(this.toItemEntity(row));
  }

  softDeleteItem(id: string): Promise<void> {
    const row = this.items.find((i) => i.id === id && i.deletedAt === null);
    if (!row) {
      return Promise.reject(
        new Error(
          `InMemoryInventoryRepository.softDeleteItem: not found ${id}`,
        ),
      );
    }
    row.deletedAt = NOW;
    return Promise.resolve();
  }

  /** Test spy: la última entrada que llegó a `createMovement`. */
  lastMovementInput: CreateInventoryMovementRepoInput | undefined;

  /**
   * Sin lotes ni FEFO: el reparto por lotes vive en la transacción del
   * repositorio de Prisma (con las filas bloqueadas) y se prueba en la int.
   */
  createMovement(
    input: CreateInventoryMovementRepoInput,
    audit?: AuditRequestContext,
  ): Promise<InventoryMovement[]> {
    this.lastMovementInput = input;
    const row: InventoryMovement = {
      id: `movement-${++seq}`,
      tenantId: 't1',
      itemId: input.itemId,
      type: input.type,
      quantity: input.quantity,
      reason: input.reason ?? null,
      lotId: input.lotId ?? null,
      lotNumber: input.lotNumber ?? null,
      lotExpiresOn: input.expiresOn ?? null,
      unitCost: input.unitCost ?? null,
      occurredAt: NOW,
      createdById: audit?.actor.userId ?? input.createdById ?? null,
      createdAt: NOW,
    };
    this.movements.push(row);
    return Promise.resolve([row]);
  }

  listMovements(itemId: string): Promise<InventoryMovement[]> {
    const rows = this.movements
      .filter((m) => m.itemId === itemId)
      .sort((a, b) => b.occurredAt.getTime() - a.occurredAt.getTime());
    return Promise.resolve(rows);
  }

  // REAL signed-sum aggregation (not a canned number) — calls the exact same
  // `signedQuantity` helper the Prisma repo's `groupBy` path uses, so a spec
  // that drives stock through this fake genuinely exercises the sign
  // convention rather than a stand-in.
  /** Test helper: el stock del ítem (Σ con signo de sus movimientos). */
  sumSignedQuantity(itemId: string): Promise<number> {
    return Promise.resolve(this.stockOf(itemId));
  }

  listLots(itemId: string, includeEmpty: boolean): Promise<InventoryLot[]> {
    return Promise.resolve(
      this.lots
        .filter((l) => l.itemId === itemId && (includeEmpty || l.quantity > 0))
        .sort((a, b) => a.expiresOn.localeCompare(b.expiresOn)),
    );
  }

  async nextExpiryByItem(
    itemIds: readonly string[],
  ): Promise<Record<string, InventoryLot>> {
    const out: Record<string, InventoryLot> = {};
    for (const id of itemIds) {
      const [first] = await this.listLots(id, false);
      if (first) out[id] = first;
    }
    return out;
  }

  listLotsExpiringBy(until: string): Promise<ScopedLotRow[]> {
    const rows: ScopedLotRow[] = [];
    for (const lot of this.lots) {
      const item = this.items.find((i) => i.id === lot.itemId);
      if (!item || item.deletedAt || lot.quantity <= 0 || lot.expiresOn > until)
        continue;
      rows.push({
        lotId: lot.id,
        lotNumber: lot.lotNumber,
        expiresOn: lot.expiresOn,
        quantity: lot.quantity,
        itemId: item.id,
        itemName: item.name,
        unit: item.unit,
        locationId: item.locationId,
      });
    }
    return Promise.resolve(
      rows.sort((a, b) => a.expiresOn.localeCompare(b.expiresOn)),
    );
  }

  locationsInfo(ids: readonly string[]): Promise<InventoryLocationInfo[]> {
    return Promise.resolve(this.locations.filter((l) => ids.includes(l.id)));
  }

  valuationRows(): Promise<ValuationRow[]> {
    return Promise.resolve(this.valuation);
  }

  listSuppliers(): Promise<InventorySupplier[]> {
    return Promise.resolve(
      [...this.suppliers].sort((a, b) => a.name.localeCompare(b.name)),
    );
  }

  findSupplierById(id: string): Promise<InventorySupplier | null> {
    return Promise.resolve(this.suppliers.find((s) => s.id === id) ?? null);
  }

  createSupplier(
    input: CreateInventorySupplierRepoInput,
    audit: AuditRequestContext,
  ): Promise<InventorySupplier> {
    const row: InventorySupplier = {
      id: `supplier-${++seq}`,
      name: input.name,
      contact: input.contact ?? null,
      notes: input.notes ?? null,
      createdById: audit.actor.userId,
      createdAt: NOW,
      updatedAt: NOW,
    };
    this.suppliers.push(row);
    return Promise.resolve(row);
  }

  updateSupplier(
    id: string,
    patch: UpdateInventorySupplierRepoInput,
  ): Promise<InventorySupplier> {
    const row = this.suppliers.find((s) => s.id === id);
    if (!row) return Promise.reject(new Error(`supplier not found ${id}`));
    Object.assign(
      row,
      Object.fromEntries(
        Object.entries(patch).filter(([, value]) => value !== undefined),
      ),
    );
    return Promise.resolve(row);
  }

  softDeleteSupplier(id: string): Promise<void> {
    const index = this.suppliers.findIndex((s) => s.id === id);
    if (index >= 0) this.suppliers.splice(index, 1);
    return Promise.resolve();
  }
}
