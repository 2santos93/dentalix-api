import type { Prisma } from '@prisma/client';
import type { AuditRequestContext } from '../../audit/domain/audit-request-context';
import type { SaleLine, SaleProduct } from './product-sale-rules';

export const PRODUCT_SALE_REPOSITORY = Symbol('PRODUCT_SALE_REPOSITORY');

/** Un producto de la lista para vender. */
export interface SellableProduct extends SaleProduct {
  sku: string | null;
  salePrice: number;
  salePriceCurrency: string;
}

export interface SaveProductSaleInput {
  id: string;
  patientId: string | null;
  currency: string;
  total: number;
  lines: SaleLine[];
  /** ADMIN que confirma vender lo que no hay. */
  allowNegativeStock: boolean;
  /** Para el 409: si quien vende podría confirmarlo. */
  canAllowNegativeStock: boolean;
}

export interface ProductSaleRepository {
  /** Productos a la venta de la sede en la que se escribe, por nombre o código. */
  listSellable(
    query: string | undefined,
    take: number,
  ): Promise<SellableProduct[]>;
  /** Los artículos vivos de esos ids, de cualquier sede de la clínica. */
  findProducts(ids: readonly string[]): Promise<SaleProduct[]>;
  patientExists(id: string): Promise<boolean>;
  /**
   * Guarda la venta en la transacción del cobro: bloquea los artículos,
   * repite precio, sede y existencias, inserta la venta y saca lo vendido.
   */
  saveInTx(
    tx: Prisma.TransactionClient,
    locationId: string,
    sale: SaveProductSaleInput,
    audit: AuditRequestContext,
  ): Promise<void>;
}
