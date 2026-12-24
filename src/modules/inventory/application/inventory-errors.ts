import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';

/**
 * DX-078: errores del inventario con lotes, en español. Los 409 llevan un
 * `code` estable para que la web los distinga sin leer el texto.
 */
export const INVENTORY_MESSAGES = {
  lotRequiredIn:
    'Este insumo controla lotes: indica el número de lote y la fecha de caducidad de la entrada.',
  lotIdNotForIn:
    'En una entrada indica el número de lote y la caducidad, no el lote.',
  lotNumberNotForOut:
    'En una salida o un ajuste indica el lote, no su número ni su caducidad.',
  lotRequiredAdjustment:
    'Este insumo controla lotes: indica el lote del ajuste.',
  noLotsOnItem: 'Este insumo no controla lotes: no indiques lote ni caducidad.',
  unitCostOnlyIn: 'El coste unitario solo se registra en las entradas.',
  costAdminOnly: 'Solo un administrador puede registrar o cambiar costes.',
  saleAdminOnly:
    'Solo un administrador puede poner un artículo a la venta o cambiar su precio.',
  salePriceRequired: 'Para venderlo, indica su precio de venta.',
  maxBelowMin: 'El stock máximo no puede ser menor que el stock mínimo.',
  supplierNotFound: 'Proveedor no encontrado.',
  lotNotFound: 'Lote no encontrado en este insumo.',
  supplierNameTaken: 'Ya existe un proveedor con ese nombre.',
  invalidExpiry: 'La fecha de caducidad no es válida (AAAA-MM-DD).',
} as const;

/** El nombre del proveedor es obligatorio (también tras quitar espacios). */
export const SUPPLIER_NAME_REQUIRED = 'El nombre del proveedor es obligatorio.';

function conflict(code: string, message: string, extra: object = {}) {
  return new ConflictException({
    statusCode: 409,
    error: 'Conflict',
    code,
    message,
    ...extra,
  });
}

/** DX-579: sin moneda del catálogo no se puede poner precio. */
export function saleCurrencyMissing(): ConflictException {
  return conflict(
    'INVENTORY_SALE_CURRENCY_MISSING',
    'La clínica no tiene moneda del catálogo: elígela en los ajustes antes de poner precio de venta.',
  );
}

/** Cantidad para un texto: sin ceros de más (`2.5`, no `2.500`). */
function qty(value: Prisma.Decimal | number): string {
  return new Prisma.Decimal(value).toString();
}

/** Salida de un lote elegido mayor que lo que queda en él. */
export function lotInsufficient(
  lotNumber: string,
  available: Prisma.Decimal | number,
  unit: string,
): ConflictException {
  return conflict(
    'INVENTORY_LOT_INSUFFICIENT',
    `El lote ${lotNumber} solo tiene ${qty(available)} ${unit}: la salida lo dejaría en negativo.`,
    { lotNumber, available: new Prisma.Decimal(available).toNumber() },
  );
}

/** Salida FEFO mayor que lo que hay en los lotes vigentes. */
export function lotsInsufficient(
  available: Prisma.Decimal,
  unit: string,
): ConflictException {
  return conflict(
    'INVENTORY_LOTS_INSUFFICIENT',
    `No hay stock suficiente en los lotes vigentes: quedan ${qty(available)} ${unit}. Los lotes caducados se retiran eligiendo el lote.`,
    { available: available.toNumber() },
  );
}

/** Respaldo: el CHECK del lote saltó (carrera que el bloqueo no vio). */
export function lotWouldGoNegative(): ConflictException {
  return conflict(
    'INVENTORY_LOT_INSUFFICIENT',
    'No hay stock suficiente en el lote: el movimiento lo dejaría en negativo.',
  );
}

export function lotExpiryMismatch(
  lotNumber: string,
  expiresOn: string,
): ConflictException {
  return conflict(
    'INVENTORY_LOT_EXPIRY_MISMATCH',
    `El lote ${lotNumber} ya está registrado con caducidad ${expiresOn}.`,
    { lotNumber, expiresOn },
  );
}

export function lotCostMismatch(lotNumber: string): ConflictException {
  return conflict(
    'INVENTORY_LOT_COST_MISMATCH',
    `El lote ${lotNumber} ya tiene otro coste unitario: registra la entrada con el mismo coste o en un lote nuevo.`,
    { lotNumber },
  );
}

export function tracksLotsNeedsZeroStock(): ConflictException {
  return conflict(
    'INVENTORY_TRACKS_LOTS_STOCK',
    'Solo se puede activar o desactivar el control por lotes con el stock a 0.',
  );
}

export function supplierInUse(count: number): ConflictException {
  return conflict(
    'INVENTORY_SUPPLIER_IN_USE',
    count === 1
      ? 'El proveedor es el habitual de 1 insumo: cámbialo antes de borrarlo.'
      : `El proveedor es el habitual de ${count} insumos: cámbialo antes de borrarlo.`,
    { items: count },
  );
}

export const badRequest = (message: string) => new BadRequestException(message);
export const costForbidden = () =>
  new ForbiddenException(INVENTORY_MESSAGES.costAdminOnly);
export const supplierNotFound = () =>
  new NotFoundException(INVENTORY_MESSAGES.supplierNotFound);

/** P2002 de un alta o cambio de nombre de proveedor → 409 propio. */
export function toSupplierNameConflict(error: unknown): unknown {
  if (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === 'P2002'
  ) {
    return conflict(
      'INVENTORY_SUPPLIER_NAME_TAKEN',
      INVENTORY_MESSAGES.supplierNameTaken,
    );
  }
  return error;
}

/** ¿El error es el CHECK de cantidad ≥ 0 del lote? */
export function isLotQuantityCheck(error: unknown): boolean {
  const text =
    error instanceof Error ? `${error.message} ${JSON.stringify(error)}` : '';
  return text.includes('inventory_lots_quantity_nonneg');
}
