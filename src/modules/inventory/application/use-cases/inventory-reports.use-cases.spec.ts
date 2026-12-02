import { InventoryMovementType } from '@prisma/client';
import { Prisma } from '@prisma/client';
import { CurrencyDigitsTable } from '../../../../shared/money/currency-digits';
import { InMemoryInventoryRepository } from './__fixtures__/in-memory-inventory.repository';
import {
  GetStockValuationUseCase,
  GetToOrderUseCase,
  ListExpiringLotsUseCase,
  civilDaysUntil,
} from './inventory-reports.use-cases';

const digits = {
  table: () =>
    Promise.resolve(
      new CurrencyDigitsTable([
        { code: 'USD', minorUnits: 2, roundingDigits: 2 },
        { code: 'VES', minorUnits: 2, roundingDigits: 2 },
      ]),
    ),
};

describe('«Por pedir» (DX-078)', () => {
  it('agrupa por proveedor (por nombre, sin proveedor al final) con la cantidad sugerida', async () => {
    const repo = new InMemoryInventoryRepository();
    repo.suppliers.push(
      {
        id: 's-z',
        name: 'Zeta Dental',
        contact: 'zeta@ejemplo.com',
        notes: null,
        createdById: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      {
        id: 's-a',
        name: 'Alfa Insumos',
        contact: null,
        notes: null,
        createdById: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    );
    const guantes = repo.seedItem({
      name: 'Guantes',
      minStock: 10,
      maxStock: 50,
      supplierId: 's-z',
      supplierName: 'Zeta Dental',
      unitCost: 7.5,
    });
    const resina = repo.seedItem({
      name: 'Resina',
      minStock: 5,
      supplierId: 's-a',
      supplierName: 'Alfa Insumos',
    });
    const algodon = repo.seedItem({ name: 'Algodón', minStock: 2 });
    repo.seedItem({ name: 'Fresas', minStock: 1 }); // stock 3 > mínimo
    repo.seedMovement({ itemId: guantes.id, quantity: 4 });
    repo.seedMovement({ itemId: algodon.id, quantity: 1 });
    const fresas = (await repo.listItems()).items.find(
      (i) => i.name === 'Fresas',
    )!;
    repo.seedMovement({ itemId: fresas.id, quantity: 3 });
    repo.seedMovement({
      itemId: resina.id,
      type: InventoryMovementType.IN,
      quantity: 1,
    });

    const report = await new GetToOrderUseCase(repo, digits).execute();

    expect(report.totalItems).toBe(3);
    expect(report.groups.map((g) => g.supplierName)).toEqual([
      'Alfa Insumos',
      'Zeta Dental',
      null,
    ]);
    const [alfa, zeta, none] = report.groups;
    expect(alfa.items).toMatchObject([
      { name: 'Resina', suggestedQuantity: 9, stock: 1 },
    ]);
    expect(zeta.supplierContact).toBe('zeta@ejemplo.com');
    expect(zeta.items).toMatchObject([
      {
        name: 'Guantes',
        suggestedQuantity: 46,
        unitCost: 7.5,
        estimatedCost: 345,
        currency: 'USD',
      },
    ]);
    expect(zeta.estimatedTotals).toEqual([{ currency: 'USD', amount: 345 }]);
    expect(none.items).toMatchObject([
      { name: 'Algodón', suggestedQuantity: 3 },
    ]);
    expect(alfa.estimatedTotals).toEqual([]);
  });
});

describe('«Caducan pronto» (DX-078)', () => {
  function lots(repo: InventoryMovementRepo) {
    const item = repo.seedItem({ name: 'Lidocaína', tracksLots: true });
    const add = (id: string, expiresOn: string, quantity: number) =>
      repo.lots.push({
        id,
        itemId: item.id,
        lotNumber: id,
        expiresOn,
        unitCost: null,
        quantity,
        createdAt: new Date(),
      });
    add('vencido', '2026-11-20', 3);
    add('hoy', '2026-12-01', 1);
    add('en20', '2026-12-21', 5);
    add('en30', '2026-12-31', 5);
    add('en31', '2027-01-01', 5);
    add('agotado', '2026-11-01', 0);
  }
  type InventoryMovementRepo = InMemoryInventoryRepository;
  // Mediodía en Caracas (UTC−4) del 2026-12-01.
  const NOW = new Date('2026-12-01T16:00:00Z');

  it('por defecto 30 días: incluye los caducados y excluye los agotados y los de más allá', async () => {
    const repo = new InMemoryInventoryRepository();
    lots(repo);
    const report = await new ListExpiringLotsUseCase(repo).execute(
      undefined,
      NOW,
    );
    expect(report.days).toBe(30);
    expect(
      report.items.map((l) => [l.lotNumber, l.daysToExpiry, l.expired]),
    ).toEqual([
      ['vencido', -11, true],
      ['hoy', 0, false],
      ['en20', 20, false],
      ['en30', 30, false],
    ]);
    expect(report.items[0]).toMatchObject({
      locationName: 'Sede Principal',
      itemName: 'Lidocaína',
    });
  });

  it('configurable: con 0 días solo los caducados y los de hoy', async () => {
    const repo = new InMemoryInventoryRepository();
    lots(repo);
    const report = await new ListExpiringLotsUseCase(repo).execute(0, NOW);
    expect(report.items.map((l) => l.lotNumber)).toEqual(['vencido', 'hoy']);
  });

  it('el día es el civil de la sede, no el UTC', async () => {
    const repo = new InMemoryInventoryRepository();
    lots(repo);
    // 2026-12-02 02:00 UTC = 2026-12-01 22:00 en Caracas: «hoy» sigue vigente.
    const late = new Date('2026-12-02T02:00:00Z');
    const report = await new ListExpiringLotsUseCase(repo).execute(0, late);
    expect(report.items.find((l) => l.lotNumber === 'hoy')).toMatchObject({
      daysToExpiry: 0,
      expired: false,
    });
  });

  it('civilDaysUntil', () => {
    expect(civilDaysUntil('2026-12-01', '2027-01-01')).toBe(31);
    expect(civilDaysUntil('2026-12-01', '2026-11-30')).toBe(-1);
  });
});

describe('valoración por sede (DX-078)', () => {
  it('suma cantidad × coste de cada línea de la sede en su moneda', async () => {
    const repo = new InMemoryInventoryRepository();
    const D = (v: number | string) => new Prisma.Decimal(v);
    repo.valuation = [
      {
        locationId: 'loc-1',
        kind: 'LOT',
        quantity: D(10),
        unitCost: D('2.35'),
      },
      { locationId: 'loc-1', kind: 'LOT', quantity: D(0), unitCost: D(99) },
      { locationId: 'loc-1', kind: 'ITEM', quantity: D(3), unitCost: null },
      { locationId: 'loc-1', kind: 'ITEM', quantity: D('1.5'), unitCost: D(4) },
    ];
    const report = await new GetStockValuationUseCase(repo, digits).execute();
    expect(report.locations).toEqual([
      {
        locationId: 'loc-1',
        locationName: 'Sede Principal',
        currency: 'USD',
        total: 29.5,
        lotLines: 1,
        itemLines: 2,
        uncostedLines: 1,
      },
    ]);
  });
});
