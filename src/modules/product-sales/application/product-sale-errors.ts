import {
  ConflictException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { amountText } from '../../../shared/money/money';
import type { StockShortage } from '../domain/product-sale-rules';

function conflict(code: string, message: string, extra: object = {}) {
  return new ConflictException({
    statusCode: 409,
    error: 'Conflict',
    code,
    message,
    ...extra,
  });
}

/** No queda lo pedido. `canOverride`: quien vende puede confirmarlo. */
export function stockInsufficient(
  shortages: StockShortage[],
  canOverride: boolean,
): ConflictException {
  const detail = shortages
    .map((s) =>
      s.available > 0
        ? `de «${s.name}» quedan ${s.available}`
        : `de «${s.name}» no queda`,
    )
    .join('; ');
  return conflict(
    'PRODUCT_SALE_STOCK_INSUFFICIENT',
    `No hay existencias suficientes: ${detail}.`,
    { shortages, canOverride },
  );
}

/** El producto dejó de venderse o cambió de precio mientras se cobraba. */
export function productChanged(name: string): ConflictException {
  return conflict(
    'PRODUCT_SALE_PRODUCT_CHANGED',
    `«${name}» cambió de precio o dejó de estar a la venta. Revisa la venta y vuelve a cobrarla.`,
  );
}

export function productNotForSale(name: string): ConflictException {
  return conflict('PRODUCT_SALE_NOT_FOR_SALE', `«${name}» no está a la venta.`);
}

export function productOtherLocation(name: string): ConflictException {
  return conflict(
    'PRODUCT_SALE_OTHER_LOCATION',
    `«${name}» es de otra sede: cambia de sede para venderlo.`,
  );
}

export function amountMismatch(
  currency: string,
  total: number,
  collected: number,
  digits: number,
): ConflictException {
  return conflict(
    'PRODUCT_SALE_AMOUNT_MISMATCH',
    `La venta suma ${amountText(total, digits)} ${currency} y las formas de pago ${amountText(collected, digits)} ${currency}. Tienen que coincidir.`,
    { currency, total, collected },
  );
}

export function rateUnavailable(
  from: string,
  to: string,
): UnprocessableEntityException {
  return new UnprocessableEntityException({
    statusCode: 422,
    error: 'Unprocessable Entity',
    code: 'PRODUCT_SALE_RATE_UNAVAILABLE',
    message: `No hay tasa de hoy de ${from} a ${to}: regístrala o cobra en ${to}.`,
  });
}
