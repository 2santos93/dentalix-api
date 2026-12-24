import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { requireLocationTimeZone } from '../../../shared/locations/location-time-zone';
import { PrismaService } from '../../../shared/prisma/prisma.service';
import { TenantContextService } from '../../../shared/tenancy/tenant-context.service';
import { civilDateIn } from '../../../shared/time/civil-day';
import type { AuditRequestContext } from '../../audit/domain/audit-request-context';
import { lockProductsForSale, takeSoldStock } from '../../inventory';
import {
  productChanged,
  productOtherLocation,
  stockInsufficient,
} from '../application/product-sale-errors';
import type {
  ProductSaleRepository,
  SaveProductSaleInput,
  SellableProduct,
} from '../domain/product-sale-repository.port';
import {
  SALE_PATIENT_NOT_FOUND_MESSAGE,
  shortagesOf,
  type SaleProduct,
} from '../domain/product-sale-rules';

const PRODUCT_SELECT = {
  id: true,
  locationId: true,
  name: true,
  sku: true,
  unit: true,
  sellable: true,
  salePrice: true,
  salePriceCurrency: true,
  tracksLots: true,
  stock: true,
} satisfies Prisma.InventoryItemSelect;

type ProductRow = Prisma.InventoryItemGetPayload<{
  select: typeof PRODUCT_SELECT;
}>;

const productOf = (row: ProductRow): SaleProduct & { sku: string | null } => ({
  id: row.id,
  locationId: row.locationId,
  name: row.name,
  sku: row.sku,
  unit: row.unit,
  sellable: row.sellable,
  salePrice: row.salePrice?.toNumber() ?? null,
  salePriceCurrency: row.salePriceCurrency,
  tracksLots: row.tracksLots,
  available: row.stock.toNumber(),
});

@Injectable()
export class PrismaProductSaleRepository implements ProductSaleRepository {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tenantContext: TenantContextService,
  ) {}

  listSellable(
    query: string | undefined,
    take: number,
  ): Promise<SellableProduct[]> {
    return this.prisma.runWithTenant(async (tx) => {
      const locationId = await this.tenantContext.writeLocationId(tx);
      const base = { deletedAt: null, sellable: true, locationId };
      const text = query?.trim();
      const contains = { contains: text, mode: 'insensitive' as const };
      const rows = await tx.inventoryItem.findMany({
        where: text
          ? { ...base, OR: [{ name: contains }, { sku: contains }] }
          : base,
        select: PRODUCT_SELECT,
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
        take,
      });
      // El código exacto (lo que escribe un lector de barras), siempre el
      // primero, aunque el corte de la lista lo dejara fuera.
      const exact = text
        ? await tx.inventoryItem.findMany({
            where: { ...base, sku: { equals: text, mode: 'insensitive' } },
            select: PRODUCT_SELECT,
            orderBy: [{ name: 'asc' }, { id: 'asc' }],
            take,
          })
        : [];
      const exactIds = new Set(exact.map((row) => row.id));
      const found = [
        ...exact,
        ...rows.filter((row) => !exactIds.has(row.id)),
      ].slice(0, take);
      const available = await this.unexpiredStock(tx, locationId, found);
      return found.flatMap((row) => {
        const product = productOf(row);
        const { salePrice, salePriceCurrency } = product;
        if (salePrice === null || salePriceCurrency === null) return [];
        return [
          {
            ...product,
            salePrice,
            salePriceCurrency,
            available: row.tracksLots
              ? (available.get(row.id) ?? 0)
              : product.available,
          },
        ];
      });
    });
  }

  /** Lo que queda en lotes sin caducar: un lote vencido no se vende. */
  private async unexpiredStock(
    tx: Prisma.TransactionClient,
    locationId: string,
    rows: readonly ProductRow[],
  ): Promise<Map<string, number>> {
    const ids = rows.filter((row) => row.tracksLots).map((row) => row.id);
    if (ids.length === 0) return new Map();
    const location = await tx.location.findFirst({
      where: { id: locationId },
      select: { id: true, timeZone: true },
    });
    const today = civilDateIn(
      new Date(),
      requireLocationTimeZone(location ?? { id: locationId, timeZone: null }),
    );
    const groups = await tx.inventoryLot.groupBy({
      by: ['itemId'],
      where: {
        itemId: { in: ids },
        quantity: { gt: 0 },
        expiresOn: { gte: new Date(`${today}T00:00:00.000Z`) },
      },
      _sum: { quantity: true },
    });
    return new Map(
      groups.map((g) => [g.itemId, g._sum.quantity?.toNumber() ?? 0]),
    );
  }

  async findProducts(ids: readonly string[]): Promise<SaleProduct[]> {
    const [rows] = await this.prisma.readWithTenant((db) => [
      db.inventoryItem.findMany({
        where: { id: { in: [...ids] }, deletedAt: null },
        select: PRODUCT_SELECT,
      }),
    ]);
    return rows.map(productOf);
  }

  async patientExists(id: string): Promise<boolean> {
    const [row] = await this.prisma.readWithTenant((db) => [
      db.patient.findFirst({
        where: { id, deletedAt: null },
        select: { id: true },
      }),
    ]);
    return row !== null;
  }

  async saveInTx(
    tx: Prisma.TransactionClient,
    locationId: string,
    sale: SaveProductSaleInput,
    audit: AuditRequestContext,
  ): Promise<void> {
    const tenantId = this.tenantContext.requireTenantId();
    if (sale.patientId) {
      const patient = await tx.patient.findFirst({
        where: { id: sale.patientId, deletedAt: null },
        select: { id: true },
      });
      if (!patient) throw new NotFoundException(SALE_PATIENT_NOT_FOUND_MESSAGE);
    }
    const products = await lockProductsForSale(
      tx,
      sale.lines.map((line) => line.itemId),
    );
    for (const line of sale.lines) {
      const product = products.get(line.itemId);
      if (product && product.locationId !== locationId) {
        throw productOtherLocation(product.name);
      }
      // El precio con el que se cobró es el de ahora, o no se cobra.
      if (
        !product?.sellable ||
        product.salePrice !== line.unitPrice ||
        product.salePriceCurrency !== sale.currency
      ) {
        throw productChanged(line.name);
      }
    }
    const shortages = shortagesOf(sale.lines, products);
    if (
      shortages.length > 0 &&
      (!sale.allowNegativeStock || shortages.some((s) => s.tracksLots))
    ) {
      throw stockInsufficient(
        shortages,
        sale.canAllowNegativeStock && shortages.every((s) => !s.tracksLots),
      );
    }
    await tx.productSale.create({
      data: {
        id: sale.id,
        tenantId,
        locationId,
        patientId: sale.patientId,
        currency: sale.currency,
        total: sale.total,
        soldById: audit.actor.userId,
      },
      select: { id: true },
    });
    const lines = sale.lines.map((line, index) => ({
      ...line,
      id: randomUUID(),
      tenantId,
      saleId: sale.id,
      position: index + 1,
    }));
    await tx.productSaleLine.createMany({ data: lines });
    for (const line of lines) {
      const product = products.get(line.itemId);
      if (!product) throw new ConflictException(line.name);
      await takeSoldStock(
        tx,
        {
          tenantId,
          product,
          quantity: line.quantity,
          productSaleLineId: line.id,
        },
        audit,
      );
    }
  }
}
