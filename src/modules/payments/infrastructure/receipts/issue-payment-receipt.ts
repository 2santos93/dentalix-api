import { readCurrencyTexts } from '../../../../shared/format/currency-text';
import { locationRegionalOrNull } from '../../../../shared/locations/location-regional';
import { Prisma } from '@prisma/client';
import {
  staffDisplayName,
  staffNameSelect,
} from '../../../../shared/staff/staff-display-name';
import {
  buildReceiptSnapshot,
  type ReceiptPlanBalance,
  type ReceiptSplitLine,
} from '../../domain/receipt-snapshot';
import { formatReceiptNumber } from '../../domain/receipt-number';
import { effectiveReceiptLegend } from '../../domain/receipt-settings';
import type { PaymentAdjustmentLine } from '../../domain/payment-adjustment-line';
import { readDocumentTypeNames } from '../../../patients/infrastructure/repositories/prisma-document-type-names.repository';
import type { PaymentCashChange } from '../../domain/cash-change';
import type { ReceiptCashChange } from '../../domain/receipt-snapshot';
import { collectedAmount } from '../../../payment-methods/domain/payment-adjustments';

/** DX-570: el vuelto como lo congela el recibo; `null` sin vuelto. */
export function receiptCashChangeOf(
  payment: Pick<
    ReceiptPaymentRow,
    'amount' | 'currency' | 'adjustments' | 'cashChange'
  >,
): ReceiptCashChange | null {
  const change = payment.cashChange;
  if (!change) return null;
  return {
    currency: payment.currency,
    tendered: change.tendered,
    applied: payment.amount,
    collected: collectedAmount(payment.amount, payment.adjustments ?? []),
    remainderToCredit: change.remainderToCredit,
    lines: change.lines.map((l) => ({
      line: l.line,
      paymentMethodName: l.paymentMethodName,
      method: l.method,
      currency: l.currency,
      amount: l.amount,
      reference: l.reference,
      equivalentAmount: l.equivalentAmount,
      rate: l.rate ? { ...l.rate } : null,
    })),
  };
}

const RECEIPT_PATIENT_SELECT = {
  id: true,
  firstName: true,
  lastName: true,
  documentType: true,
  docTypeLabel: true,
  docNumber: true,
} as const;

/** El abono recién insertado, en la misma transacción. */
export interface ReceiptPaymentRow {
  id: string;
  tenantId: string;
  locationId: string;
  /** Exactamente uno de los dos (DX-262). */
  treatmentPlanId: string | null;
  openingBalanceId: string | null;
  /** DX-579: la venta de productos (con ella `patientId` es `null`). */
  productSaleId: string | null;
  patientId: string | null;
  amount: number;
  currency: string;
  method: Prisma.PaymentGetPayload<Record<string, never>>['method'];
  /** DX-377: nombre del medio de pago y referencia, para el recibo. */
  paymentMethodName?: string | null;
  reference?: string | null;
  paidAt: Date;
  paidOn: string;
  createdById: string | null;
  /** DX-516: los ajustes por medio de pago congelados en el abono. */
  adjustments?: PaymentAdjustmentLine[];
  /**
   * DX-390: el cobro dividido cuyo recibo único emite su línea 1: todas sus
   * líneas y la moneda del plan del total.
   */
  split?: { lines: ReceiptSplitLine[]; planCurrency: string };
  /** DX-570: lo recibido y el vuelto del abono (`null`/ausente sin vuelto). */
  cashChange?: PaymentCashChange | null;
}

/**
 * Emite el recibo de caja de un abono (DX-136) DENTRO de la transacción que
 * lo inserta:
 *   1. lee clínica (y sus nombres de documento, DX-327), sede (y su serie),
 *      paciente, plan (o saldo migrado, DX-262) y quién cobró;
 *   2. avanza el contador de la serie con un UPSERT: la fila del contador
 *      queda bloqueada hasta el COMMIT, así que dos abonos simultáneos de la
 *      misma sede se ordenan (sin duplicados) y un rollback deshace el
 *      incremento (sin huecos);
 *   3. guarda el recibo con su foto inmutable.
 * Devuelve el número visible (`NOR-000123`). Los triggers de la BD repiten
 * las reglas (número = contador, serie = la de la sede, inmutable).
 */
export async function issuePaymentReceipt(
  tx: Prisma.TransactionClient,
  payment: ReceiptPaymentRow,
  planBalance: ReceiptPlanBalance | null,
): Promise<string> {
  const [location, tenant, names, planPatient, plan, opening, sale, cashier] =
    await Promise.all([
      tx.location.findFirstOrThrow({
        where: { id: payment.locationId },
        select: {
          id: true,
          name: true,
          address: true,
          receiptPrefix: true,
          // DX-515: la leyenda propia de la sede, si la tiene.
          receiptLegendOverride: true,
          receiptLegend: true,
          // DX-521: la región de la sede, para congelarla en la foto.
          timeZone: true,
          locale: true,
          hourCycle: true,
        },
      }),
      tx.tenant.findUniqueOrThrow({
        where: { id: payment.tenantId },
        // DX-515: título y leyenda del recibo de la clínica.
        // DX-517: y el texto propio de cada moneda.
        select: {
          name: true,
          receiptTitle: true,
          receiptLegend: true,
          currencyTexts: true,
          // DX-019: datos fiscales de la clínica, que la foto congela.
          legalName: true,
          taxId: true,
          taxIdLabel: true,
          fiscalAddress: true,
        },
      }),
      // DX-524: el nombre de la sede del abono, congelado en la foto.
      readDocumentTypeNames(tx, payment.tenantId, payment.locationId),
      payment.patientId
        ? tx.patient.findFirstOrThrow({
            where: { id: payment.patientId },
            select: RECEIPT_PATIENT_SELECT,
          })
        : Promise.resolve(null),
      payment.treatmentPlanId
        ? tx.treatmentPlan.findFirstOrThrow({
            where: { id: payment.treatmentPlanId },
            select: { id: true, optionLabel: true, createdAt: true },
          })
        : Promise.resolve(null),
      payment.openingBalanceId
        ? tx.openingBalance.findFirstOrThrow({
            where: { id: payment.openingBalanceId },
            select: { id: true, concept: true, asOfDate: true },
          })
        : Promise.resolve(null),
      payment.productSaleId
        ? tx.productSale.findFirstOrThrow({
            where: { id: payment.productSaleId },
            select: {
              id: true,
              currency: true,
              patient: { select: RECEIPT_PATIENT_SELECT },
              lines: {
                select: {
                  name: true,
                  unit: true,
                  quantity: true,
                  unitPrice: true,
                  amount: true,
                },
                orderBy: { position: 'asc' },
              },
            },
          })
        : Promise.resolve(null),
      payment.createdById
        ? tx.user.findUnique({
            where: { id: payment.createdById },
            select: { id: true, ...staffNameSelect(payment.tenantId) },
          })
        : Promise.resolve(null),
    ]);
  // DX-579: una venta de mostrador puede no tener paciente.
  const patient = planPatient ?? sale?.patient ?? null;
  if (!location.receiptPrefix) {
    // El trigger de `locations` la pone al crear la sede y la migración la
    // rellenó en las existentes: llegar aquí es un fallo de despliegue.
    throw new Error('La sede del abono no tiene serie de recibos');
  }
  const seriesPrefix = location.receiptPrefix;

  const [{ lastNumber }] = await tx.$queryRaw<{ lastNumber: number }[]>`
    INSERT INTO "payment_receipt_counters" ("tenantId", "seriesPrefix", "lastNumber")
    VALUES (${payment.tenantId}::uuid, ${seriesPrefix}, 1)
    ON CONFLICT ("tenantId", "seriesPrefix")
    DO UPDATE SET "lastNumber" = "payment_receipt_counters"."lastNumber" + 1
    RETURNING "lastNumber"`;

  const snapshot = buildReceiptSnapshot(
    {
      // DX-019: razón social, identificador (con el nombre que le da la
      // clínica) y dirección fiscal. Sin razón social o sin identificador, el
      // recibo dice «Datos fiscales pendientes».
      clinic: {
        name: tenant.name,
        legalName: tenant.legalName,
        taxId: tenant.taxId,
        taxIdLabel: tenant.taxIdLabel,
        address: tenant.fiscalAddress,
      },
      location: {
        id: location.id,
        name: location.name,
        address: location.address,
      },
      patient: patient && {
        id: patient.id,
        firstName: patient.firstName,
        lastName: patient.lastName,
        docType: patient.documentType,
        docTypeLabel: patient.docTypeLabel,
        docNumber: patient.docNumber,
      },
      payment: {
        id: payment.id,
        amount: payment.amount,
        currency: payment.currency,
        method: payment.method,
        paymentMethodName: payment.paymentMethodName ?? null,
        reference: payment.reference ?? null,
        paidAt: payment.paidAt,
        paidOn: payment.paidOn,
        adjustments: payment.adjustments,
      },
      plan,
      openingBalance: opening
        ? {
            id: opening.id,
            concept: opening.concept,
            asOfDate: opening.asOfDate.toISOString().slice(0, 10),
          }
        : null,
      productSale: sale && {
        id: sale.id,
        currency: sale.currency,
        lines: sale.lines.map((line) => ({
          name: line.name,
          unit: line.unit,
          quantity: line.quantity.toNumber(),
          unitPrice: line.unitPrice.toNumber(),
          amount: line.amount.toNumber(),
        })),
      },
      planBalance,
      // SEC-015-bis: la foto congela el nombre visible en la clínica.
      cashier: cashier
        ? { id: cashier.id, fullName: staffDisplayName(cashier) }
        : null,
      split: payment.split ?? null,
      // DX-570: recibido, aplicado y vuelto, con su tasa y su día.
      cashChange: receiptCashChangeOf(payment),
      // DX-515: se congelan en la foto; sin configurar, la foto es la de antes.
      texts: {
        title: tenant.receiptTitle,
        legend: effectiveReceiptLegend(
          { title: tenant.receiptTitle, legend: tenant.receiptLegend },
          {
            override: location.receiptLegendOverride,
            legend: location.receiptLegend,
          },
        ),
      },
      // DX-517: se congela en la foto; sin textos propios, la foto es la de antes.
      currencyTexts: readCurrencyTexts(tenant.currencyTexts),
      // DX-521: zona, locale y reloj de la sede al emitir; `null` si no los
      // tiene válidos (la foto sale sin ellos y la lectura usa los de hoy).
      regional: locationRegionalOrNull(location),
    },
    // El nombre visible queda congelado en la foto (DX-327, R18).
    names,
  );

  await tx.paymentReceipt.create({
    data: {
      tenantId: payment.tenantId,
      locationId: payment.locationId,
      paymentId: payment.id,
      seriesPrefix,
      number: lastNumber,
      issuedById: payment.createdById,
      snapshot: snapshot as unknown as Prisma.InputJsonObject,
    },
  });
  return formatReceiptNumber(seriesPrefix, lastNumber);
}
