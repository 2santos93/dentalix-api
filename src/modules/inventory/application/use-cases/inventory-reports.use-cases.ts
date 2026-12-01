import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  CURRENCY_DIGITS_CATALOG,
  type CurrencyDigitsCatalog,
  type CurrencyDigitsTable,
} from '../../../../shared/money/currency-digits';
import type { RoundingDigits } from '../../../../shared/money/line-rounding';
import { stockLineValue } from '../../../../shared/money/stock-value';
import { requireLocationTimeZone } from '../../../../shared/locations/location-time-zone';
import { addCivilDays, civilDateIn } from '../../../../shared/time/civil-day';
import { INVENTORY_REPOSITORY } from '../../domain/ports/inventory-repository.port';
import type {
  InventoryLocationInfo,
  InventoryRepository,
} from '../../domain/ports/inventory-repository.port';
import type { InventoryLot } from '../../domain/entities/inventory-lot.entity';
import type {
  ExpiringLotsReport,
  StockValuationReport,
  ToOrderGroup,
  ToOrderLine,
  ToOrderReport,
} from '../../domain/inventory-reports';
import { isBelowMinimum, suggestedOrderQuantity } from '../../domain/reorder';
import { valueStock } from '../../domain/valuation';

/** Días por defecto de «Caducan pronto». */
export const EXPIRING_DEFAULT_DAYS = 30;
export const EXPIRING_MAX_DAYS = 365;

const MS_PER_DAY = 86_400_000;

/** Días civiles de `from` a `to` (negativo si `to` es anterior). */
export function civilDaysUntil(from: string, to: string): number {
  return (
    (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) /
    MS_PER_DAY
  );
}

/** Decimales de redondeo de la moneda de una sede; sin moneda configurada, 2. */
function digitsOf(
  table: CurrencyDigitsTable,
  currency: string | null,
): RoundingDigits {
  return currency && table.has(currency) ? table.roundingDigits(currency) : 2;
}

const byId = (rows: readonly InventoryLocationInfo[]) =>
  new Map(rows.map((row) => [row.id, row]));

/** DX-078: lotes de un insumo (404 si no existe, 403 si es de otra sede). */
@Injectable()
export class ListInventoryLotsUseCase {
  constructor(
    @Inject(INVENTORY_REPOSITORY) private readonly repo: InventoryRepository,
  ) {}

  async execute(
    itemId: string,
    includeEmpty: boolean,
  ): Promise<InventoryLot[]> {
    // Misma comprobación que el detalle: 404 si no está (u otra clínica),
    // 403 LOCATION_NOT_ALLOWED si es de una sede no permitida.
    const item = await this.repo.findItemById(itemId);
    if (!item) throw new NotFoundException('Insumo no encontrado');
    return this.repo.listLots(itemId, includeEmpty);
  }
}

/**
 * DX-078: «Caducan pronto». Lotes con existencias de insumos vivos del ámbito
 * de sedes (cabecera X-Location-Id o las sedes permitidas: nunca otra
 * clínica, por RLS) que ya caducaron o caducan en ≤ `days` días civiles de la
 * zona de SU sede.
 */
@Injectable()
export class ListExpiringLotsUseCase {
  constructor(
    @Inject(INVENTORY_REPOSITORY) private readonly repo: InventoryRepository,
  ) {}

  async execute(
    days: number = EXPIRING_DEFAULT_DAYS,
    now: Date = new Date(),
  ): Promise<ExpiringLotsReport> {
    // Primer corte amplio (un día más que el día UTC: ninguna zona va más de
    // un día por delante) y luego el exacto, sede a sede.
    const rough = addCivilDays(civilDateIn(now, 'UTC'), days + 1);
    const rows = await this.repo.listLotsExpiringBy(rough);
    const locations = byId(
      await this.repo.locationsInfo([
        ...new Set(rows.map((r) => r.locationId)),
      ]),
    );
    const todayOf = new Map<string, string>();
    const items = [];
    for (const row of rows) {
      const location = locations.get(row.locationId);
      let today = todayOf.get(row.locationId);
      if (today === undefined) {
        today = civilDateIn(
          now,
          requireLocationTimeZone(
            location ?? { id: row.locationId, timeZone: null },
          ),
        );
        todayOf.set(row.locationId, today);
      }
      const daysToExpiry = civilDaysUntil(today, row.expiresOn);
      if (daysToExpiry > days) continue;
      items.push({
        lotId: row.lotId,
        lotNumber: row.lotNumber,
        expiresOn: row.expiresOn,
        daysToExpiry,
        expired: daysToExpiry < 0,
        quantity: row.quantity,
        itemId: row.itemId,
        itemName: row.itemName,
        unit: row.unit,
        locationId: row.locationId,
        locationName: location?.name ?? '',
      });
    }
    return { days, items, total: items.length };
  }
}

/**
 * DX-078: «Por pedir». Insumos vivos del ámbito de sedes bajo mínimo con
 * cantidad sugerida > 0, agrupados por proveedor habitual (por nombre; los
 * que no tienen, al final). El coste estimado (sugerida × coste de
 * referencia, por línea y redondeado a la moneda de la sede) se calcula
 * siempre; el controlador lo quita de la respuesta si quien pide no es ADMIN.
 */
@Injectable()
export class GetToOrderUseCase {
  constructor(
    @Inject(INVENTORY_REPOSITORY) private readonly repo: InventoryRepository,
    @Inject(CURRENCY_DIGITS_CATALOG)
    private readonly digits: CurrencyDigitsCatalog,
  ) {}

  async execute(): Promise<ToOrderReport> {
    // DX-044: solo los bajo mínimo, filtrados en la BD sobre el stock
    // materializado (sin agregar movimientos).
    const [{ items }, suppliers] = await Promise.all([
      this.repo.listItems({ lowStockOnly: true }),
      this.repo.listSuppliers(),
    ]);
    const contactOf = new Map(suppliers.map((s) => [s.id, s.contact]));
    const due = items
      .map((item) => {
        const stock = item.stock;
        const reorder = {
          stock,
          minStock: item.minStock,
          maxStock: item.maxStock,
        };
        return {
          item,
          stock,
          below: isBelowMinimum(reorder),
          suggested: suggestedOrderQuantity(reorder),
        };
      })
      .filter((row) => row.below && row.suggested > 0);

    const locations = byId(
      await this.repo.locationsInfo([
        ...new Set(due.map((row) => row.item.locationId)),
      ]),
    );
    const currencies = [...locations.values()]
      .map((l) => l.currency)
      .filter((c): c is string => c !== null);
    const table = await this.digits.table(currencies);

    const groups = new Map<string, ToOrderGroup>();
    for (const { item, stock, suggested } of due) {
      const location = locations.get(item.locationId);
      const currency = location?.currency ?? null;
      const estimated =
        item.unitCost === null
          ? null
          : stockLineValue(
              new Prisma.Decimal(suggested),
              new Prisma.Decimal(item.unitCost),
              digitsOf(table, currency),
            );
      const line: ToOrderLine = {
        itemId: item.id,
        name: item.name,
        sku: item.sku,
        unit: item.unit,
        locationId: item.locationId,
        locationName: location?.name ?? '',
        stock,
        minStock: item.minStock,
        maxStock: item.maxStock,
        suggestedQuantity: suggested,
        currency,
        unitCost: item.unitCost,
        estimatedCost: estimated === null ? null : estimated.toNumber(),
      };
      const key = item.supplierId ?? '';
      let group = groups.get(key);
      if (!group) {
        group = {
          supplierId: item.supplierId,
          supplierName: item.supplierName,
          supplierContact: item.supplierId
            ? (contactOf.get(item.supplierId) ?? null)
            : null,
          items: [],
          estimatedTotals: [],
        };
        groups.set(key, group);
      }
      group.items.push(line);
    }

    for (const group of groups.values()) {
      group.items.sort(
        (a, b) =>
          a.name.localeCompare(b.name, 'es') ||
          a.locationName.localeCompare(b.locationName, 'es'),
      );
      const totals = new Map<string, Prisma.Decimal>();
      for (const line of group.items) {
        if (line.estimatedCost === null || line.currency === null) continue;
        totals.set(
          line.currency,
          (totals.get(line.currency) ?? new Prisma.Decimal(0)).add(
            line.estimatedCost,
          ),
        );
      }
      group.estimatedTotals = [...totals.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([currency, amount]) => ({ currency, amount: amount.toNumber() }));
    }

    const ordered = [...groups.values()].sort((a, b) => {
      if (a.supplierName === null) return b.supplierName === null ? 0 : 1;
      if (b.supplierName === null) return -1;
      return a.supplierName.localeCompare(b.supplierName, 'es');
    });
    return { groups: ordered, totalItems: due.length };
  }
}

/**
 * DX-078: valoración del stock por sede = Σ cantidad × coste (lotes con su
 * coste o el de referencia; insumos sin lotes con su stock y el de
 * referencia), cada línea redondeada a la moneda de la sede. Solo ADMIN.
 */
@Injectable()
export class GetStockValuationUseCase {
  constructor(
    @Inject(INVENTORY_REPOSITORY) private readonly repo: InventoryRepository,
    @Inject(CURRENCY_DIGITS_CATALOG)
    private readonly digits: CurrencyDigitsCatalog,
  ) {}

  async execute(): Promise<StockValuationReport> {
    const rows = await this.repo.valuationRows();
    const locationIds = [...new Set(rows.map((r) => r.locationId))];
    const locations = await this.repo.locationsInfo(locationIds);
    const table = await this.digits.table(
      locations.map((l) => l.currency).filter((c): c is string => c !== null),
    );
    return {
      locations: locations.map((location) => {
        const own = rows.filter((r) => r.locationId === location.id);
        const { total, uncostedLines } = valueStock(
          own,
          digitsOf(table, location.currency),
        );
        return {
          locationId: location.id,
          locationName: location.name,
          currency: location.currency,
          total: total.toNumber(),
          lotLines: own.filter((r) => r.kind === 'LOT' && r.quantity.gt(0))
            .length,
          itemLines: own.filter((r) => r.kind === 'ITEM' && r.quantity.gt(0))
            .length,
          uncostedLines,
        };
      }),
    };
  }
}
