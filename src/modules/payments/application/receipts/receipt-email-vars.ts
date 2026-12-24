import type { PaymentMethod } from '@prisma/client';
import type { PaymentReceiptView } from '../../domain/entities/payment-receipt.entity';
import type { PaymentReceiptEmailVars } from '../../../notifications/email/domain/email-message';
import { civilDateIn } from '../../../../shared/time/civil-day';
import { documentText } from '../../../patients/domain/document-type';
import type { RegionalFormat } from '../../../../shared/format/regional-format';
import { moneyWithCode } from '../../../../shared/format/money-with-code';
import { changeRateText } from '../../domain/cash-change';
import type { PaymentRateUsed } from '../../domain/payment-exchange-rate';
import {
  currencyTextFor,
  type CurrencyTexts,
} from '../../../../shared/format/currency-text';

const METHOD_LABELS: Record<PaymentMethod, string> = {
  CASH: 'Efectivo',
  CARD: 'Tarjeta',
  TRANSFER: 'Transferencia',
  OTHER: 'Otro',
};

/** «Plan del …» o, en un abono contra el saldo migrado (DX-262), su concepto. */
function targetLabel(
  plan: PaymentReceiptView['snapshot']['plan'],
  opening: PaymentReceiptView['snapshot']['openingBalance'] | null,
  timeZone: string,
  fmt: RegionalFormat,
): string {
  if (!plan) {
    return opening
      ? `Saldo migrado · ${opening.concept} · corte ${fmt.civilDate(opening.asOfDate)}`
      : 'Saldo migrado';
  }
  const planDay = fmt.civilDate(
    civilDateIn(new Date(plan.createdAt), timeZone),
  );
  return plan.optionLabel
    ? `Plan del ${planDay} · ${plan.optionLabel}`
    : `Plan del ${planDay}`;
}

/** DX-390: el total en la moneda del plan o, sin él, la suma de las líneas. */
function splitAmountLabel(
  split: NonNullable<PaymentReceiptView['split']>,
  money: (amount: number, currency: string) => string,
): string {
  if (split.total.amount !== null) {
    return money(split.total.amount, split.total.currency);
  }
  return split.lines
    .map((line) => money(line.amount, line.currency))
    .join(' + ');
}

function lineMethodLabel(
  line: NonNullable<PaymentReceiptView['split']>['lines'][number],
): string {
  if (line.paymentMethodName) return line.paymentMethodName;
  return line.method ? METHOD_LABELS[line.method] : 'Sin especificar';
}

/**
 * Variables del email del recibo (DX-136), sacadas SOLO de la foto del
 * recibo: el email dice lo mismo que la pantalla y el papel. El documento va
 * enmascarado (la foto nunca lo tiene en claro) y nada clínico: ni notas, ni
 * tratamientos, solo el nombre del plan. `timeZone` es la de la sede del
 * recibo: el día del plan y el de la anulación son días civiles de esa sede
 * (no puede decir «anulado el 18» si allí aún es el 17). `fmt` es su formato
 * (G1-B): fechas e importes como los escribe esa sede; los importes, con el
 * código ISO de la moneda (DX-378) o el texto propio que la clínica le dio,
 * congelado en la foto (DX-517), con la misma función que el papel
 * (`moneyWithCode`, DX-521). Los demás emails no cambian. El título y la
 * leyenda congelados (DX-515) van también al email: sin ellos, como antes.
 */
export function receiptEmailVars(
  receipt: PaymentReceiptView,
  timeZone: string,
  fmt: RegionalFormat,
): PaymentReceiptEmailVars {
  const { snapshot } = receipt;
  const { clinic, patient, payment, plan, planBalance } = snapshot;
  const money = (amount: number, currency: string): string =>
    moneyWithCode(amount, currency, fmt, snapshot.currencyTexts);
  return {
    // Sin paciente no hay a quién enviarlo (422 antes): nunca sale vacío.
    patientName: patient?.fullName ?? '',
    reference: receipt.reference,
    legacy: receipt.legacy,
    locationName: snapshot.location.name,
    locationAddress: snapshot.location.address,
    fiscalLine: snapshot.fiscalDataPending
      ? null
      : `${clinic.legalName} · Id. fiscal ${clinic.taxId}`,
    // El nombre visible ya resuelto al leer el recibo (DX-327, R18).
    patientDocLabel: patient
      ? documentText(patient.docTypeName, patient.docNumberMasked)
      : null,
    // DX-390: un cobro dividido dice su total y sus formas de pago.
    amountLabel: receipt.split
      ? splitAmountLabel(receipt.split, money)
      : money(payment.amount, payment.currency),
    paidOnLabel: fmt.civilDate(payment.paidOn),
    methodLabel: receipt.split
      ? receipt.split.lines.map(lineMethodLabel).join(' + ')
      : payment.method
        ? METHOD_LABELS[payment.method]
        : 'Sin especificar',
    planLabel: snapshot.productSale
      ? `Productos · ${snapshot.productSale.lines
          .map(
            (line) => `${fmt.number(line.quantity, { max: 3 })} × ${line.name}`,
          )
          .join(', ')}`
      : targetLabel(plan, snapshot.openingBalance ?? null, timeZone, fmt),
    toOpeningBalance: Boolean(snapshot.openingBalance),
    balanceLabel: planBalance
      ? money(planBalance.balance, planBalance.currency)
      : null,
    cashierName: snapshot.cashier?.fullName ?? null,
    voided:
      receipt.voidedAt && receipt.voidReason
        ? {
            dateLabel: fmt.civilDate(civilDateIn(receipt.voidedAt, timeZone)),
            reason: receipt.voidReason,
          }
        : null,
    legalNotice: snapshot.legalNotice,
    // DX-515-bis: solo si la foto los tiene; las variables de antes no cambian.
    ...(snapshot.title ? { title: snapshot.title } : {}),
    ...(snapshot.legend ? { legend: snapshot.legend } : {}),
    // DX-570: igual, solo con vuelto.
    ...(snapshot.cashChange
      ? { cashChange: cashChangeVars(snapshot.cashChange, money, fmt) }
      : {}),
    // DX-586: solo si alguna tasa se congeló con su referencia.
    ...rateUsedVars(receipt, timeZone, fmt),
  };
}

const RATE_SOURCE_LABELS: Record<PaymentRateUsed['source'], string> = {
  AUTOMATIC: 'automática',
  MANUAL: 'manual',
  BCV: 'BCV',
};

/**
 * DX-586: «918,77 Bs. por USD (BCV, fecha valor 20/11/2026)»; sin fecha
 * valor, la fecha y hora de la cotización en la sede del recibo.
 */
export function rateUsedLabel(
  rate: PaymentRateUsed,
  timeZone: string,
  fmt: RegionalFormat,
  texts: CurrencyTexts | null | undefined,
): string {
  const label = (code: string) => currencyTextFor(texts, code) ?? code;
  const value = fmt.number(rate.rate, { min: 2, max: 2 });
  const when = rate.valueDate
    ? `fecha valor ${fmt.civilDate(rate.valueDate)}`
    : fmt.dateTime(new Date(rate.quotedAt), timeZone);
  return `${value} ${label(rate.currency)} por ${label(rate.unit)} (${RATE_SOURCE_LABELS[rate.source]}, ${when})`;
}

function rateUsedVars(
  receipt: PaymentReceiptView,
  timeZone: string,
  fmt: RegionalFormat,
): Pick<PaymentReceiptEmailVars, 'rateUsedLabels'> {
  const rates = receipt.split
    ? receipt.split.lines.map((line) => line.exchangeRate?.rateUsed ?? null)
    : [receipt.exchangeRate?.rateUsed ?? null];
  const labels = [
    ...new Set(
      rates.flatMap((rate) =>
        rate
          ? [rateUsedLabel(rate, timeZone, fmt, receipt.snapshot.currencyTexts)]
          : [],
      ),
    ),
  ];
  return labels.length > 0 ? { rateUsedLabels: labels } : {};
}

/** DX-570: recibido, aplicado y cada línea del vuelto, formateados. */
function cashChangeVars(
  change: NonNullable<PaymentReceiptView['snapshot']['cashChange']>,
  money: (amount: number, currency: string) => string,
  fmt: RegionalFormat,
): NonNullable<PaymentReceiptEmailVars['cashChange']> {
  return {
    tenderedLabel: money(change.tendered, change.currency),
    appliedLabel: money(change.applied, change.currency),
    changeLines: change.lines.map((line) => {
      const amount = money(line.amount, line.currency);
      if (!line.rate) return `${line.paymentMethodName} · ${amount}`;
      const rate = changeRateText(
        line.rate,
        line.currency,
        change.currency,
        (value) => fmt.number(value, { max: 4 }),
      );
      return `${line.paymentMethodName} · ${amount} (${money(line.equivalentAmount, change.currency)}; tasa ${rate} del ${fmt.civilDate(line.rate.date)})`;
    }),
    remainderLabel:
      change.remainderToCredit > 0
        ? money(change.remainderToCredit, change.currency)
        : null,
  };
}
