import {
  BadRequestException,
  Inject,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { ClinicRole } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import {
  CURRENCY_DIGITS_CATALOG,
  type CurrencyDigitsCatalog,
} from '../../../shared/money/currency-digits';
import { round2 } from '../../../shared/money/money';
import { IDEMPOTENCY_KEY_INVALID_MESSAGE } from '../../../shared/validation/idempotency-key';
import type { AuditRequestContext } from '../../audit/domain/audit-request-context';
import {
  CashChangePreparer,
  hasCashChange,
  type CashChangeLineRequest,
} from '../../payments/application/cash-change-preparer';
import type { CompletedProof } from '../../payments/application/payment-proof-uploads';
import {
  PaymentProofs,
  attachmentOf,
} from '../../payments/application/payment-proofs';
import {
  RecordPaymentUseCase,
  UUID_RE,
  type PreparedPaymentLine,
} from '../../payments/application/use-cases/record-payment.use-case';
import {
  assertDistinctReferences,
  withReferenceLine,
} from '../../payments/application/use-cases/record-split-payment.use-case';
import {
  PAYMENT_CLOCK,
  type PaymentClock,
} from '../../payments/application/use-cases/void-payment.use-case';
import type { PaymentCashChange } from '../../payments/domain/cash-change';
import type { Payment } from '../../payments/domain/entities/payment.entity';
import {
  IDEMPOTENCY_KEY_REUSED_MESSAGE,
  PRODUCT_SALE_TARGET_KEY,
  isSameRequest,
  productSaleRequestFingerprint,
} from '../../payments/domain/idempotency';
import { collectedAmount } from '../../payment-methods/domain/payment-adjustments';
import { PROOF_DUPLICATE_LINES_MESSAGE } from '../../payments/domain/payment-proof';
import {
  PAYMENT_REPOSITORY,
  type CreatePaymentRepoInput,
  type PaymentRepository,
} from '../../payments/domain/ports/payment-repository.port';
import {
  PRODUCT_SALE_REPOSITORY,
  type ProductSaleRepository,
} from '../domain/product-sale-repository.port';
import {
  SALE_CHANGE_SPLIT_MESSAGE,
  SALE_DUPLICATE_ITEM_MESSAGE,
  SALE_LINES_COUNT_MESSAGE,
  SALE_MAX_LINES,
  SALE_MAX_PAYMENTS,
  SALE_MIXED_CURRENCIES_MESSAGE,
  SALE_PATIENT_NOT_FOUND_MESSAGE,
  SALE_PAYMENTS_COUNT_MESSAGE,
  SALE_PRODUCT_NOT_FOUND_MESSAGE,
  coversTotal,
  priceLines,
  type SaleLine,
  type SaleProduct,
} from '../domain/product-sale-rules';
import {
  amountMismatch,
  productNotForSale,
  rateUnavailable,
} from './product-sale-errors';

export interface ProductSalePaymentInput {
  amount: number;
  currency: string;
  paymentMethodId: string;
  reference?: string;
  duplicateReferenceReason?: string;
  proofUploadId?: string;
}

export interface RecordProductSaleInput {
  patientId?: string | null;
  lines: { itemId: string; quantity: number }[];
  payments: ProductSalePaymentInput[];
  /** Lo recibido y el vuelto, solo con una forma de pago en efectivo. */
  tendered?: number;
  change?: CashChangeLineRequest[];
  /** ADMIN: vender aunque no queden existencias (sin lotes). */
  confirmNegativeStock?: boolean;
  notes?: string;
}

export interface ProductSaleResult {
  /** El id del cobro: su abono, o el de la línea 1 si va dividido. */
  id: string;
  saleId: string;
  receiptNumber: string | null;
  currency: string;
  payments: Payment[];
}

type PricedProduct = SaleProduct & {
  salePrice: number;
  salePriceCurrency: string;
};

/**
 * DX-579: vender productos de mostrador. Cobra con las MISMAS piezas que un
 * abono (medio y referencia, tasa del día, comprobante, vuelto, caja, recibo
 * numerado) y, en la transacción del cobro, guarda la venta y saca las
 * existencias: o queda todo o no queda nada. Se cobra entera al venderla.
 */
@Injectable()
export class RecordProductSaleUseCase {
  constructor(
    @Inject(PRODUCT_SALE_REPOSITORY)
    private readonly sales: ProductSaleRepository,
    @Inject(PAYMENT_REPOSITORY)
    private readonly payments: PaymentRepository,
    private readonly recordPayment: RecordPaymentUseCase,
    private readonly cashChange: CashChangePreparer,
    private readonly proofs: PaymentProofs,
    @Inject(PAYMENT_CLOCK)
    private readonly now: PaymentClock,
    @Inject(CURRENCY_DIGITS_CATALOG)
    private readonly digits: CurrencyDigitsCatalog,
  ) {}

  async execute(
    input: RecordProductSaleInput,
    audit: AuditRequestContext,
    idempotencyKey?: string,
  ): Promise<ProductSaleResult> {
    const key = idempotencyKey?.trim() || undefined;
    const fingerprint = productSaleRequestFingerprint(input);
    if (key !== undefined) {
      if (!UUID_RE.test(key)) {
        throw new BadRequestException(IDEMPOTENCY_KEY_INVALID_MESSAGE);
      }
      const replay = await this.replay(key, fingerprint);
      if (replay) return replay;
    }
    assertShape(input);
    const withChange = hasCashChange(input);
    if (withChange) this.cashChange.assertShape(input);

    const { lines, total, currency } = await this.price(input.lines);
    const patientId = input.patientId ?? null;
    if (patientId !== null && !(await this.sales.patientExists(patientId))) {
      throw new NotFoundException(SALE_PATIENT_NOT_FOUND_MESSAGE);
    }

    const currencies: string[] = [];
    for (const payment of input.payments) {
      currencies.push(await this.recordPayment.validCurrency(payment));
    }
    await this.recordPayment.assertAcceptedCurrencies(currencies);
    // Se vende ahora: sin fecha elegida, no hay ventas de otro día.
    const paidAt = this.now();
    const prepared: PreparedPaymentLine[] = [];
    for (const [index, payment] of input.payments.entries()) {
      try {
        prepared.push(
          await this.recordPayment.prepareLine(
            { currency },
            payment,
            currencies[index],
            paidAt,
          ),
        );
      } catch (error) {
        throw withReferenceLine(error, index);
      }
    }
    assertDistinctReferences(prepared);
    await this.assertCovers(
      total,
      currency,
      input.payments,
      currencies,
      prepared,
    );

    let change: PaymentCashChange | null = null;
    if (withChange) {
      const { method, paidOn } = prepared[0];
      const { amount } = input.payments[0];
      // Sin saldo a favor donde dejar un resto: o cuadra el vuelto, o 422.
      ({ change } = await this.cashChange.prepare(
        { tendered: input.tendered, change: input.change },
        {
          amount,
          currency: currencies[0],
          method: method.method,
          collected: collectedAmount(amount, method.adjustments),
          hasAdjustments: method.adjustments.length > 0,
          paidOn,
        },
      ));
    }

    const saleId = randomUUID();
    const isAdmin = audit.actor.role === ClinicRole.ADMIN;
    const productSale = {
      id: saleId,
      currency,
      saveInTx: (
        tx: Parameters<ProductSaleRepository['saveInTx']>[0],
        locationId: string,
      ) =>
        this.sales.saveInTx(
          tx,
          locationId,
          {
            id: saleId,
            patientId,
            currency,
            total,
            lines,
            allowNegativeStock: isAdmin && input.confirmNegativeStock === true,
            canAllowNegativeStock: isAdmin,
          },
          audit,
        ),
    };

    const completed: (CompletedProof | null)[] = [];
    let saved = false;
    try {
      for (const { method } of prepared) {
        completed.push(
          await this.proofs.complete(method.proofUploadId, audit.actor.userId),
        );
      }
      const rows = input.payments.map(
        (payment, index): CreatePaymentRepoInput => {
          const { method, paidOn, frozenRate, converted } = prepared[index];
          return {
            treatmentPlanId: null,
            openingBalanceId: null,
            patientId: null,
            productSale: index === 0 ? productSale : { id: saleId, currency },
            amount: payment.amount,
            currency: currencies[index],
            paidAt,
            method: method.method,
            paymentMethodId: method.paymentMethodId,
            reference: method.reference,
            referenceNormalized: method.referenceNormalized,
            duplicateReferenceReason: method.duplicateReferenceReason,
            adjustments: method.adjustments,
            proof: attachmentOf(completed[index]),
            notes: input.notes,
            createdById: audit.actor.userId,
            receiptPlanBalance: null,
            planAmount:
              converted === null
                ? null
                : {
                    planCurrency: currency,
                    amount: converted,
                    rateDate: paidOn,
                  },
            frozenRate,
            cashChange: index === 0 ? change : null,
          };
        },
      );
      const requestFingerprint = key === undefined ? undefined : fingerprint;
      const result =
        rows.length === 1
          ? resultOf([
              await this.payments.create({
                ...rows[0],
                idempotencyKey: key,
                requestFingerprint,
              }),
            ])
          : resultOf(
              (
                await this.payments.createSplit({
                  lines: rows,
                  idempotencyKey: key,
                  requestFingerprint,
                  receiptPlanBalance: null,
                })
              ).payments,
            );
      saved = true;
      return {
        ...result,
        payments: result.payments.map((payment, index) => ({
          ...payment,
          duplicateReferenceOf: prepared[index].method.duplicateReferenceOf,
        })),
      };
    } catch (error) {
      // Doble clic con lo último que quedaba: la segunda petición encuentra
      // los artículos ya vendidos por la primera. Es la misma venta.
      const replay = key && (await this.replay(key, fingerprint));
      if (replay) return replay;
      throw error;
    } finally {
      await this.proofs.settle(completed, saved);
    }
  }

  private async price(
    requested: RecordProductSaleInput['lines'],
  ): Promise<{ lines: SaleLine[]; total: number; currency: string }> {
    const found = await this.sales.findProducts(requested.map((l) => l.itemId));
    const byId = new Map(found.map((p) => [p.id, p]));
    const products = new Map<string, PricedProduct>();
    for (const { itemId } of requested) {
      const product = byId.get(itemId);
      if (!product) throw new NotFoundException(SALE_PRODUCT_NOT_FOUND_MESSAGE);
      if (!isPriced(product)) throw productNotForSale(product.name);
      products.set(itemId, product);
    }
    const [currency, ...others] = new Set(
      [...products.values()].map((p) => p.salePriceCurrency),
    );
    if (others.length > 0) {
      throw new BadRequestException(SALE_MIXED_CURRENCIES_MESSAGE);
    }
    return { ...priceLines(requested, products), currency };
  }

  private async assertCovers(
    total: number,
    currency: string,
    payments: readonly ProductSalePaymentInput[],
    currencies: readonly string[],
    prepared: readonly PreparedPaymentLine[],
  ): Promise<void> {
    const table = await this.digits.table([currency, ...currencies]);
    const collected = prepared.map(({ converted }, index) => {
      if (converted === null)
        throw rateUnavailable(currencies[index], currency);
      return {
        amount: payments[index].amount,
        currency: currencies[index],
        converted,
        unit: 10 ** -table.roundingDigits(currencies[index]),
      };
    });
    if (!coversTotal(total, currency, collected)) {
      throw amountMismatch(
        currency,
        total,
        round2(collected.reduce((sum, line) => sum + line.converted, 0)),
        table.roundingDigits(currency),
      );
    }
  }

  /** La venta ya registrada con esta clave; 422 si la clave es de otra cosa. */
  private async replay(
    key: string,
    fingerprint: string,
  ): Promise<ProductSaleResult | null> {
    const existing = await this.payments.findByIdempotencyKey(key);
    if (!existing) return null;
    if (!isSameRequest(existing, PRODUCT_SALE_TARGET_KEY, fingerprint)) {
      throw new UnprocessableEntityException(IDEMPOTENCY_KEY_REUSED_MESSAGE);
    }
    const { payment } = existing;
    const split = payment.splitId
      ? await this.payments.findSplit(payment.splitId)
      : null;
    return resultOf(split?.payments ?? [payment]);
  }
}

function resultOf(payments: Payment[]): ProductSaleResult {
  const [head] = payments;
  return {
    id: head.id,
    saleId: head.productSaleId ?? '',
    receiptNumber: head.receiptNumber,
    currency: head.exchangeRateCurrency ?? head.currency,
    payments,
  };
}

function isPriced(product: SaleProduct): product is PricedProduct {
  return (
    product.sellable &&
    product.salePrice !== null &&
    product.salePriceCurrency !== null
  );
}

function assertShape(input: RecordProductSaleInput): void {
  const { lines, payments } = input;
  if (lines.length < 1 || lines.length > SALE_MAX_LINES) {
    throw new BadRequestException(SALE_LINES_COUNT_MESSAGE);
  }
  if (new Set(lines.map((l) => l.itemId)).size !== lines.length) {
    throw new BadRequestException(SALE_DUPLICATE_ITEM_MESSAGE);
  }
  if (payments.length < 1 || payments.length > SALE_MAX_PAYMENTS) {
    throw new BadRequestException(SALE_PAYMENTS_COUNT_MESSAGE);
  }
  if (payments.length > 1 && hasCashChange(input)) {
    throw new BadRequestException(SALE_CHANGE_SPLIT_MESSAGE);
  }
  const uploads = payments.flatMap((p) =>
    p.proofUploadId ? [p.proofUploadId.toLowerCase()] : [],
  );
  if (new Set(uploads).size !== uploads.length) {
    throw new BadRequestException(PROOF_DUPLICATE_LINES_MESSAGE);
  }
}
