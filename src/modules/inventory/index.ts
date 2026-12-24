/**
 * Lo que el inventario ofrece a los demás módulos (DX-579): la salida y la
 * devolución de lo vendido, dentro de la transacción de la venta.
 */
export {
  lockProductsForSale,
  returnSoldStock,
  takeSoldStock,
  type LockedProduct,
} from './infrastructure/sale-stock';
