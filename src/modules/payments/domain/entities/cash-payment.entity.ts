import type { ProductSaleRef } from '../product-sale';
import type { PaymentRateUsed } from '../payment-exchange-rate';
import type { PaymentAdjustmentLine } from '../payment-adjustment-line';
import { PaymentMethod, TreatmentPlanStatus } from '@prisma/client';

/**
 * Una fila de la CAJA (`GET /payments`): el abono con lo que hace falta para
 * leerlo fuera de su plan —quién pagó, en qué sede y contra qué plan—, ya
 * resuelto por el repositorio en la misma consulta. No es `Payment` con más
 * campos: la caja no expone `tenantId`/`updatedAt`, que no le dicen nada a
 * quien cuadra el día. `createdById` sí viaja (DX-057): es quién lo registró,
 * lo que decide si recepción puede anularlo.
 *
 * El plan de tratamiento no tiene título en el modelo; se devuelve su estado y
 * su fecha de creación, que es con lo que la ficha del paciente ya lo nombra.
 */
export interface CashPayment {
  id: string;
  /** Quién registró el abono; `null` en abonos antiguos sin autor. */
  createdById: string | null;
  /** Instante del pago (un abono registrado solo con fecha cae al mediodía de su sede). */
  paidAt: Date;
  /**
   * Día civil (YYYY-MM-DD) del pago en la zona de su sede (DX-097): el día de
   * caja en que cuenta. Es lo que se muestra; `paidAt` en UTC puede ser otro.
   */
  paidOn: string;
  amount: number;
  currency: string;
  method: PaymentMethod | null;
  /** DX-377: medio del catálogo (o el inicial de su método) y su nombre. */
  paymentMethod: { id: string; name: string } | null;
  /** DX-377: referencia del pago, tal como la dio el pagador. */
  reference: string | null;
  /** DX-515: nº de la factura fiscal emitida fuera de Dentalix, o `null`. */
  externalInvoiceNumber: string | null;
  notes: string | null;
  location: { id: string; name: string };
  /** `null` en una venta de productos sin paciente (DX-579). */
  patient: { id: string; fullName: string } | null;
  /** `null` si el abono es contra un saldo migrado (DX-262). */
  treatmentPlan: {
    id: string;
    status: TreatmentPlanStatus;
    createdAt: Date;
  } | null;
  /** Saldo migrado del abono (DX-262), o `null` si es a un plan. */
  openingBalance: { id: string; concept: string } | null;
  /** DX-579: la venta de productos que cobra, o `null`. */
  productSale: ProductSaleRef | null;
  /**
   * DX-390: el cobro dividido del abono (el id de su línea 1) y cuántas
   * formas de pago tiene; `null` en un abono de una sola forma de pago.
   * Anular una línea anula el cobro entero: la caja lo avisa antes.
   */
  splitId: string | null;
  splitLines: number | null;
  /**
   * DX-414: número del recibo del abono (el de la línea 1 en un cobro
   * dividido: todas sus líneas lo comparten); `null` si es anterior a la
   * numeración.
   */
  receiptNumber: string | null;
  /** DX-389: el abono tiene comprobante del cobro adjunto. */
  hasProof: boolean;
  /**
   * DX-571: el abono está conciliado con un movimiento del extracto del banco
   * (emparejado activo). Se pierde al anularlo o al deshacer el emparejado.
   */
  reconciled: boolean;
  /**
   * DX-516: los ajustes por medio de pago congelados en el abono (vacío sin
   * ajustes) y lo cobrado: importe + impuestos + recargos − descuentos. Sin
   * ajustes, lo cobrado es el importe.
   */
  adjustments: PaymentAdjustmentLine[];
  collectedAmount: number;
  /**
   * DX-586: la tasa usada (qué tasa y cuándo) si el abono convirtió con una
   * congelada desde DX-586; `null` si no. Ausente en los dobles de test.
   */
  rateUsed?: PaymentRateUsed | null;
}

/**
 * Fila de la respuesta de la caja: el abono y si QUIEN CONSULTA puede anularlo
 * (misma regla que `DELETE /payments/:id`, ver `voidDenial`). Es solo una pista
 * para la interfaz: el endpoint de anulación vuelve a aplicar la regla.
 */
export interface CashPaymentView extends Omit<
  CashPayment,
  'amount' | 'currency' | 'collectedAmount' | 'notes'
> {
  /**
   * SEC-043: `null` con `amountHidden` (lo mismo `currency`,
   * `collectedAmount`, `notes` y `reference`, y `adjustments` va vacío).
   */
  amount: number | null;
  currency: string | null;
  collectedAmount: number | null;
  notes: string | null;
  /**
   * SEC-043: rige el arqueo ciego, quien consulta no es ADMIN y el abono
   * cuenta en una caja aún abierta. La fila sirve para encontrarlo, ver su
   * recibo o anularlo, pero sin cifras: sumadas al fondo darían el esperado
   * antes de contar. Vuelven al cerrar la caja.
   */
  amountHidden: boolean;
  canVoid: boolean;
  /**
   * DX-091: el día del abono en su sede está en un período contable cerrado
   * (no se anula salvo la excepción del ADMIN con motivo).
   */
  periodLocked: boolean;
  /**
   * Día civil (YYYY-MM-DD) en que se REGISTRÓ el abono, en la zona de su sede
   * (DX-067). Puede no coincidir con `paidAt`: un abono con fecha de pago
   * antigua registrado hoy es anulable hoy, porque la ventana de recepción
   * mira el registro.
   */
  registeredOn: string;
  /** Si `registeredOn` es hoy en la sede del abono. */
  registeredToday: boolean;
}

/** Total del período en UNA moneda, sin convertir. */
export interface CashCurrencyTotal {
  currency: string;
  total: number;
  count: number;
}

/**
 * DX-377: total del período por medio de pago y moneda. Un abono de una
 * réplica anterior (sin medio) cuenta en el medio inicial de su método;
 * `paymentMethodId: null` = abono sin método.
 */
export interface CashPaymentMethodTotal {
  paymentMethodId: string | null;
  name: string | null;
  currency: string;
  total: number;
  count: number;
}

/** Total del período por método y moneda. `method: null` = abono sin método. */
export interface CashMethodTotal {
  method: PaymentMethod | null;
  currency: string;
  total: number;
  count: number;
}
