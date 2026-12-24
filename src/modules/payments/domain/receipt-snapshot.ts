import type { SoldLine } from './product-sale';
import type { DocumentType, PaymentMethod } from '@prisma/client';
import { maskDocument } from '../../../shared/privacy/mask-document';
import { splitTotal } from './split-payment';
import {
  documentTypeName,
  type ClinicDocumentTypeNames,
} from '../../patients/domain/document-type';
import { docTypeFromStored } from '../../patients/domain/legacy-document-codes';
import type { ReceiptTexts } from './receipt-settings';
import type { PaymentAdjustmentLine } from './payment-adjustment-line';
import type { CurrencyTexts } from '../../../shared/format/currency-text';
import type { LocationRegionalSettings } from '../../../shared/locations/location-regional';

/** Pie legal por defecto del recibo de caja (DX-136). */
export const RECEIPT_LEGAL_NOTICE = 'Este documento no es factura';

/**
 * Datos fiscales de la clínica (DX-019), congelados al emitir. `taxIdLabel`:
 * el nombre que la clínica da a su identificador; solo está en la foto si
 * había identificador y nombre propio (sin él, la web pone el genérico), así
 * que la foto de una clínica sin configurar es la de siempre.
 */
export interface ReceiptClinicData {
  name: string;
  legalName: string | null;
  taxId: string | null;
  taxIdLabel?: string;
  address: string | null;
}

/** Lo que lee el emisor de la clínica (`taxIdLabel` null = el genérico). */
export interface ReceiptClinicInput {
  name: string;
  legalName: string | null;
  taxId: string | null;
  taxIdLabel?: string | null;
  address: string | null;
}

export interface ReceiptLocationData {
  id: string;
  name: string;
  address: string | null;
}

export interface ReceiptPlanBalance {
  currency: string;
  billable: number;
  paid: number;
  balance: number;
}

/** Saldo migrado del recibo (DX-262): concepto y fecha de corte (AAAA-MM-DD). */
export interface ReceiptOpeningBalance {
  id: string;
  concept: string;
  asOfDate: string;
}

/**
 * DX-390: una forma de pago de un cobro dividido, tal como sale en su recibo
 * único. `equivalentAmount`: la línea en la moneda del plan con su tasa
 * congelada al emitir; `null` si quedó «sin tasa».
 */
export interface ReceiptSplitLine {
  paymentId: string;
  line: number;
  amount: number;
  currency: string;
  method: PaymentMethod | null;
  paymentMethodName: string | null;
  reference: string | null;
  equivalentAmount: number | null;
  /**
   * DX-516: los ajustes por medio de pago de esta línea (su propio medio),
   * solo si los tiene: sin ajustes, la línea es la de antes.
   */
  adjustments?: PaymentAdjustmentLine[];
}

/**
 * DX-390: las formas de pago del cobro y su total en la moneda del plan
 * (`amount` `null` si alguna línea quedó «sin tasa» al emitir).
 */
export interface ReceiptSplit {
  lines: ReceiptSplitLine[];
  total: { currency: string; amount: number | null };
}

/**
 * DX-570: una línea del vuelto tal como sale en el recibo: medio, moneda,
 * importe, referencia, su equivalente en la moneda del abono y la tasa del
 * día con que se convirtió (`null` en la misma moneda).
 */
export interface ReceiptChangeLine {
  line: number;
  paymentMethodName: string;
  method: PaymentMethod;
  currency: string;
  amount: number;
  reference: string | null;
  equivalentAmount: number;
  rate: {
    fromPerBase: number;
    toPerBase: number;
    source: string;
    date: string;
  } | null;
}

/**
 * DX-570: recibido, aplicado y vuelto de un cobro en efectivo. `applied` es
 * lo acreditado al plan (el importe, con el resto confirmado ya dentro);
 * `collected`, lo cobrado (importe ± ajustes, DX-516); `remainderToCredit`,
 * la diferencia no devuelta que se sumó al abono (0 si nada). Recibido =
 * cobrado + Σ equivalentes del vuelto.
 */
export interface ReceiptCashChange {
  currency: string;
  tendered: number;
  applied: number;
  collected: number;
  remainderToCredit: number;
  lines: ReceiptChangeLine[];
}

/** DX-579: la venta de productos del recibo, con lo vendido a su precio. */
export interface ReceiptProductSale {
  id: string;
  /** La moneda de los precios (la del cobro puede ser otra). */
  currency: string;
  lines: SoldLine[];
}

/** Lo que se lee, en la transacción del abono, para congelar el recibo. */
export interface ReceiptSnapshotInput {
  clinic: ReceiptClinicInput;
  location: ReceiptLocationData;
  patient: {
    id: string;
    firstName: string;
    lastName: string;
    docType: DocumentType;
    /** DX-327: nombre libre del documento (R7); null = sin etiqueta. */
    docTypeLabel: string | null;
    docNumber: string | null;
  } | null;
  payment: {
    id: string;
    amount: number;
    currency: string;
    method: PaymentMethod | null;
    /** DX-377: nombre del medio de pago y referencia (null = sin ellos). */
    paymentMethodName?: string | null;
    reference?: string | null;
    paidAt: Date;
    paidOn: string;
    /** DX-516: los ajustes congelados en el abono (vacío o ausente: ninguno). */
    adjustments?: PaymentAdjustmentLine[];
  };
  /** Plan del abono; `null` si es contra un saldo migrado (DX-262). */
  plan: { id: string; optionLabel: string | null; createdAt: Date } | null;
  /** Saldo migrado del abono (DX-262); `null`/ausente si es a un plan. */
  openingBalance?: ReceiptOpeningBalance | null;
  /** DX-579: la venta de productos que cobra; entonces `patient` puede faltar. */
  productSale?: ReceiptProductSale | null;
  /**
   * Saldo del destino tras el abono, en su moneda (el plan; o el saldo
   * migrado, con `billable` = su importe); null si no se pudo calcular.
   */
  planBalance: ReceiptPlanBalance | null;
  cashier: { id: string; fullName: string } | null;
  /** DX-390: las líneas de un cobro dividido (ausente en un abono suelto). */
  split?: { lines: ReceiptSplitLine[]; planCurrency: string } | null;
  /** DX-570: lo recibido y el vuelto (ausente o `null` sin vuelto). */
  cashChange?: ReceiptCashChange | null;
  /**
   * DX-515: título y leyenda configurados al emitir (la leyenda, ya resuelta
   * entre la de la clínica y la de la sede). Ausente o `null` = sin ellos.
   */
  texts?: ReceiptTexts | null;
  /** DX-517: texto propio de cada moneda de la clínica al emitir. Vacío o ausente = ninguno. */
  currencyTexts?: CurrencyTexts | null;
  /**
   * DX-521: zona, locale y reloj de la sede al emitir (`locationRegionalOrNull`);
   * `null` o ausente si la sede no tenía los tres ajustes válidos.
   */
  regional?: LocationRegionalSettings | null;
}

/**
 * Foto inmutable del recibo (`payment_receipts.snapshot`, jsonb). Se guarda
 * al emitir y nunca cambia (trigger): reimprimir o reenviar muestra estos
 * datos aunque después cambien la clínica, la sede, el paciente o el saldo.
 * El documento del paciente va SIEMPRE enmascarado; las fechas, en ISO.
 */
export interface ReceiptSnapshot {
  version: 1;
  clinic: ReceiptClinicData;
  location: ReceiptLocationData;
  /** Falta la razón social o el identificador fiscal: el recibo dice «Datos fiscales pendientes». */
  fiscalDataPending: boolean;
  /**
   * DX-327 (R6 y R18): las fotos llevan el tipo genérico, la etiqueta y el
   * nombre visible congelado. Las emitidas antes de la migración
   * 20261110130000 llevan además (o solo, las anteriores a DX-327) el código
   * anterior en `docType`; la foto es inmutable y no se reescribe. Se lee
   * SIEMPRE con `receiptPatientView`.
   */
  patient: {
    id: string;
    fullName: string;
    docType?: string;
    documentType?: DocumentType;
    docTypeLabel?: string | null;
    docTypeName?: string;
    docNumberMasked: string | null;
  } | null;
  payment: {
    id: string;
    amount: number;
    currency: string;
    method: PaymentMethod | null;
    /** DX-377: ausentes en los recibos anteriores. */
    paymentMethodName?: string | null;
    reference?: string | null;
    paidAt: string;
    paidOn: string;
    /**
     * DX-516: los ajustes por medio de pago del abono (impuesto, recargo o
     * descuento), con su base y su importe. AUSENTE si no tiene ninguno (la
     * foto es la de antes) y en un cobro dividido (van en cada línea).
     * Lo cobrado = importe + impuestos + recargos − descuentos.
     */
    adjustments?: PaymentAdjustmentLine[];
  };
  /** `null` en un abono contra un saldo migrado (DX-262). */
  plan: { id: string; optionLabel: string | null; createdAt: string } | null;
  /** Saldo migrado (DX-262); ausente en los recibos anteriores. */
  openingBalance?: ReceiptOpeningBalance | null;
  /** DX-579: lo vendido; AUSENTE si no es una venta de productos. */
  productSale?: ReceiptProductSale;
  planBalance: ReceiptPlanBalance | null;
  cashier: { id: string; fullName: string } | null;
  /**
   * DX-390: el cobro dividido del recibo, con todas sus formas de pago y el
   * total en la moneda del plan. Ausente o `null` en un abono suelto y en los
   * recibos anteriores; `payment` es entonces su línea 1.
   */
  split?: ReceiptSplit | null;
  /**
   * DX-570: recibido, aplicado y vuelto de un cobro en efectivo, con la tasa
   * y el día de cada línea. AUSENTE sin vuelto (la foto es la de antes).
   */
  cashChange?: ReceiptCashChange;
  legalNotice: string;
  /**
   * DX-515: el título del recibo que configuró la clínica, congelado al
   * emitir. AUSENTE si no tenía (la web pone «Recibo de caja»): la foto de
   * una clínica sin título es la misma de antes de DX-515.
   */
  title?: string;
  /**
   * DX-515: la leyenda de la clínica o de la sede, congelada al emitir.
   * AUSENTE si no había: el recibo no imprime nada y reimprimir un recibo
   * anterior no la añade aunque la clínica la configure después.
   */
  legend?: string;
  /**
   * DX-517: el texto propio de cada moneda que tenía la clínica al emitir
   * ({«VES»: «Bs.»}), con el que se pintan los importes del recibo y de su
   * email. AUSENTE si no tenía ninguno: la foto es la de antes y reimprimir
   * un recibo anterior no cambia sus importes aunque la clínica lo configure
   * después.
   */
  currencyTexts?: CurrencyTexts;
  /**
   * DX-521: zona, locale (canónico) y reloj de la sede al emitir, con los que
   * se pintan las fechas y los importes del recibo y de su email. AUSENTE si
   * la sede no tenía los tres ajustes válidos, y en las fotos anteriores: la
   * foto es inmutable y no se reescribe; la lectura usa entonces los ajustes
   * de hoy de la sede (`PaymentReceiptView.regional`). Cambiar la zona de la
   * sede después NO cambia un recibo que ya la congeló.
   */
  regional?: LocationRegionalSettings;
}

const blankToNull = (value: string | null): string | null =>
  value?.trim() ? value.trim() : null;

/**
 * Los datos fiscales de la clínica como salen en el recibo (DX-019): en
 * blanco = `null`, y `taxIdLabel` solo con identificador y nombre propio.
 * DX-401: el resumen de abonos los pinta con la misma regla.
 */
export function receiptClinicData(
  input: ReceiptClinicInput,
): ReceiptClinicData {
  const taxId = blankToNull(input.taxId);
  const taxIdLabel = blankToNull(input.taxIdLabel ?? null);
  return {
    name: input.name,
    legalName: blankToNull(input.legalName),
    taxId,
    // Clave opcional: sin identificador o sin nombre propio no va en la foto.
    ...(taxId !== null && taxIdLabel !== null ? { taxIdLabel } : {}),
    address: blankToNull(input.address),
  };
}

/**
 * `clinicNames`: los nombres locales de la clínica al emitir (R16); el
 * nombre visible queda congelado en la foto (R18).
 */
export function buildReceiptSnapshot(
  input: ReceiptSnapshotInput,
  clinicNames: ClinicDocumentTypeNames,
): ReceiptSnapshot {
  const clinic = receiptClinicData(input.clinic);
  return {
    version: 1,
    clinic,
    location: {
      id: input.location.id,
      name: input.location.name,
      address: blankToNull(input.location.address),
    },
    fiscalDataPending: clinic.legalName === null || clinic.taxId === null,
    patient: input.patient && {
      id: input.patient.id,
      fullName: `${input.patient.firstName.trim()} ${input.patient.lastName.trim()}`,
      documentType: input.patient.docType,
      docTypeLabel: input.patient.docTypeLabel,
      docTypeName: documentTypeName(
        input.patient.docType,
        input.patient.docTypeLabel,
        clinicNames,
      ),
      docNumberMasked: maskDocument(input.patient.docNumber),
    },
    payment: {
      id: input.payment.id,
      amount: input.payment.amount,
      currency: input.payment.currency,
      method: input.payment.method,
      paymentMethodName: input.payment.paymentMethodName ?? null,
      reference: input.payment.reference ?? null,
      paidAt: input.payment.paidAt.toISOString(),
      paidOn: input.payment.paidOn,
      // DX-516: solo si los tiene y no es un cobro dividido (van por línea).
      ...(!input.split && (input.payment.adjustments?.length ?? 0) > 0
        ? { adjustments: input.payment.adjustments }
        : {}),
    },
    plan: input.plan
      ? {
          id: input.plan.id,
          optionLabel: input.plan.optionLabel,
          createdAt: input.plan.createdAt.toISOString(),
        }
      : null,
    openingBalance: input.openingBalance ?? null,
    ...(input.productSale ? { productSale: input.productSale } : {}),
    planBalance: input.planBalance,
    cashier: input.cashier,
    ...(input.split ? { split: receiptSplit(input.split) } : {}),
    // DX-570: solo con vuelto.
    ...(input.cashChange ? { cashChange: input.cashChange } : {}),
    legalNotice: RECEIPT_LEGAL_NOTICE,
    // DX-515: solo si están configurados, para no cambiar la foto de antes.
    ...(input.texts?.title ? { title: input.texts.title } : {}),
    ...(input.texts?.legend ? { legend: input.texts.legend } : {}),
    // DX-517: igual, solo si la clínica tiene alguno.
    ...(input.currencyTexts && Object.keys(input.currencyTexts).length > 0
      ? { currencyTexts: { ...input.currencyTexts } }
      : {}),
    // DX-521: igual, solo si la sede tenía su región completa y válida.
    ...(input.regional ? { regional: { ...input.regional } } : {}),
  };
}

/** DX-390: las líneas y su total al céntimo (`null` si alguna no tiene tasa). */
function receiptSplit(split: {
  lines: ReceiptSplitLine[];
  planCurrency: string;
}): ReceiptSplit {
  const equivalents = split.lines.map((line) => line.equivalentAmount);
  return {
    lines: split.lines,
    total: { currency: split.planCurrency, amount: splitTotal(equivalents) },
  };
}

/**
 * La foto tal como sale de la BD (jsonb). Solo se escribe con
 * `buildReceiptSnapshot`; si la versión no es la conocida es un fallo de
 * despliegue y no se muestra un recibo a medias.
 */
export function parseReceiptSnapshot(value: unknown): ReceiptSnapshot {
  if (
    typeof value !== 'object' ||
    value === null ||
    (value as { version?: unknown }).version !== 1
  ) {
    throw new Error('Foto de recibo con una versión desconocida');
  }
  return value as ReceiptSnapshot;
}

/** El paciente del recibo tal como se muestra, se imprime y se envía. */
export interface ReceiptPatientView {
  id: string;
  fullName: string;
  docType: DocumentType;
  docTypeLabel: string | null;
  /** «{docTypeName} {docNumberMasked}» es lo que pintan la web y el email. */
  docTypeName: string;
  docNumberMasked: string | null;
}

/**
 * La foto del recibo con su paciente ya leído (`receiptPatientView`). Sin
 * `regional` (DX-521, PF3): se sirve solo el de nivel superior de la vista.
 */
export type ReceiptViewSnapshot = Omit<
  ReceiptSnapshot,
  'patient' | 'regional'
> & {
  /** `null` en una venta de productos sin paciente (DX-579). */
  patient: ReceiptPatientView | null;
};

/**
 * DX-327 (R6 y R18): una foto nueva da su nombre visible congelado; una
 * anterior solo guardó el código, que se traduce a su tipo genérico SIN
 * etiqueta y se pinta con el nombre local de hoy de la clínica, o el
 * genérico. Un código desconocido es un fallo de despliegue: lanza.
 */
export function receiptPatientView(
  snapshot: ReceiptSnapshot,
  clinicNames: ClinicDocumentTypeNames,
): ReceiptPatientView | null {
  const { patient } = snapshot;
  if (!patient) return null;
  const docType = docTypeFromStored(
    String(patient.documentType ?? patient.docType),
  );
  const docTypeLabel = patient.docTypeLabel ?? null;
  return {
    id: patient.id,
    fullName: patient.fullName,
    docType,
    docTypeLabel,
    docTypeName:
      patient.docTypeName ??
      documentTypeName(docType, docTypeLabel, clinicNames),
    docNumberMasked: patient.docNumberMasked,
  };
}
