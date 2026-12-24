/** DX-579: una línea de la venta de productos, tal como se vendió. */
export interface SoldLine {
  name: string;
  unit: string;
  quantity: number;
  unitPrice: number;
  amount: number;
}

/** Lo que una lista de abonos dice de la venta que cobra uno de ellos. */
export interface ProductSaleRef {
  id: string;
  lines: { name: string; quantity: number }[];
}

/** `select` de Prisma con lo que `productSaleRefOf` y el paciente necesitan. */
export const PRODUCT_SALE_REF_SELECT = {
  select: {
    id: true,
    patient: { select: { id: true, firstName: true, lastName: true } },
    lines: {
      select: { name: true, quantity: true },
      orderBy: { position: 'asc' },
    },
  },
} as const;

export function productSaleRefOf(
  sale: {
    id: string;
    lines: { name: string; quantity: { toNumber(): number } }[];
  } | null,
): ProductSaleRef | null {
  return sale
    ? {
        id: sale.id,
        lines: sale.lines.map((l) => ({
          name: l.name,
          quantity: l.quantity.toNumber(),
        })),
      }
    : null;
}
