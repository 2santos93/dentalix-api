import { Prisma, PrismaClient } from '@prisma/client';
import { PrismaService } from '../src/shared/prisma/prisma.service';
import { TenantContextService } from '../src/shared/tenancy/tenant-context.service';
import {
  REGIONAL_CARACAS_FIXTURE,
  locationData,
} from './support/location-fixtures';
import {
  gate,
  settle,
  transactionId,
  waitForTransactionWaiters,
} from './support/postgres-concurrency';

/**
 * DX-078 (capa BD): lotes y proveedores del inventario.
 *  - RLS: una clínica no ve ni escribe lotes ni proveedores de otra.
 *  - FK compuestas (SEC-004): el lote es de un ítem de la MISMA clínica, el
 *    movimiento apunta a un lote de SU ítem y el proveedor habitual es de la
 *    misma clínica.
 *  - La cantidad del lote la mantiene el trigger de sentencia (INSERT,
 *    UPDATE, DELETE de movimientos) y el CHECK impide que baje de 0.
 *  - Dos salidas a la vez sobre el mismo lote: la segunda espera la fila del
 *    lote y, al ver lo que dejó la primera, el CHECK la rechaza.
 * Todo por la misma ruta que la app (runWithTenant, rol dentalix_app, con
 * RLS); `raw` (DIRECT_URL, owner) solo siembra y limpia.
 */
const raw = new PrismaClient<Prisma.PrismaClientOptions>({
  datasources: { db: { url: process.env.DIRECT_URL } },
});
const prisma = new PrismaService(new TenantContextService());

interface Seeded {
  tenantId: string;
  locationId: string;
  itemId: string;
  otherItemId: string;
  supplierId: string;
  lotId: string;
}

async function seedClinic(subdomain: string): Promise<Seeded> {
  const tenant = await raw.tenant.create({
    data: { name: subdomain, subdomain },
  });
  const tenantId = tenant.id;
  const location = await raw.location.create({
    data: locationData(REGIONAL_CARACAS_FIXTURE, { tenantId, name: 'Sede' }),
  });
  const supplier = await raw.inventorySupplier.create({
    data: { tenantId, name: `Proveedor ${subdomain}` },
  });
  const item = await raw.inventoryItem.create({
    data: {
      tenantId,
      locationId: location.id,
      name: 'Lidocaína',
      unit: 'cartucho',
      tracksLots: true,
      supplierId: supplier.id,
    },
  });
  const other = await raw.inventoryItem.create({
    data: {
      tenantId,
      locationId: location.id,
      name: 'Resina',
      unit: 'jeringa',
      tracksLots: true,
    },
  });
  const lot = await raw.inventoryLot.create({
    data: {
      tenantId,
      itemId: item.id,
      lotNumber: 'L-1',
      expiresOn: new Date('2027-06-30T00:00:00Z'),
      unitCost: 2,
    },
  });
  return {
    tenantId,
    locationId: location.id,
    itemId: item.id,
    otherItemId: other.id,
    supplierId: supplier.id,
    lotId: lot.id,
  };
}

async function cleanup(tenantIds: string[]): Promise<void> {
  const where = { tenantId: { in: tenantIds } };
  await raw.inventoryMovement.deleteMany({ where });
  await raw.inventoryLot.deleteMany({ where });
  await raw.inventoryItem.deleteMany({ where });
  await raw.inventorySupplier.deleteMany({ where });
  await raw.location.deleteMany({ where });
  await raw.tenant.deleteMany({ where: { id: { in: tenantIds } } });
}

/** Movimiento por la ruta de la app (RLS de la clínica `s`). */
function move(
  s: Seeded,
  type: 'IN' | 'OUT' | 'ADJUSTMENT',
  quantity: number,
  lotId: string | null = s.lotId,
) {
  return prisma.runWithTenant(s.tenantId, (tx) =>
    tx.inventoryMovement.create({
      data: {
        tenantId: s.tenantId,
        locationId: s.locationId,
        itemId: s.itemId,
        type,
        quantity,
        lotId,
      },
    }),
  );
}

async function lotQuantity(lotId: string): Promise<number> {
  const lot = await raw.inventoryLot.findUniqueOrThrow({
    where: { id: lotId },
  });
  return lot.quantity.toNumber();
}

describe('lotes y proveedores del inventario en la BD (DX-078, int)', () => {
  let a: Seeded;
  let b: Seeded;

  beforeAll(async () => {
    await prisma.onModuleInit();
    await raw.tenant
      .deleteMany({ where: { subdomain: { in: ['dx078-a', 'dx078-b'] } } })
      .catch(() => undefined);
    a = await seedClinic('dx078-a');
    b = await seedClinic('dx078-b');
  });

  afterAll(async () => {
    await cleanup([a.tenantId, b.tenantId]);
    await prisma.onModuleDestroy();
    await raw.$disconnect();
  });

  describe('RLS', () => {
    it('cada clínica solo ve sus lotes y proveedores', async () => {
      const seen = await prisma.runWithTenant(a.tenantId, async (tx) => ({
        lots: await tx.inventoryLot.findMany({ select: { id: true } }),
        suppliers: await tx.inventorySupplier.findMany({
          select: { id: true },
        }),
      }));
      expect(seen.lots.map((l) => l.id)).toEqual([a.lotId]);
      expect(seen.suppliers.map((s) => s.id)).toEqual([a.supplierId]);
    });

    it('no se escribe un lote ni un proveedor con el tenant de otra clínica', async () => {
      await expect(
        prisma.runWithTenant(a.tenantId, (tx) =>
          tx.inventorySupplier.create({
            data: { tenantId: b.tenantId, name: 'Colado' },
          }),
        ),
      ).rejects.toThrow(/row-level security/);
      await expect(
        prisma.runWithTenant(a.tenantId, (tx) =>
          tx.inventoryLot.create({
            data: {
              tenantId: b.tenantId,
              itemId: b.itemId,
              lotNumber: 'X',
              expiresOn: new Date('2027-01-01T00:00:00Z'),
            },
          }),
        ),
      ).rejects.toThrow(/row-level security/);
    });

    it('la app no borra lotes ni proveedores (borrado blando)', async () => {
      await expect(
        prisma.runWithTenant(
          a.tenantId,
          (tx) =>
            tx.$executeRaw`DELETE FROM "inventory_lots" WHERE "id" = ${a.lotId}::uuid`,
        ),
      ).rejects.toThrow(/permission denied/);
    });
  });

  describe('FK compuestas (SEC-004)', () => {
    const FK = { code: 'P2003' };

    it('un lote no cuelga de un ítem de otra clínica', async () => {
      await expect(
        prisma.runWithTenant(a.tenantId, (tx) =>
          tx.inventoryLot.create({
            data: {
              tenantId: a.tenantId,
              itemId: b.itemId,
              lotNumber: 'X',
              expiresOn: new Date('2027-01-01T00:00:00Z'),
            },
          }),
        ),
      ).rejects.toMatchObject(FK);
    });

    it('el proveedor habitual es de la misma clínica', async () => {
      await expect(
        prisma.runWithTenant(a.tenantId, (tx) =>
          tx.inventoryItem.update({
            where: { id: a.itemId },
            data: { supplierId: b.supplierId },
          }),
        ),
      ).rejects.toMatchObject(FK);
    });

    it('un movimiento solo apunta a un lote de SU ítem (ni de otro ítem ni de otra clínica)', async () => {
      const otherItemLot = await raw.inventoryLot.create({
        data: {
          tenantId: a.tenantId,
          itemId: a.otherItemId,
          lotNumber: 'R-1',
          expiresOn: new Date('2027-01-01T00:00:00Z'),
        },
      });
      await expect(move(a, 'IN', 1, otherItemLot.id)).rejects.toMatchObject(FK);
      await expect(move(a, 'IN', 1, b.lotId)).rejects.toMatchObject(FK);
      await raw.inventoryLot.delete({ where: { id: otherItemLot.id } });
    });
  });

  describe('cantidad del lote y CHECK ≥ 0', () => {
    it('el trigger suma entradas, resta salidas y aplica ajustes; deshacer un movimiento lo revierte', async () => {
      await move(a, 'IN', 10);
      await move(a, 'OUT', 3.5);
      await move(a, 'ADJUSTMENT', -0.5);
      expect(await lotQuantity(a.lotId)).toBe(6);

      // Varios movimientos del mismo lote en UNA sentencia: un solo UPDATE.
      await prisma.runWithTenant(a.tenantId, (tx) =>
        tx.inventoryMovement.createMany({
          data: [1, 2, 3].map((quantity) => ({
            tenantId: a.tenantId,
            locationId: a.locationId,
            itemId: a.itemId,
            type: 'IN' as const,
            quantity,
            lotId: a.lotId,
          })),
        }),
      );
      expect(await lotQuantity(a.lotId)).toBe(12);

      // Un movimiento sin lote no toca ningún lote.
      await move(a, 'IN', 99, null);
      expect(await lotQuantity(a.lotId)).toBe(12);

      // UPDATE y DELETE (purga del owner) mantienen la cantidad.
      const last = await move(a, 'IN', 4);
      await raw.inventoryMovement.update({
        where: { id: last.id },
        data: { quantity: 1 },
      });
      expect(await lotQuantity(a.lotId)).toBe(13);
      await raw.inventoryMovement.delete({ where: { id: last.id } });
      expect(await lotQuantity(a.lotId)).toBe(12);
    });

    it('una salida que dejaría el lote en negativo falla por el CHECK y no deja nada', async () => {
      const before = await lotQuantity(a.lotId);
      const count = await raw.inventoryMovement.count({
        where: { lotId: a.lotId },
      });
      await expect(move(a, 'OUT', before + 0.001)).rejects.toThrow(
        /inventory_lots_quantity_nonneg/,
      );
      expect(await lotQuantity(a.lotId)).toBe(before);
      expect(
        await raw.inventoryMovement.count({ where: { lotId: a.lotId } }),
      ).toBe(count);
      await expect(
        raw.inventoryLot.update({
          where: { id: a.lotId },
          data: { quantity: -1 },
        }),
      ).rejects.toThrow(/inventory_lots_quantity_nonneg/);
    });

    it('el coste de un movimiento solo en entradas y nunca negativo', async () => {
      await expect(
        prisma.runWithTenant(a.tenantId, (tx) =>
          tx.inventoryMovement.create({
            data: {
              tenantId: a.tenantId,
              locationId: a.locationId,
              itemId: a.itemId,
              type: 'OUT',
              quantity: 1,
              lotId: a.lotId,
              unitCost: 1,
            },
          }),
        ),
      ).rejects.toThrow(/inventory_movements_unit_cost_check/);
      await expect(
        raw.inventoryItem.update({
          where: { id: a.itemId },
          data: { minStock: 5, maxStock: 4 },
        }),
      ).rejects.toThrow(/inventory_items_max_stock_check/);
    });
  });

  describe('concurrencia', () => {
    it('dos salidas a la vez sobre el mismo lote: la segunda espera y el CHECK la rechaza', async () => {
      // El lote queda con 1 exacto.
      const now = await lotQuantity(b.lotId);
      if (now !== 1) await move(b, now < 1 ? 'IN' : 'OUT', Math.abs(1 - now));
      expect(await lotQuantity(b.lotId)).toBe(1);

      const firstInserted = gate<string>();
      const release = gate();
      const first = settle(
        prisma.runWithTenant(b.tenantId, async (tx) => {
          await tx.inventoryMovement.create({
            data: {
              tenantId: b.tenantId,
              locationId: b.locationId,
              itemId: b.itemId,
              type: 'OUT',
              quantity: 1,
              lotId: b.lotId,
            },
          });
          firstInserted.open(await transactionId(tx));
          await release.wait;
        }),
      );
      const xid = await firstInserted.wait;
      // La segunda salida, mientras la primera tiene la fila del lote.
      const second = settle(move(b, 'OUT', 1));
      await waitForTransactionWaiters(raw, xid);
      release.open();

      const [r1, r2] = await Promise.all([first, second]);
      expect(r1.status).toBe('fulfilled');
      expect(r2.status).toBe('rejected');
      expect(String((r2 as { reason: unknown }).reason)).toMatch(
        /inventory_lots_quantity_nonneg/,
      );
      expect(await lotQuantity(b.lotId)).toBe(0);
    });
  });
});
