import type { PaymentCashChange } from '../cash-change';
import type { SiteToday } from '../paid-at-window';
import type { LockActor } from '../../../financial-lock/domain/financial-lock';
import type { IdempotentPayment } from '../idempotency';
import type { CurrencyTexts } from '../../../../shared/format/currency-text';
import type {
  FrozenExchangeRate,
  PaymentRateState,
} from '../payment-exchange-rate';
import {
  ClinicRole,
  PaymentAdjustmentType,
  PaymentMethod,
  type Prisma,
} from '@prisma/client';
import { Payment } from '../entities/payment.entity';
import { CashPayment } from '../entities/cash-payment.entity';
import type { VoidSubject } from '../void-window';
import type { ReceiptPlanBalance } from '../receipt-snapshot';
import type { PlanBalanceSnapshot } from './plan-allocation-repository.port';
import type { RegionalFormat } from '../../../../shared/format/regional-format';
import type { PaymentProofAttachment } from '../payment-proof';
import type { ComputedAdjustment } from '../../../payment-methods/domain/payment-adjustments';

// NOTE: deliberately NO `tenantId`/`id` field — the tenant comes from the
// guarded request context (never the client), same convention as
// CreateSaleRepoInput/AddTreatmentPlanItemRepoInput. `patientId` IS required
// here (unlike CreateSaleRepoInput's optional one): it is ALWAYS derived
// from the treatment plan by `RecordPaymentUseCase` before the repo is
// called, never accepted from the caller directly.
/**
 * Un pago del que solo se conoce el DÍA civil (YYYY-MM-DD): el repositorio lo
 * guarda al mediodía de la zona de la sede del abono (DX-097), que solo él
 * conoce (la sede sale del request o es la principal).
 */
export interface CivilPaidDay {
  civilDate: string;
}

/**
 * DX-182: el saldo del plan para el recibo, calculado DENTRO de la transacción
 * del abono, con el plan ya bloqueado y el abono (y su base) ya insertados.
 * El repositorio lee la foto (la misma que usa el saldo del plan) y quien
 * llama aplica la cuenta del saldo sobre ella. `null`: sin saldo en el recibo.
 */
export type ReceiptBalanceInTx = (data: {
  planId: string;
  /**
   * Los abonos que esta transacción acaba de insertar (el suelto, o todas las
   * líneas del cobro dividido). Si alguno no cuenta en el saldo por falta de
   * tasa, el saldo no los incluye y el recibo sale SIN saldo (`null`).
   */
  paymentIds: readonly string[];
  snapshot: PlanBalanceSnapshot;
  /** Σ de los asientos del saldo a favor del plan, en su moneda (DX-253). */
  creditMovements: number;
}) => Promise<ReceiptPlanBalance | null>;

/**
 * DX-569: lo que quien registra el abono hace DENTRO de su transacción, tras
 * insertarlo con su recibo (confirmar el reporte del paciente que lo
 * origina). Si lanza, se deshace todo: el abono, el recibo y su número.
 */
export type PaymentInsertHook = (
  tx: Prisma.TransactionClient,
  payment: Payment,
) => Promise<void>;

/** DX-579: la venta de productos que cobra un abono. */
export interface PaymentProductSale {
  id: string;
  currency: string;
  /** Solo la línea 1 de un cobro dividido lo lleva. */
  saveInTx?: (
    tx: Prisma.TransactionClient,
    locationId: string,
  ) => Promise<void>;
}

export interface CreatePaymentRepoInput {
  /** Exactamente un destino: plan, saldo migrado o venta (payments_target_check). */
  treatmentPlanId: string | null;
  /** Abono contra un saldo migrado del paciente (DX-262); sin él, a un plan. */
  openingBalanceId?: string | null;
  /**
   * DX-579: la venta de productos que cobra (tercer destino): su id, su moneda
   * y lo que la guarda en ESTA transacción antes de insertar el abono (venta,
   * líneas y salida de existencias). Con ella `patientId` es `null`.
   */
  productSale?: PaymentProductSale | null;
  patientId: string | null;
  amount: number;
  currency: string;
  /** Instante del pago, o solo su día civil. */
  paidAt: Date | CivilPaidDay;
  method?: PaymentMethod;
  /** DX-377: medio del catálogo ya validado (de esta clínica y activo). */
  paymentMethodId?: string | null;
  /** DX-377: referencia recortada y su forma normalizada para comparar. */
  reference?: string | null;
  referenceNormalized?: string | null;
  /** DX-377: motivo de la confirmación de una referencia repetida. */
  duplicateReferenceReason?: string | null;
  /**
   * DX-516: los ajustes del medio ya calculados sobre `amount` (en su
   * moneda): se insertan en la MISMA transacción, antes del recibo.
   * Ausente o vacío: sin ajustes.
   */
  adjustments?: ComputedAdjustment[];
  notes?: string;
  /**
   * DX-389: el comprobante ya comprobado y copiado a su clave definitiva: la
   * fila nace en la MISMA transacción que el abono.
   */
  proof?: PaymentProofAttachment | null;
  createdById?: string;
  /**
   * Idempotency-Key (UUID) for dedup. When set, persisted and covered by the
   * partial unique index (tenantId, idempotencyKey). `undefined` → stored as
   * NULL (unconstrained). Validated/normalized by RecordPaymentUseCase before
   * it reaches here (never taken raw from the client).
   */
  idempotencyKey?: string;
  /**
   * Huella de la petición (`paymentRequestFingerprint`, DX-109). Se guarda con
   * la clave; si dos peticiones con la misma clave se cruzan, el repositorio
   * solo devuelve el original cuando la huella coincide (si no, 422).
   */
  requestFingerprint?: string;
  /**
   * Saldo del plan tras este abono (DX-136), en la moneda del plan, para la
   * foto del recibo que se emite en la MISMA transacción. `null` si no se
   * pudo calcular (p. ej. sin tasa de cambio): el recibo se emite igual.
   */
  receiptPlanBalance: ReceiptPlanBalance | null;
  /**
   * DX-182: con el plan bloqueado y el abono insertado, el repositorio
   * recalcula el saldo del recibo en la propia transacción con esto, y
   * `receiptPlanBalance` (leído fuera, sin garantía frente a otro abono
   * simultáneo) queda solo de respaldo cuando falta. Cada recibo muestra así
   * el saldo tras SU abono, en el orden en que se registraron.
   */
  receiptBalanceInTx?: ReceiptBalanceInTx;
  /**
   * DX-051 (R4): el abono convertido a la moneda del plan con la tasa de su
   * `paidOn`, calculado FUERA de la transacción. Si la moneda que lee el
   * INSERT con el plan bloqueado sigue siendo `planCurrency`, nace su base y
   * el plan queda encolado para el reparto. `null`: sin base (sin tasa, un
   * fallo de la conversión o un abono a un saldo migrado).
   */
  planAmount: { planCurrency: string; amount: number; rateDate: string } | null;
  /**
   * DX-375: la tasa que congela el abono, cotizada FUERA de la transacción
   * con la fuente de la clínica y el día civil del abono en su sede. Se
   * guarda si sigue valiendo con el plan bloqueado (misma moneda de destino,
   * mismo día y, con MANUAL, las mismas tasas manuales, que quedan FOR SHARE);
   * si no, el abono queda «sin tasa», sin base, y lo congela el barrido.
   * `null`: misma moneda que el destino, o sin tasa ese día.
   */
  frozenRate: FrozenExchangeRate | null;
  /**
   * DX-569: `frozenRate` la fijó recepción con motivo (no la cotizó la
   * fuente de la clínica): se congela tal cual si es del día del abono, sin
   * compararla con las tasas manuales registradas.
   */
  frozenRateOverride?: boolean;
  /** DX-569: ver `PaymentInsertHook` (solo el abono suelto). */
  afterInsertInTx?: PaymentInsertHook;
  /**
   * DX-091: quién registra (rol del token) y su motivo para hacerlo en un
   * período contable cerrado. Sin él (p. ej. al confirmar un reporte del
   * paciente) no hay excepción posible: un día cerrado es 409.
   */
  lockActor?: LockActor | null;
  /**
   * DX-570: lo recibido y las líneas del vuelto, ya validados y convertidos
   * por el caso de uso (`amount` ya lleva el resto confirmado). Solo en un
   * abono suelto en efectivo a un plan; `null`/ausente sin vuelto.
   */
  cashChange?: PaymentCashChange | null;
}

/**
 * DX-390: un cobro dividido, ya validado y cotizado línea a línea por el caso
 * de uso. El repositorio inserta todas las líneas y emite UN recibo en la
 * MISMA transacción: si una falla, no queda ninguna (ni recibo, ni número).
 */
export interface CreateSplitPaymentRepoInput {
  /**
   * Las líneas en orden (2–5), a un plan, con el mismo plan, paciente, día y
   * autor. Su `receiptPlanBalance`, `idempotencyKey` y `requestFingerprint`
   * no se usan: son del cobro (abajo).
   */
  lines: CreatePaymentRepoInput[];
  /** La Idempotency-Key del cobro: va en la línea 1, con la huella. */
  idempotencyKey?: string;
  requestFingerprint?: string;
  /** Saldo del plan tras el cobro entero, para la foto del recibo. */
  receiptPlanBalance: ReceiptPlanBalance | null;
  /** DX-182: como en `CreatePaymentRepoInput`, para el cobro entero. */
  receiptBalanceInTx?: ReceiptBalanceInTx;
  /**
   * Revisión DX-390: sin `confirmCreditBalance`, lo pendiente se leyó fuera
   * de la transacción. Con esto, la transacción bloquea el plan (FOR NO KEY
   * UPDATE: espera a los abonos en curso al plan y los pone en fila) y, si el
   * plan tiene más movimientos (abonos vivos o anulados y asientos de saldo a
   * favor, DX-463) que `planMovementsSeen`, contados ANTES de leer lo
   * pendiente, es 409 `SPLIT_PAYMENT_BALANCE_CHANGED` y no
   * se registra nada.
   */
  balanceGuard?: { planMovementsSeen: number };
  /**
   * DX-463 (L4): sin `confirmCreditBalance`, con el plan bloqueado y ANTES de
   * insertar nada, la transacción relee la foto del saldo (la misma de
   * `balanceForReceipt`) y llama a esto; lanza (409 de excedente, 503 de saldo
   * ilegible) si el total supera lo pendiente de AHORA. Atrapa lo que el
   * conteo de `balanceGuard` no ve: un ítem descontado o cancelado, o la base
   * de un abono en otra moneda que llegó tarde.
   */
  excessGuardInTx?: ReceiptExcessGuardInTx;
}

/** DX-463: comprueba, bajo el bloqueo del plan, que el cobro no deja excedente sin confirmar. */
export type ReceiptExcessGuardInTx = (data: {
  planId: string;
  snapshot: PlanBalanceSnapshot;
  creditMovements: number;
}) => Promise<void>;

/** DX-390: un cobro dividido registrado, con sus líneas en orden. */
export interface SplitPaymentRecord {
  /** El id de la línea 1 (la del recibo). */
  splitId: string;
  /** El número del recibo único del cobro; `null` no ocurre en uno nuevo. */
  receiptNumber: string | null;
  payments: Payment[];
}

/** DX-377: un abono anterior con la misma referencia y medio. */
export interface ReferenceMatch {
  id: string;
  paidAt: Date;
  amount: number;
  currency: string;
  receiptNumber: string | null;
}

/** Un saldo migrado vivo (DX-262) con lo que el abono necesita validar. */
export interface OpeningBalanceTarget {
  id: string;
  patientId: string;
  currency: string;
  amount: number;
  /** Abonado vivo en su moneda. */
  paid: number;
  /** Sede del saldo (la de su lote): la de su formato (G1-B, R12). */
  locationId: string;
}

/**
 * Un período de días CIVILES (YYYY-MM-DD, ambos inclusive, ya validados). El
 * repositorio lo traduce a instantes con la zona de CADA sede (DX-097): con
 * varias sedes en zonas distintas, cada una corta su día a su medianoche.
 */
export interface CivilPeriod {
  /** Primer día, inclusive. */
  from: string;
  /** Último día, inclusive. */
  to: string;
}

export type ListPaymentsReceivedInRangeParams = CivilPeriod;

/** Abono del período (ya trae `paidOn`, su día civil en la zona de su sede). */
export type ReceivedPayment = Payment;

/** DX-044: ver `PaymentRepository.balancePayments`. */
export interface PlanBalancePayments {
  count: number;
  paidInPlanCurrency: number;
  otherCurrency: (PaymentRateState & {
    id: string;
    amount: number;
    paidOn: string;
  })[];
}

/**
 * DX-044 (DB-007): los abonos activos del período AGREGADOS en la BD por lo
 * único que decide su conversión: (día civil en la zona de su sede, moneda,
 * importe, estado de su tasa congelada). `count` abonos iguales en todo eso
 * se convierten igual, céntimo a céntimo, que uno a uno.
 */
export interface ReceivedPaymentGroup extends PaymentRateState {
  paidOn: string;
  /** El importe de CADA abono del grupo (no la suma). */
  amount: number;
  count: number;
}

/** DX-515: filtro de la caja por nº de factura externa. */
export const EXTERNAL_INVOICE_FILTERS = ['WITH', 'WITHOUT'] as const;
export type ExternalInvoiceFilter = (typeof EXTERNAL_INVOICE_FILTERS)[number];

export interface ListCashRegisterParams extends CivilPeriod {
  method?: PaymentMethod;
  /**
   * DX-395: solo los abonos de este medio de la clínica (ya comprobado bajo
   * RLS). Con `legacyMethod` (medio inicial) cuenta también los abonos sin
   * medio de ese método (réplicas anteriores), como el resumen.
   */
  paymentMethod?: { id: string; legacyMethod: PaymentMethod | null };
  /** DX-515: solo los abonos con (o sin) nº de factura externa. */
  externalInvoice?: ExternalInvoiceFilter;
  /**
   * SEC-043: quien consulta no es ADMIN. Si la clínica tiene «arqueo ciego»,
   * el resumen no suma los abonos que cuentan en una caja aún abierta y sus
   * filas se marcan (ver `CashRegisterPage.blindHidden`).
   */
  blindViewer?: boolean;
  /** Ya normalizado por el caso de uso. */
  skip: number;
  /** Ya acotado por el caso de uso. */
  take: number;
}

/**
 * Suma de un grupo (moneda, método) con los mismos filtros que la página.
 * `total` es la suma exacta de SQL sobre `Decimal(14,2)` pasada a `number`.
 */
export interface CashRegisterGroup {
  currency: string;
  method: PaymentMethod | null;
  /**
   * DX-377: el medio del grupo (el del abono, o el inicial de su método si es
   * de una réplica anterior) y su nombre; ausente o `null` = sin medio.
   */
  paymentMethod?: { id: string; name: string } | null;
  total: number;
  count: number;
}

/** DX-516: suma de los ajustes de un (moneda, tipo) del período. */
export interface CashAdjustmentGroup {
  currency: string;
  type: PaymentAdjustmentType;
  total: number;
  count: number;
}

/** Una fila de la caja con lo que decide si el actor puede anularla. */
export interface CashRegisterRow {
  payment: CashPayment;
  voidSubject: VoidSubject;
  /**
   * SEC-043: con arqueo ciego y quien consulta sin ser ADMIN, el abono cuenta
   * en una caja aún abierta: sale sin importe (ver `CashPaymentView`).
   */
  inOpenCashSession?: boolean;
}

export interface CashRegisterPage {
  items: CashRegisterRow[];
  /** Filas que casan con los filtros (no solo las de esta página). */
  total: number;
  /** Agregado por (moneda, método) del período entero, sin paginar. */
  groups: CashRegisterGroup[];
  /**
   * DX-516: ajustes por medio de pago de los mismos abonos, por (moneda,
   * tipo), en positivo. Ausente o vacío: ninguno.
   */
  adjustmentGroups?: CashAdjustmentGroup[];
  /** La sede activa del request, o `null` en la vista consolidada. */
  scopeLocation: { id: string; name: string } | null;
  /**
   * SEC-043: rige el arqueo ciego y quien consulta no es ADMIN. Los abonos
   * que cuentan en una caja abierta —por la caja del abono o por un ajuste de
   * esa caja— no suman en el resumen y sus filas van marcadas: sumados al
   * fondo darían el esperado antes de contar. Sus importes vuelven al cerrar.
   */
  blindHidden?: boolean;
}

/**
 * Lo que la regla de anulación necesita saber del abono ANTES de anularlo:
 * quién lo registró, cuándo, y la zona horaria de su sede (para decidir qué
 * es "hoy" — ver `voidDenial`).
 */
export interface PaymentVoidTarget extends VoidSubject {
  id: string;
  /** Sede persistida del abono, para autorizar antes de escribir. */
  locationId: string;
  /**
   * DX-390: si es una línea de un cobro dividido, los ids de sus líneas vivas
   * en orden (ella incluida): se anulan juntas, con su recibo. `[]` en un
   * abono de una sola forma de pago.
   */
  splitPaymentIds: string[];
}

/** Desde dónde se anula: para el `audit_event` de la reapertura (DX-215). */
export interface PaymentVoidRequest {
  locationId: string | null;
  requestId: string | null;
  ip: string | null;
  userAgent: string | null;
}

/** Rastro de la anulación (SEC-013). */
export interface PaymentVoidAudit {
  voidedById: string;
  /** Rol de quien anula (DX-215: actor del evento de la reapertura). */
  voidedByRole: ClinicRole;
  voidedAt: Date;
  reason: string;
  /** `null` fuera de una petición HTTP. */
  request: PaymentVoidRequest | null;
  /**
   * DX-091: motivo del ADMIN para anular un abono de un período contable
   * cerrado (solo vale si la clínica admite la exención).
   */
  lockOverrideReason?: string | null;
}

export const PAYMENT_REPOSITORY = Symbol('PAYMENT_REPOSITORY');

/** DX-389: el comprobante de un abono y el paciente de éste (para la auditoría). */
export interface PaymentProofRecord {
  paymentId: string;
  patientId: string | null;
  /** La sede del abono: manda para quién puede verlo (DX-089). */
  locationId: string;
  attachment: PaymentProofAttachment;
}

export interface PaymentRepository {
  /**
   * Inserta el abono. Dentro de la MISMA transacción vuelve a comprobar que el
   * plan sigue vivo y es del paciente (404 si no; DB-014). Si otra petición
   * con la misma `idempotencyKey` se le adelantó (carrera entre reintentos),
   * devuelve el abono ORIGINAL en vez de fallar.
   */
  create(input: CreatePaymentRepoInput): Promise<Payment>;

  /**
   * DX-390: inserta las líneas de un cobro dividido y su recibo único en UNA
   * transacción (todas o ninguna). Cada línea pasa por lo mismo que `create`
   * (plan bloqueado, caja, tasa congelada, base). Si otra petición con la
   * misma clave se le adelantó, devuelve ese cobro (o 422 si es otra
   * petición).
   */
  createSplit(input: CreateSplitPaymentRepoInput): Promise<SplitPaymentRecord>;

  /**
   * DX-390: el cobro dividido cuya línea 1 es `splitId`, con todas sus
   * líneas (también anuladas: es lo que devuelve un reintento idempotente),
   * o `null`.
   */
  findSplit(splitId: string): Promise<SplitPaymentRecord | null>;

  /**
   * Revisión DX-390 / DX-463: cuántos movimientos tiene el plan que cambian
   * lo pendiente: abonos, vivos o anulados (un abono nunca se borra), y
   * asientos de saldo a favor (traspasos y devoluciones, DX-253), que
   * tampoco se borran: la cuenta solo crece. La guarda del saldo a favor del cobro
   * dividido (`CreateSplitPaymentRepoInput.balanceGuard`).
   */
  countPlanMovements(treatmentPlanId: string): Promise<number>;

  /**
   * DX-262: el saldo migrado vivo (no retirado) de esta clínica con lo abonado
   * en su moneda, o `null` (no existe, retirado u otra clínica por RLS).
   */
  findOpeningBalance(id: string): Promise<OpeningBalanceTarget | null>;

  /**
   * DX-377: abonos vivos de esta clínica (RLS) con el mismo medio y la misma
   * referencia normalizada y `paidAt` en [from, to], del más reciente al más
   * antiguo (como mucho 5: basta para avisar).
   */
  findReferenceMatches(params: {
    paymentMethodId: string;
    referenceNormalized: string;
    from: Date;
    to: Date;
  }): Promise<ReferenceMatch[]>;

  /** Abonos activos contra un saldo migrado (DX-262), por `paidAt` DESC. */
  listByOpeningBalance(openingBalanceId: string): Promise<Payment[]>;

  /**
   * El día civil (YYYY-MM-DD) que tendrá un abono con este `paidAt` en la sede
   * donde se va a registrar (la del request o la principal, DX-097): la fecha
   * de la tasa con que el recibo convierte el abono a la moneda del plan.
   */
  resolvePaidOn(paidAt: Date | CivilPaidDay): Promise<string>;

  /**
   * DX-075/DX-110: el día civil (YYYY-MM-DD) de `now` en la zona de la sede
   * donde se va a registrar el abono (la misma de `resolvePaidOn`) y esa zona,
   * o `null` si la sede no tiene zona válida: no lanza, la validación del
   * abono cae entonces en la regla de 24 h.
   */
  siteToday(now: Date): Promise<SiteToday | null>;

  /**
   * G1-B: el formato de una sede de la clínica (la del dato, R12), para
   * pintar un importe en un mensaje. Sin formato o sin reloj, 409
   * `LOCATION_LOCALE_REQUIRED`: se pide solo al pintar (I4).
   */
  locationFormat(locationId: string): Promise<RegionalFormat>;

  /**
   * DX-517-bis: el texto propio de cada moneda de la clínica (vacío = el
   * código), para pintar un importe en un mensaje. Se pide solo al pintar.
   */
  clinicCurrencyTexts(): Promise<CurrencyTexts>;

  /**
   * The payment, or `null` if it is absent, soft-deleted (voided), or
   * belongs to another tenant (RLS makes those indistinguishable from
   * "absent").
   */
  findById(id: string): Promise<Payment | null>;

  /**
   * DX-389: el comprobante de un abono VIVO o anulado de esta clínica (RLS),
   * o `null` si el abono no existe (otra clínica incluida) o no tiene. La
   * clave del almacén solo la usa quien firma la URL.
   */
  findProof(paymentId: string): Promise<PaymentProofRecord | null>;

  /** DX-389: ¿alguna fila usa ya esa clave de almacén? (limpieza de huérfanos). */
  proofKeyInUse(key: string): Promise<boolean>;

  /**
   * The payment carrying this Idempotency-Key in the current tenant (RLS-
   * scoped), or `null` if none. Deliberately NOT filtered by `deletedAt`:
   * idempotency means "same request → same row" regardless of whether that row
   * was later voided, so a replay never creates a duplicate.
   */
  findByIdempotencyKey(
    idempotencyKey: string,
  ): Promise<IdempotentPayment | null>;

  /**
   * Active payments (`deletedAt: null`) for a plan, ordered by `paidAt` DESC.
   * NO limit on purpose (DX-043, DB-018): GetPlanBalanceUseCase sums this
   * list, and a truncated list would report a wrong balance.
   */
  listByPlan(treatmentPlanId: string): Promise<Payment[]>;

  /**
   * DX-044 (DB-007): lo que el saldo del plan necesita de sus abonos vivos, en
   * UNA consulta de abonos: los que están en la moneda del plan, SUMADOS en
   * la BD (`paidInPlanCurrency`, exacto en NUMERIC); los de otra moneda, uno
   * a uno (cada uno se convierte por su importe y puede quedar «sin tasa»),
   * en el orden de `listByPlan`. `count` = todos los abonos vivos.
   */
  balancePayments(
    treatmentPlanId: string,
    planCurrency: string,
  ): Promise<PlanBalancePayments>;

  /** Active payments (`deletedAt: null`) for a patient, ordered by `paidAt` DESC. */
  listByPatient(patientId: string): Promise<Payment[]>;

  /**
   * El abono ACTIVO (no anulado) con lo que decide si el actor puede anularlo,
   * o `null` si no existe, ya está anulado o es de otro tenant (RLS).
   */
  findVoidTarget(id: string): Promise<PaymentVoidTarget | null>;

  /**
   * Soft-delete (void): atomically sets `deletedAt` + the void audit
   * (`voidedById`, `voidedAt`, `voidReason`) ONLY if the row is currently
   * active (`deletedAt: null`) -- a single check-and-set, not a separate find
   * then update, so two concurrent voids of the same payment can't both "win"
   * (TOCTOU race). Returns `true` if this call actually voided the payment,
   * `false` if it was already voided or doesn't exist (never throws for that
   * case -- the use case decides 404). Never a hard delete.
   *
   * DX-390: a line of a split payment voids ALL its live lines and their
   * single receipt, in the same transaction (one receipt, one void).
   *
   * DX-215: in the SAME transaction, re-evaluates every KEPT payment promise
   * of the patient in the payment's currency that this payment counted for
   * (back to OPEN, or BROKEN after its day), audited with `audit`'s actor and
   * request.
   */
  softDelete(id: string, audit: PaymentVoidAudit): Promise<boolean>;

  /**
   * Abonos activos (de la sede activa, o de todas) cuyo `paidAt` cae en los
   * días civiles `from`..`to` (ambos inclusive) EN LA ZONA DE SU SEDE, con ese
   * día civil (`paidOn`) — lo que `GetPaymentsTotalsUseCase` necesita para la
   * métrica de ingresos del dashboard.
   */
  listReceivedInRange(
    params: ListPaymentsReceivedInRangeParams,
  ): Promise<ReceivedPayment[]>;

  /**
   * DX-044 (DB-007): lo mismo que `listReceivedInRange`, agregado en la BD
   * (ver `ReceivedPaymentGroup`): UNA consulta de abonos cuyas filas no
   * crecen con el número de abonos repetidos, sin traer las filas completas.
   */
  aggregateReceivedInRange(
    params: ListPaymentsReceivedInRangeParams,
  ): Promise<ReceivedPaymentGroup[]>;

  /**
   * La CAJA: una página de abonos activos del período (de la sede activa, o
   * de toda la clínica sin sede), con paciente/plan/sede resueltos en la misma
   * consulta, más el agregado por (moneda, método) del período entero. Página,
   * conteo y agregado van en UNA transacción REPEATABLE READ (misma foto para
   * todas las sentencias): los totales describen siempre el mismo universo que
   * las filas, aunque se registre un abono a la vez. Orden `paidAt` DESC,
   * `id` DESC.
   */
  listForCashRegister(
    params: ListCashRegisterParams,
  ): Promise<CashRegisterPage>;
}
