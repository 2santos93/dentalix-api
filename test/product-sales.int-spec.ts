import { Prisma, PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../src/shared/prisma/prisma.service';
import { TenantContextService } from '../src/shared/tenancy/tenant-context.service';
import {
  REGIONAL_CARACAS_FIXTURE,
  locationData,
} from './support/location-fixtures';

// DX-579, capa DB de la venta de productos: RLS, CHECKs, inmutabilidad y el
// abono sin paciente. Se escribe como la app (runWithTenant, dentalix_app);
// `raw` (owner) solo siembra y limpia.
const raw = new PrismaClient<Prisma.PrismaClientOptions>({
  datasources: { db: { url: process.env.DIRECT_URL } },
});
const prisma = new PrismaService(new TenantContextService());

interface Seeded {
  tenantId: string;
  locationId: string;
  patientId: string;
  userId: string;
  itemId: string;
}

async function seedClinic(subdomain: string): Promise<Seeded> {
  const { id: tenantId } = await raw.tenant.create({
    data: { name: subdomain, subdomain },
  });
  const location = await raw.location.create({
    data: {
      ...locationData(REGIONAL_CARACAS_FIXTURE),
      tenantId,
      name: 'Sede',
    },
  });
  const patient = await raw.patient.create({
    data: { tenantId, firstName: 'Ana', lastName: subdomain },
  });
  const user = await raw.user.create({
    data: {
      email: `venta@${subdomain}.test`,
      passwordHash: 'x',
      fullName: 'Recepción',
    },
  });
  const item = await raw.inventoryItem.create({
    data: {
      tenantId,
      locationId: location.id,
      name: 'Cepillo',
      unit: 'unidad',
      sellable: true,
      salePrice: 3,
      salePriceCurrency: 'USD',
    },
  });
  return {
    tenantId,
    locationId: location.id,
    patientId: patient.id,
    userId: user.id,
    itemId: item.id,
  };
}

describe('product_sales y el abono sin paciente (DX-579, int)', () => {
  let a: Seeded;
  let b: Seeded;

  beforeAll(async () => {
    await prisma.onModuleInit();
    a = await seedClinic('venta-int-a');
    b = await seedClinic('venta-int-b');
  });

  afterAll(async () => {
    const tenantId = { in: [a.tenantId, b.tenantId] };
    await raw.payment.deleteMany({ where: { tenantId } });
    await raw.productSaleLine.deleteMany({ where: { tenantId } });
    await raw.productSale.deleteMany({ where: { tenantId } });
    await raw.inventoryItem.deleteMany({ where: { tenantId } });
    await raw.patient.deleteMany({ where: { tenantId } });
    await raw.location.deleteMany({ where: { tenantId } });
    await raw.user.deleteMany({ where: { id: { in: [a.userId, b.userId] } } });
    await raw.tenant.deleteMany({ where: { id: tenantId } });
    await raw.$disconnect();
    await prisma.onModuleDestroy();
  });

  const asA = <T>(fn: (tx: Prisma.TransactionClient) => Promise<T>) =>
    prisma.runWithTenant(a.tenantId, fn);

  const sale = (
    over: Partial<Prisma.ProductSaleUncheckedCreateInput> = {},
  ): Prisma.ProductSaleUncheckedCreateInput => ({
    tenantId: a.tenantId,
    locationId: a.locationId,
    currency: 'USD',
    total: 6,
    soldById: a.userId,
    ...over,
  });
  const payment = (
    over: Partial<Prisma.PaymentUncheckedCreateInput>,
  ): Prisma.PaymentUncheckedCreateInput => ({
    tenantId: a.tenantId,
    locationId: a.locationId,
    amount: 6,
    currency: 'USD',
    paidAt: new Date(),
    method: 'CASH',
    ...over,
  });

  it('un abono de venta va sin paciente, también si se vendió a uno', async () => {
    const { id } = await asA((tx) =>
      tx.productSale.create({ data: sale({ patientId: a.patientId }) }),
    );
    await asA((tx) =>
      tx.payment.create({ data: payment({ productSaleId: id }) }),
    );
    await expect(
      asA((tx) =>
        tx.payment.create({
          data: payment({ productSaleId: id, patientId: a.patientId }),
        }),
      ),
    ).rejects.toThrow(/payments_target_check/);
    // Sin venta, plan ni saldo tampoco cabe.
    await expect(
      asA((tx) => tx.payment.create({ data: payment({}) })),
    ).rejects.toThrow(/payments_target_check/);
  });

  it('cobrarla y anularla no toca la cartera (el trigger no falla sin paciente)', async () => {
    const { id } = await asA((tx) => tx.productSale.create({ data: sale() }));
    const paid = await asA((tx) =>
      tx.payment.create({ data: payment({ productSaleId: id }) }),
    );
    await asA((tx) =>
      tx.payment.update({
        where: { id: paid.id },
        data: {
          deletedAt: new Date(),
          voidedAt: new Date(),
          voidedById: a.userId,
          voidReason: 'Se equivocó de producto',
        },
      }),
    );
    expect(
      await raw.patientLedger.count({ where: { tenantId: a.tenantId } }),
    ).toBe(0);
  });

  it('la venta solo se anula, una vez; ni se cambia ni se borra', async () => {
    const { id } = await asA((tx) => tx.productSale.create({ data: sale() }));
    await expect(
      asA((tx) => tx.productSale.update({ where: { id }, data: { total: 1 } })),
    ).rejects.toThrow(/solo se anula/);
    const anulada = {
      voidedAt: new Date(),
      voidedById: a.userId,
      voidReason: 'Devolución',
    };
    await asA((tx) => tx.productSale.update({ where: { id }, data: anulada }));
    await expect(
      asA((tx) => tx.productSale.update({ where: { id }, data: anulada })),
    ).rejects.toThrow(/solo se anula/);
    await expect(
      asA((tx) => tx.$executeRaw`DELETE FROM "product_sales"`),
    ).rejects.toThrow(/permission denied/);
  });

  it('la línea cuadra con su precio y no se reescribe', async () => {
    const { id: saleId } = await asA((tx) =>
      tx.productSale.create({ data: sale() }),
    );
    const line = {
      tenantId: a.tenantId,
      saleId,
      position: 1,
      itemId: a.itemId,
      name: 'Cepillo',
      unit: 'unidad',
      quantity: 2,
      unitPrice: 3,
      amount: 6,
    };
    await expect(
      asA((tx) => tx.productSaleLine.create({ data: { ...line, amount: 5 } })),
    ).rejects.toThrow(/amount_check/);
    await asA((tx) => tx.productSaleLine.create({ data: line }));
    await expect(
      asA((tx) => tx.$executeRaw`UPDATE "product_sale_lines" SET "name" = 'x'`),
    ).rejects.toThrow(/permission denied/);
    // El artículo de otra clínica no entra en una venta de esta.
    await expect(
      asA((tx) =>
        tx.productSaleLine.create({
          data: { ...line, position: 2, itemId: b.itemId },
        }),
      ),
    ).rejects.toThrow();
  });

  it('RLS: A no vende en B ni ve sus ventas', async () => {
    await raw.productSale.create({
      data: sale({
        id: randomUUID(),
        tenantId: b.tenantId,
        locationId: b.locationId,
        soldById: b.userId,
      }),
    });
    await expect(
      asA((tx) =>
        tx.productSale.create({
          data: sale({ tenantId: b.tenantId, locationId: b.locationId }),
        }),
      ),
    ).rejects.toThrow(/row-level security/);
    const seen = await asA((tx) =>
      tx.productSale.findMany({ select: { tenantId: true } }),
    );
    expect(new Set(seen.map((s) => s.tenantId))).toEqual(new Set([a.tenantId]));
  });

  it('un artículo a la venta necesita precio y moneda', async () => {
    const item = {
      tenantId: a.tenantId,
      locationId: a.locationId,
      name: 'Hilo',
      unit: 'unidad',
    };
    for (const bad of [
      { sellable: true },
      { salePrice: 3 },
      { salePrice: 0, salePriceCurrency: 'USD' },
    ]) {
      await expect(
        asA((tx) => tx.inventoryItem.create({ data: { ...item, ...bad } })),
      ).rejects.toThrow(/sale_price_check/);
    }
  });
});
