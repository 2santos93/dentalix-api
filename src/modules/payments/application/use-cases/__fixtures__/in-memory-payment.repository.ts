import type { SiteToday } from '../../../domain/paid-at-window';
import { collectedAmount } from '../../../../payment-methods/domain/payment-adjustments';
import { Payment } from '../../../domain/entities/payment.entity';
import type { PaymentProofAttachment } from '../../../domain/payment-proof';
import {
  exchangeRateStatus,
  paymentRateUsed,
} from '../../../domain/payment-exchange-rate';
import type { IdempotentPayment } from '../../../domain/idempotency';
import {
  CashRegisterPage,
  CivilPaidDay,
  CreatePaymentRepoInput,
  CreateSplitPaymentRepoInput,
  ListCashRegisterParams,
  ListPaymentsReceivedInRangeParams,
  OpeningBalanceTarget,
  PaymentRepository,
  PaymentVoidAudit,
  PaymentVoidTarget,
  ReceivedPayment,
  ReceivedPaymentGroup,
  PlanBalancePayments,
  ReferenceMatch,
  SplitPaymentRecord,
  PaymentProofRecord,
} from '../../../domain/ports/payment-repository.port';
import { civilDateIn, civilNoonIn } from '../../../../../shared/time/civil-day';
import type { RegionalFormat } from '../../../../../shared/format/regional-format';
import type { CurrencyTexts } from '../../../../../shared/format/currency-text';
import { requireLocationFormat } from '../../../../../shared/locations/location-regional';
import { fromCents, toCents } from '../../../../../shared/money/money';

// `Payment` (the API-facing entity) deliberately has no `deletedAt` field —
// same convention as Sale/TreatmentPlan. The fake still has to honour
// "non-deleted only" like the real Prisma repo, so it tracks `deletedAt` on
// the stored row and strips it via `toEntity` (mirrors `mapToEntity` in
// prisma-payment.repository.ts).
type StoredPayment = Omit<
  Payment,
  | 'paidOn'
  | 'receiptNumber'
  | 'exchangeRateStatus'
  | 'duplicateReferenceOf'
  | 'rateUsed'
> & {
  locationId: string;
  referenceNormalized: string | null;
  deletedAt: Date | null;
  idempotencyKey: string | null;
  requestFingerprint: string | null;
  voidAudit: PaymentVoidAudit | null;
};

let seq = 0;
const NOW = new Date('2026-01-01T00:00:00.000Z');

/**
 * Real in-memory fake for `PaymentRepository` — implements ACTUAL filtering
 * logic (not a canned stub returning a fixed array), so use-case specs built
 * on it genuinely exercise `deletedAt:null` filtering, plan scoping, range
 * scoping, and DESC ordering. Mirrors `PrismaPaymentRepository`'s semantics.
 */
export class InMemoryPaymentRepository implements PaymentRepository {
  private readonly payments: StoredPayment[] = [];

  /** Test helper: lo último que recibió `create` (DX-136: el saldo del recibo). */
  lastCreateInput: CreatePaymentRepoInput | null = null;

  /**
   * @param timeZone zona de la sede de TODOS los abonos de este fake (el real
   * la lee del horario de la sede de cada abono).
   */
  constructor(private readonly timeZone = 'America/Caracas') {}

  /** Test helper: el rastro de anulación guardado, o `null` si sigue activo. */
  voidAuditOf(id: string): PaymentVoidAudit | null {
    return this.payments.find((p) => p.id === id)?.voidAudit ?? null;
  }

  /** Test helper: seed a payment row directly, bypassing use-case validation. */
  seedPayment(overrides: Partial<StoredPayment> = {}): Payment {
    const row: StoredPayment = {
      locationId: overrides.locationId ?? 'loc-1',
      id: overrides.id ?? `payment-seed-${++seq}`,
      tenantId: overrides.tenantId ?? 't1',
      treatmentPlanId:
        overrides.treatmentPlanId === undefined
          ? 'plan-1'
          : overrides.treatmentPlanId,
      openingBalanceId: overrides.openingBalanceId ?? null,
      patientId: overrides.patientId ?? 'p1',
      productSaleId: overrides.productSaleId ?? null,
      amount: overrides.amount ?? 0,
      currency: overrides.currency ?? 'USD',
      paidAt: overrides.paidAt ?? NOW,
      method: overrides.method ?? null,
      paymentMethodId: overrides.paymentMethodId ?? null,
      paymentMethodName: overrides.paymentMethodName ?? null,
      reference: overrides.reference ?? null,
      referenceNormalized: overrides.referenceNormalized ?? null,
      duplicateReferenceReason: overrides.duplicateReferenceReason ?? null,
      externalInvoiceNumber: overrides.externalInvoiceNumber ?? null,
      notes: overrides.notes ?? null,
      splitId: overrides.splitId ?? null,
      splitLine: overrides.splitLine ?? null,
      createdById: overrides.createdById ?? null,
      createdAt: overrides.createdAt ?? NOW,
      updatedAt: overrides.updatedAt ?? NOW,
      idempotencyKey: overrides.idempotencyKey ?? null,
      requestFingerprint: overrides.requestFingerprint ?? null,
      deletedAt: overrides.deletedAt ?? null,
      voidAudit: overrides.voidAudit ?? null,
      // Sin indicarlo, un abono anterior a DX-375 (se lee con la tasa de su día).
      exchangeRateCurrency: overrides.exchangeRateCurrency ?? null,
      frozenRate: overrides.frozenRate ?? null,
      adjustments: overrides.adjustments ?? [],
      collectedAmount: overrides.collectedAmount ?? overrides.amount ?? 0,
      hasProof: overrides.hasProof ?? false,
    };
    this.payments.push(row);
    return this.toEntity(row);
  }

  // Explicit field-by-field mapping (mirrors `mapToEntity` in the Prisma
  // repo) rather than destructuring off `deletedAt`, so it stays obviously
  // in sync with the entity shape.
  private toEntity(row: StoredPayment): Payment {
    return {
      id: row.id,
      tenantId: row.tenantId,
      treatmentPlanId: row.treatmentPlanId,
      openingBalanceId: row.openingBalanceId,
      patientId: row.patientId,
      productSaleId: row.productSaleId,
      amount: row.amount,
      currency: row.currency,
      paidAt: row.paidAt,
      paidOn: civilDateIn(row.paidAt, this.timeZone),
      method: row.method,
      paymentMethodId: row.paymentMethodId,
      paymentMethodName: row.paymentMethodName,
      reference: row.reference,
      duplicateReferenceReason: row.duplicateReferenceReason,
      externalInvoiceNumber: row.externalInvoiceNumber,
      notes: row.notes,
      splitId: row.splitId,
      splitLine: row.splitLine,
      createdById: row.createdById,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      receiptNumber: null,
      exchangeRateCurrency: row.exchangeRateCurrency,
      frozenRate: row.frozenRate,
      rateUsed: paymentRateUsed(row.currency, row.frozenRate),
      exchangeRateStatus: exchangeRateStatus(row),
      adjustments: row.adjustments,
      collectedAmount: row.collectedAmount,
      hasProof: row.hasProof,
    };
  }

  /** Test helper: el comprobante guardado por abono (DX-389). */
  readonly proofs = new Map<string, PaymentProofAttachment>();

  findProof(paymentId: string): Promise<PaymentProofRecord | null> {
    const row = this.payments.find((p) => p.id === paymentId);
    const attachment = this.proofs.get(paymentId);
    return Promise.resolve(
      row && attachment
        ? {
            paymentId,
            patientId: row.patientId,
            locationId: row.locationId,
            attachment,
          }
        : null,
    );
  }

  proofKeyInUse(key: string): Promise<boolean> {
    return Promise.resolve(
      [...this.proofs.values()].some((a) => a.key === key),
    );
  }

  resolvePaidOn(paidAt: Date | CivilPaidDay): Promise<string> {
    return Promise.resolve(
      paidAt instanceof Date
        ? civilDateIn(paidAt, this.timeZone)
        : paidAt.civilDate,
    );
  }

  /** DX-110: `false` simula una sede sin zona válida (rige solo la regla de 24 h). */
  siteHasZone = true;

  siteToday(now: Date): Promise<SiteToday | null> {
    if (!this.siteHasZone) return Promise.resolve(null);
    return Promise.resolve({
      today: civilDateIn(now, this.timeZone),
      timeZone: this.timeZone,
    });
  }

  create(input: CreatePaymentRepoInput): Promise<Payment> {
    this.lastCreateInput = input;
    return Promise.resolve(this.toEntity(this.insertRow(input, null)));
  }

  /** Test helper: lo último que recibió `createSplit` (DX-390). */
  lastSplitInput: CreateSplitPaymentRepoInput | null = null;

  createSplit(input: CreateSplitPaymentRepoInput): Promise<SplitPaymentRecord> {
    this.lastSplitInput = input;
    const splitId = `payment-${++seq}`;
    const rows = input.lines.map((line, index) =>
      this.insertRow(
        {
          ...line,
          idempotencyKey: index === 0 ? input.idempotencyKey : undefined,
          requestFingerprint:
            index === 0 ? input.requestFingerprint : undefined,
        },
        { id: index === 0 ? splitId : undefined, splitId, line: index + 1 },
      ),
    );
    return Promise.resolve({
      splitId,
      receiptNumber: null,
      payments: rows.map((row) => this.toEntity(row)),
    });
  }

  countPlanMovements(treatmentPlanId: string): Promise<number> {
    return Promise.resolve(
      this.payments.filter((p) => p.treatmentPlanId === treatmentPlanId).length,
    );
  }

  findSplit(splitId: string): Promise<SplitPaymentRecord | null> {
    const rows = this.payments
      .filter((p) => p.splitId === splitId)
      .sort((a, b) => (a.splitLine ?? 0) - (b.splitLine ?? 0));
    return Promise.resolve(
      rows.length === 0
        ? null
        : {
            splitId,
            receiptNumber: null,
            payments: rows.map((row) => this.toEntity(row)),
          },
    );
  }

  private insertRow(
    input: CreatePaymentRepoInput,
    split: { id?: string; splitId: string; line: number } | null,
  ): StoredPayment {
    const row: StoredPayment = {
      locationId: 'loc-1',
      id: split?.id ?? `payment-${++seq}`,
      tenantId: 't1',
      treatmentPlanId: input.treatmentPlanId,
      openingBalanceId: input.openingBalanceId ?? null,
      patientId: input.patientId,
      productSaleId: input.productSale?.id ?? null,
      amount: input.amount,
      currency: input.currency,
      paidAt:
        input.paidAt instanceof Date
          ? input.paidAt
          : civilNoonIn(input.paidAt.civilDate, this.timeZone),
      method: input.method ?? null,
      paymentMethodId: input.paymentMethodId ?? null,
      paymentMethodName: null,
      reference: input.reference ?? null,
      referenceNormalized: input.referenceNormalized ?? null,
      duplicateReferenceReason: input.duplicateReferenceReason ?? null,
      externalInvoiceNumber: null,
      notes: input.notes ?? null,
      splitId: split?.splitId ?? null,
      splitLine: split?.line ?? null,
      createdById: input.createdById ?? null,
      createdAt: NOW,
      updatedAt: NOW,
      idempotencyKey: input.idempotencyKey ?? null,
      requestFingerprint: input.requestFingerprint ?? null,
      deletedAt: null,
      voidAudit: null,
      // El real usa la moneda del plan bloqueado; el fake, la de la tasa o la
      // de la base que le llegan.
      exchangeRateCurrency:
        input.frozenRate?.currency ?? input.planAmount?.planCurrency ?? null,
      frozenRate: input.frozenRate,
      // DX-516: lo que el real inserta en payment_adjustments.
      adjustments: (input.adjustments ?? []).map((a) => ({
        type: a.type,
        label: a.label,
        calculation: a.calculation,
        percent: a.percent,
        fixedAmount: a.fixedAmount,
        base: a.base,
        amount: a.amount,
        currency: a.currency,
      })),
      collectedAmount: collectedAmount(input.amount, input.adjustments ?? []),
      hasProof: Boolean(input.proof),
    };
    this.payments.push(row);
    if (input.proof) this.proofs.set(row.id, input.proof);
    return row;
  }

  findReferenceMatches(params: {
    paymentMethodId: string;
    referenceNormalized: string;
    from: Date;
    to: Date;
  }): Promise<ReferenceMatch[]> {
    return Promise.resolve(
      this.payments
        .filter(
          (p) =>
            p.deletedAt === null &&
            p.paymentMethodId === params.paymentMethodId &&
            p.referenceNormalized === params.referenceNormalized &&
            p.paidAt >= params.from &&
            p.paidAt <= params.to,
        )
        .sort((a, b) => b.paidAt.getTime() - a.paidAt.getTime())
        .slice(0, 5)
        .map((p) => ({
          id: p.id,
          paidAt: p.paidAt,
          amount: p.amount,
          currency: p.currency,
          receiptNumber: null,
        })),
    );
  }

  /** Test helper: saldos migrados que conoce el fake (DX-262). */
  readonly openingBalances = new Map<
    string,
    {
      id: string;
      patientId: string;
      currency: string;
      amount: number;
      /** Sede del saldo (la del lote); por defecto `loc-1`. */
      locationId?: string;
    }
  >();

  /** Formato y reloj de cada sede (G1-B); `null` = sin configurar. */
  readonly locations = new Map<
    string,
    { locale: string | null; hourCycle: string | null }
  >([['loc-1', { locale: 'es-VE', hourCycle: 'h23' }]]);

  /** DX-517-bis: el texto propio de cada moneda de la clínica. */
  currencyTexts: CurrencyTexts = {};

  clinicCurrencyTexts(): Promise<CurrencyTexts> {
    return Promise.resolve(this.currencyTexts);
  }

  locationFormat(locationId: string): Promise<RegionalFormat> {
    return Promise.resolve().then(() =>
      requireLocationFormat({
        id: locationId,
        locale: this.locations.get(locationId)?.locale ?? null,
        hourCycle: this.locations.get(locationId)?.hourCycle ?? null,
      }),
    );
  }

  findOpeningBalance(id: string): Promise<OpeningBalanceTarget | null> {
    const balance = this.openingBalances.get(id);
    if (!balance) return Promise.resolve(null);
    const paid = this.payments
      .filter(
        (p) =>
          p.openingBalanceId === id &&
          p.deletedAt === null &&
          p.currency === balance.currency,
      )
      .reduce((sum, p) => sum + toCents(p.amount), 0);
    return Promise.resolve({
      ...balance,
      locationId: balance.locationId ?? 'loc-1',
      paid: paid / 100,
    });
  }

  listByOpeningBalance(openingBalanceId: string): Promise<Payment[]> {
    return Promise.resolve(
      this.payments
        .filter(
          (p) =>
            p.openingBalanceId === openingBalanceId && p.deletedAt === null,
        )
        .sort((a, b) => b.paidAt.getTime() - a.paidAt.getTime())
        .map((p) => this.toEntity(p)),
    );
  }

  findById(id: string): Promise<Payment | null> {
    const row = this.payments.find((p) => p.id === id && p.deletedAt === null);
    return Promise.resolve(row ? this.toEntity(row) : null);
  }

  findByIdempotencyKey(
    idempotencyKey: string,
  ): Promise<IdempotentPayment | null> {
    // Mirrors PrismaPaymentRepository.findByIdempotencyKey: match by key only
    // (RLS scopes tenant in the real repo). Deliberately NOT filtered by
    // deletedAt, so a replay resolves to the same row even if voided.
    const row = this.payments.find((p) => p.idempotencyKey === idempotencyKey);
    return Promise.resolve(
      row
        ? {
            payment: this.toEntity(row),
            requestFingerprint: row.requestFingerprint,
          }
        : null,
    );
  }

  /** DX-044: como el de Prisma (suma en la moneda del plan, el resto uno a uno). */
  async balancePayments(
    treatmentPlanId: string,
    planCurrency: string,
  ): Promise<PlanBalancePayments> {
    const live = await this.listByPlan(treatmentPlanId);
    let cents = 0;
    for (const p of live) {
      if (p.currency === planCurrency) cents += toCents(p.amount);
    }
    return {
      count: live.length,
      paidInPlanCurrency: fromCents(cents),
      otherCurrency: live
        .filter((p) => p.currency !== planCurrency)
        .map((p) => ({
          id: p.id,
          amount: p.amount,
          currency: p.currency,
          paidOn: p.paidOn,
          exchangeRateCurrency: p.exchangeRateCurrency,
          frozenRate: p.frozenRate,
        })),
    };
  }

  listByPlan(treatmentPlanId: string): Promise<Payment[]> {
    const rows = this.payments
      .filter(
        (p) => p.treatmentPlanId === treatmentPlanId && p.deletedAt === null,
      )
      .sort((a, b) => b.paidAt.getTime() - a.paidAt.getTime())
      .map((p) => this.toEntity(p));
    return Promise.resolve(rows);
  }

  listByPatient(patientId: string): Promise<Payment[]> {
    const rows = this.payments
      .filter((p) => p.patientId === patientId && p.deletedAt === null)
      .sort((a, b) => b.paidAt.getTime() - a.paidAt.getTime())
      .map((p) => this.toEntity(p));
    return Promise.resolve(rows);
  }

  findVoidTarget(id: string): Promise<PaymentVoidTarget | null> {
    const row = this.payments.find((p) => p.id === id && p.deletedAt === null);
    return Promise.resolve(
      row
        ? {
            id: row.id,
            locationId: row.locationId,
            createdById: row.createdById,
            createdAt: row.createdAt,
            timeZone: this.timeZone,
            splitPaymentIds: this.liveSplitLines(row).map((p) => p.id),
          }
        : null,
    );
  }

  softDelete(id: string, audit: PaymentVoidAudit): Promise<boolean> {
    // Atomic check-and-set (mirrors PrismaPaymentRepository.softDelete's
    // `updateMany({ where: { id, deletedAt: null }, ... })`): find + mutate
    // in one synchronous step, never a separate find then update, so the
    // caller gets a single true/false answer instead of a stale read.
    const row = this.payments.find((p) => p.id === id && p.deletedAt === null);
    if (!row) {
      return Promise.resolve(false);
    }
    // DX-390: como el real, una línea de un cobro dividido anula el cobro.
    for (const line of row.splitId ? this.liveSplitLines(row) : [row]) {
      line.deletedAt = audit.voidedAt;
      line.voidAudit = audit;
    }
    return Promise.resolve(true);
  }

  private liveSplitLines(row: StoredPayment): StoredPayment[] {
    if (!row.splitId) return [];
    return this.payments
      .filter((p) => p.splitId === row.splitId && p.deletedAt === null)
      .sort((a, b) => (a.splitLine ?? 0) - (b.splitLine ?? 0));
  }

  // Mismo criterio que el repo real: el día civil de `paidAt` en la zona de
  // la sede (aquí, la única del fake), comparado como texto YYYY-MM-DD.
  listReceivedInRange(
    params: ListPaymentsReceivedInRangeParams,
  ): Promise<ReceivedPayment[]> {
    const rows = this.payments
      .filter((p) => p.deletedAt === null)
      .map((p) => this.toEntity(p))
      .filter((p) => p.paidOn >= params.from && p.paidOn <= params.to);
    return Promise.resolve(rows);
  }

  /** DX-044: como el de Prisma, agrupando lo que decide la conversión. */
  async aggregateReceivedInRange(
    params: ListPaymentsReceivedInRangeParams,
  ): Promise<ReceivedPaymentGroup[]> {
    const groups = new Map<string, ReceivedPaymentGroup>();
    for (const p of await this.listReceivedInRange(params)) {
      const key = JSON.stringify([
        p.paidOn,
        p.currency,
        p.amount,
        p.exchangeRateCurrency,
        p.frozenRate?.currency ?? null,
        p.frozenRate?.fromPerBase ?? null,
        p.frozenRate?.toPerBase ?? null,
      ]);
      const group = groups.get(key);
      if (group) group.count += 1;
      else
        groups.set(key, {
          paidOn: p.paidOn,
          currency: p.currency,
          amount: p.amount,
          exchangeRateCurrency: p.exchangeRateCurrency,
          frozenRate: p.frozenRate,
          count: 1,
        });
    }
    return [...groups.values()];
  }

  // La caja une paciente, plan y sede, que este fake no modela: ningún caso de
  // uso que lo use la necesita. ListCashPaymentsUseCase se prueba con un espía
  // que sobreescribe este método (ver list-cash-payments.use-case.spec.ts) y la
  // consulta real, con sus joins, en test/cash-register.e2e-spec.ts.
  listForCashRegister(
    params: ListCashRegisterParams,
  ): Promise<CashRegisterPage> {
    return Promise.reject(
      new Error(
        `listForCashRegister(${params.from}) not implemented in this fake`,
      ),
    );
  }
}
