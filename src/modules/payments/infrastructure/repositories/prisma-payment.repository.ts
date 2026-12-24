import type { SiteToday } from '../../domain/paid-at-window';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import {
  closeLockOverride,
  guardFinancialLock,
  openLockOverride,
  recordLockOverride,
} from '../../../financial-lock/infrastructure/financial-lock-tx';
import {
  CashSessionStatus,
  type ExchangeRateSource,
  Prisma,
  TreatmentPlanStatus,
} from '@prisma/client';
import {
  isPlanBillable,
  notBillableMessage,
} from '../../../treatment-plans/domain/plan-status-machine';
import {
  IDEMPOTENCY_KEY_REUSED_MESSAGE,
  isSameRequest,
  paymentTargetKey,
  type IdempotentPayment,
} from '../../domain/idempotency';
import {
  OPENING_BALANCE_NOT_FOUND_MESSAGE,
  openingBalanceCurrencyMessage,
  OPENING_BALANCE_PAID_MESSAGE,
  openingBalanceOverpaidMessage,
} from '../../domain/opening-balance-payment';
import { PrismaService } from '../../../../shared/prisma/prisma.service';
import {
  firstLocationWithRows,
  loadLocationZones,
  loadPeriodLocationZones,
  resolveLocationTimeZones,
} from '../../../../shared/locations/location-time-zone';
import {
  civilDateIn,
  civilNoonIn,
  civilPeriodByZone,
} from '../../../../shared/time/civil-day';
import { TenantContextService } from '../../../../shared/tenancy/tenant-context.service';
import type { RegionalFormat } from '../../../../shared/format/regional-format';
import {
  NO_CURRENCY_TEXTS,
  readCurrencyTexts,
  type CurrencyTexts,
} from '../../../../shared/format/currency-text';
import { requireLocationFormat } from '../../../../shared/locations/location-regional';
import {
  CashRegisterPage,
  CashRegisterRow,
  CivilPeriod,
  CreatePaymentRepoInput,
  CreateSplitPaymentRepoInput,
  ListCashRegisterParams,
  ListPaymentsReceivedInRangeParams,
  OpeningBalanceTarget,
  PaymentProofRecord,
  PaymentRepository,
  PaymentVoidAudit,
  PaymentVoidTarget,
  ReceivedPayment,
  ReceivedPaymentGroup,
  PlanBalancePayments,
  ReferenceMatch,
  SplitPaymentRecord,
  ReceiptBalanceInTx,
} from '../../domain/ports/payment-repository.port';
import { returnSoldStock } from '../../../inventory';
import { netCreditIn } from '../credit/prisma-plan-credit-reader';
import { readPlanBalanceSnapshotIn } from '../allocations/prisma-plan-allocation.repository';
import { Payment } from '../../domain/entities/payment.entity';
import {
  exchangeRateStatus,
  paymentRateUsed,
} from '../../domain/payment-exchange-rate';
import {
  FROZEN_RATE_SELECT,
  frozenRateData,
  frozenRateOf,
  manualRatesStillMatch,
} from './frozen-exchange-rate.mapper';
import { CashPayment } from '../../domain/entities/cash-payment.entity';
import {
  PRODUCT_SALE_REF_SELECT,
  productSaleRefOf,
} from '../../domain/product-sale';
import { receiptNumberOf } from '../../domain/receipt-number';
import {
  SPLIT_PAYMENT_BALANCE_CHANGED,
  SPLIT_PAYMENT_BALANCE_CHANGED_MESSAGE,
} from '../../domain/split-payment';
import type { ReceiptPlanBalance } from '../../domain/receipt-snapshot';
import {
  issuePaymentReceipt,
  type ReceiptPaymentRow,
} from '../receipts/issue-payment-receipt';
import {
  assignPaymentToCashSession,
  recordLatePaymentAdjustment,
  recordVoidAdjustment,
} from '../../../cash-sessions/infrastructure/payment-cash-session';
import { assertVoidKeepsPatientCredit } from '../credit/void-credit-guard';
import { reopenPromiseOnVoid } from '../../../collections/infrastructure/prisma-collections.repository';
import {
  enqueuePlanRebalance,
  lockPaymentAllocations,
  removeVoidedAllocations,
} from '../allocations/prisma-plan-allocation.repository';
import {
  catalogOf,
  methodRefOf,
  type MethodCatalog,
} from '../../../payment-methods/domain/method-catalog';
import {
  adjustmentLinesOf,
  ADJUSTMENT_LINE_SELECT,
  insertPaymentAdjustments,
} from './payment-adjustments.persistence';
import {
  PROOF_ALREADY_USED_MESSAGE,
  type PaymentProofAttachment,
} from '../../domain/payment-proof';
import { collectedAmount } from '../../../payment-methods/domain/payment-adjustments';
import { releaseBankMatchOnVoid } from '../../../bank-reconciliation/infrastructure/bank-match-on-void';
import { toCents } from '../../../../shared/money/money';
import {
  CHANGE_LINE_SELECT,
  cashChangeOf,
  insertChangeLines,
} from './payment-change.persistence';

// DX-136: cada abono se lee con la serie y el número de su recibo (o sin
// recibo, si es anterior a la numeración).
const RECEIPT_NUMBER_SELECT = {
  select: { seriesPrefix: true, number: true },
} as const;

const PAYMENT_INCLUDE = {
  receipt: RECEIPT_NUMBER_SELECT,
  // DX-390: una línea de un cobro dividido lleva el recibo de su línea 1.
  splitHead: { select: { receipt: RECEIPT_NUMBER_SELECT } },
  // DX-377: el nombre del medio de pago del catálogo.
  paymentMethod: { select: { name: true } },
  // DX-516: sus ajustes por medio de pago, en orden.
  methodAdjustments: ADJUSTMENT_LINE_SELECT,
  // DX-389: solo si tiene comprobante (la clave del almacén no se lee).
  proof: { select: { id: true } },
  // DX-570: las líneas del vuelto, en orden (vacío sin vuelto).
  changeLines: CHANGE_LINE_SELECT,
} satisfies Prisma.PaymentInclude;

type PrismaPayment = Prisma.PaymentGetPayload<{
  include: typeof PAYMENT_INCLUDE;
}>;

/** Una línea recién insertada, con lo que su recibo necesita (DX-390). */
interface InsertedLine {
  entity: Payment;
  /** La moneda de destino: la del plan bloqueado (o la del saldo migrado). */
  planCurrency: string;
  /** La línea en la moneda del plan (su base); `null` si quedó «sin tasa». */
  equivalentAmount: number | null;
  /** La tasa cotizada fuera ya no valía con el plan bloqueado. */
  rateInvalidated: boolean;
  /** Saldo del saldo migrado tras el abono (DX-262); `null` a un plan. */
  targetBalance: ReceiptPlanBalance | null;
  receiptRow: ReceiptPaymentRow;
}

/** El filtro de un período civil y la zona con que se leyó cada sede. */
interface PeriodScope {
  where: Prisma.PaymentWhereInput;
  timeZoneOf: (locationId: string) => string;
  /**
   * DX-044: lo mismo que `where`, en SQL (para un agregado en `$queryRaw`):
   * la condición sobre `p`, y la zona de cada sede del alcance.
   */
  sql: Prisma.Sql;
  zones: ReadonlyMap<string, string>;
}

/**
 * ¿Es un P2002 (violación de único)? Para el único PARCIAL (tenantId,
 * idempotencyKey) Prisma no informa `meta.target` ("(not available)"), así que
 * no se puede distinguir por nombre; quien lo usa relee por la clave y, si no
 * encuentra el abono original, relanza el error tal cual.
 */
function isUniqueViolation(error: unknown): boolean {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === 'P2002'
  );
}

/**
 * DX-389: la violación del único de la subida (`payment_proofs_tenant_upload_key`).
 * Se reconoce por el índice (su nombre, o sus campos `tenantId, uploadId` según
 * lo que dé el motor), no por «cualquier único de la tabla»: otro índice futuro
 * no se contaría como «ya está adjunto».
 */
export function isProofUploadReuse(error: unknown): boolean {
  if (!isUniqueViolation(error)) return false;
  const meta = (error as Prisma.PrismaClientKnownRequestError).meta ?? {};
  const target = (meta as { target?: unknown }).target;
  if (Array.isArray(target)) return target.includes('uploadId');
  return JSON.stringify(meta).includes('payment_proofs_tenant_upload_key');
}

function mapToEntity(payment: PrismaPayment, timeZone: string): Payment {
  const adjustments = adjustmentLinesOf(payment.methodAdjustments);
  return {
    id: payment.id,
    tenantId: payment.tenantId,
    treatmentPlanId: payment.treatmentPlanId,
    openingBalanceId: payment.openingBalanceId,
    patientId: payment.patientId,
    productSaleId: payment.productSaleId,
    amount: payment.amount.toNumber(),
    currency: payment.currency,
    paidAt: payment.paidAt,
    paidOn: civilDateIn(payment.paidAt, timeZone),
    method: payment.method,
    paymentMethodId: payment.paymentMethodId,
    paymentMethodName: payment.paymentMethod?.name ?? null,
    reference: payment.reference,
    duplicateReferenceReason: payment.duplicateReferenceReason,
    externalInvoiceNumber: payment.externalInvoiceNumber,
    notes: payment.notes,
    createdById: payment.createdById,
    createdAt: payment.createdAt,
    updatedAt: payment.updatedAt,
    splitId: payment.splitId,
    splitLine: payment.splitLine,
    receiptNumber: receiptNumberOf(
      payment.receipt ?? payment.splitHead?.receipt ?? null,
    ),
    exchangeRateCurrency: payment.exchangeRateCurrency,
    frozenRate: frozenRateOf(payment),
    rateUsed: paymentRateUsed(payment.currency, frozenRateOf(payment)),
    exchangeRateStatus: exchangeRateStatus({
      currency: payment.currency,
      exchangeRateCurrency: payment.exchangeRateCurrency,
      frozenRate: frozenRateOf(payment),
    }),
    adjustments,
    collectedAmount: collectedAmount(payment.amount.toNumber(), adjustments),
    hasProof: payment.proof !== null,
    cashChange: cashChangeOf(payment),
  };
}

// Lo que la caja lee de cada abono: el abono más paciente (vía su plan), plan y
// sede, en una sola `findMany` con `select` anidado — Prisma resuelve cada
// relación con UNA consulta por nivel para toda la página (`IN (...)`), nunca
// una por fila, así que el número de consultas no crece con la página.
const CASH_PAYMENT_SELECT = {
  id: true,
  createdById: true,
  // `createdAt` no se expone: solo alimenta la regla de anulación (canVoid).
  createdAt: true,
  paidAt: true,
  amount: true,
  currency: true,
  method: true,
  paymentMethodId: true,
  reference: true,
  // DX-515: nº de la factura fiscal externa.
  externalInvoiceNumber: true,
  notes: true,
  location: { select: { id: true, name: true } },
  plan: {
    select: {
      id: true,
      status: true,
      createdAt: true,
      patient: { select: { id: true, firstName: true, lastName: true } },
    },
  },
  // DX-262: un abono contra un saldo migrado no tiene plan.
  openingBalance: {
    select: {
      id: true,
      concept: true,
      patient: { select: { id: true, firstName: true, lastName: true } },
    },
  },
  productSale: PRODUCT_SALE_REF_SELECT,
  // DX-390: el cobro dividido y cuántas líneas tiene (la línea 1 también se
  // apunta a sí misma), aunque el filtro de la caja deje ver solo una.
  splitId: true,
  splitHead: {
    select: {
      _count: { select: { splitLines: true } },
      receipt: RECEIPT_NUMBER_SELECT,
    },
  },
  // DX-414: el recibo del abono (o el de la línea 1 de su cobro dividido).
  receipt: RECEIPT_NUMBER_SELECT,
  // DX-389: ¿tiene comprobante del cobro? (la clave no se lee).
  proof: { select: { id: true } },
  // DX-516: sus ajustes por medio de pago, en orden.
  methodAdjustments: ADJUSTMENT_LINE_SELECT,
  // DX-571: ¿conciliado con el extracto? (emparejado activo; como mucho uno
  // por el único parcial; una consulta por página con IN, no por fila).
  bankMatches: { where: { endedAt: null }, select: { id: true }, take: 1 },
  // DX-586: la tasa usada (qué tasa y cuándo), como en el detalle.
  ...FROZEN_RATE_SELECT,
} satisfies Prisma.PaymentSelect;

type PrismaCashPayment = Prisma.PaymentGetPayload<{
  select: typeof CASH_PAYMENT_SELECT;
}>;

/**
 * SEC-043: el abono cuenta en una caja aún abierta, por su caja o por un
 * ajuste de esa caja (LATE_PAYMENT, VOID), o entrará en la próxima que se
 * abra en su sede (ajuste pendiente, `sessionId` null).
 */
const IN_OPEN_CASH_SESSION = {
  OR: [
    { cashSession: { is: { status: CashSessionStatus.OPEN } } },
    {
      cashAdjustments: {
        some: {
          OR: [
            { session: { is: { status: CashSessionStatus.OPEN } } },
            { sessionId: null },
          ],
        },
      },
    },
  ],
} satisfies Prisma.PaymentWhereInput;

function mapToCashRow(
  row: PrismaCashPayment,
  timeZoneOf: (locationId: string) => string,
  catalog: MethodCatalog,
): CashRegisterRow {
  const timeZone = timeZoneOf(row.location.id);
  return {
    payment: mapToCashPayment(row, timeZone, catalog),
    voidSubject: {
      createdById: row.createdById,
      createdAt: row.createdAt,
      timeZone,
    },
  };
}

function mapToCashPayment(
  row: PrismaCashPayment,
  timeZone: string,
  catalog: MethodCatalog,
): CashPayment {
  const adjustments = adjustmentLinesOf(row.methodAdjustments);
  return {
    id: row.id,
    createdById: row.createdById,
    paidAt: row.paidAt,
    paidOn: civilDateIn(row.paidAt, timeZone),
    amount: row.amount.toNumber(),
    currency: row.currency,
    method: row.method,
    paymentMethod: methodRefOf(catalog, row.paymentMethodId, row.method),
    reference: row.reference,
    externalInvoiceNumber: row.externalInvoiceNumber,
    notes: row.notes,
    location: { id: row.location.id, name: row.location.name },
    // `Payment.patientId` es la copia desnormalizada del paciente del plan (o
    // del saldo migrado, DX-262): las FK compuestas lo garantizan.
    patient: patientOfCashRow(row),
    treatmentPlan: row.plan
      ? {
          id: row.plan.id,
          status: row.plan.status,
          createdAt: row.plan.createdAt,
        }
      : null,
    openingBalance: row.openingBalance
      ? { id: row.openingBalance.id, concept: row.openingBalance.concept }
      : null,
    productSale: productSaleRefOf(row.productSale),
    splitId: row.splitId,
    splitLines: row.splitHead?._count.splitLines ?? null,
    receiptNumber: receiptNumberOf(
      row.receipt ?? row.splitHead?.receipt ?? null,
    ),
    adjustments,
    collectedAmount: collectedAmount(row.amount.toNumber(), adjustments),
    hasProof: row.proof !== null,
    reconciled: row.bankMatches.length > 0,
    rateUsed: paymentRateUsed(row.currency, frozenRateOf(row)),
  };
}

/** El del plan, el del saldo migrado o el de la venta (que puede no tener). */
function patientOfCashRow(
  row: PrismaCashPayment,
): { id: string; fullName: string } | null {
  const patient =
    row.plan?.patient ??
    row.openingBalance?.patient ??
    row.productSale?.patient;
  return patient
    ? {
        id: patient.id,
        fullName: `${patient.firstName} ${patient.lastName}`,
      }
    : null;
}

@Injectable()
export class PrismaPaymentRepository implements PaymentRepository {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tenantContext: TenantContextService,
  ) {}

  /**
   * DX-097: el período de días CIVILES (`from`..`to`, ambos inclusive) como
   * filtro de `paidAt` en la zona de CADA sede, leída de la BD en UNA consulta
   * (nunca del cliente). Con sede activa, un solo rango en su zona. Sin sede
   * (vista consolidada), una rama por ZONA con sus sedes —
   * `(locationId IN (...) AND paidAt >= a AND paidAt < b) OR ...`—, y si todas
   * las sedes comparten zona (lo normal), un único rango sin filtro de sede.
   * Así el número de ramas no crece con las sedes ni con las filas, y cada
   * rama la sirve payments_tenantId_locationId_paidAt_active_idx (o
   * payments_tenantId_paidAt_active_idx con una sola zona).
   */
  private async periodScope(
    tx: Prisma.TransactionClient,
    period: CivilPeriod,
  ): Promise<PeriodScope> {
    // DX-089: la sede del request o, sin ella, las permitidas al miembro
    // (`undefined` = sin restricción: todas las sedes de la clínica).
    const tenantId = this.tenantContext.requireTenantId();
    const scopeIds = this.tenantContext.scopeLocationIds();
    const zones = await loadPeriodLocationZones(
      tx,
      tenantId,
      scopeIds,
      firstLocationWithRows(tx.payment, tenantId),
    );
    const timeZoneOf = (id: string) => zones.zoneOf(id);
    let branches: ReturnType<typeof civilPeriodByZone>;
    try {
      branches = civilPeriodByZone(period.from, period.to, zones.configured);
    } catch (error) {
      // Un día que no existe en la zona de alguna sede (p. ej. 2011-12-30 en
      // Pacific/Apia): es la petición la que no vale, no un fallo del servidor.
      if (error instanceof RangeError) {
        throw new BadRequestException(error.message);
      }
      throw error;
    }
    const paidAtIn = (b: { start: Date; end: Date }) => ({
      gte: b.start,
      lt: b.end,
    });

    const configured = zones.configured;
    const paidAtSql = (b: { start: Date; end: Date }) =>
      Prisma.sql`p."paidAt" >= ${b.start} AND p."paidAt" < ${b.end}`;
    if (branches.length === 0) {
      // Sin sedes visibles no puede haber abonos (FK a la sede): nada casa.
      return {
        where: { id: { in: [] } },
        timeZoneOf,
        sql: Prisma.sql`FALSE`,
        zones: configured,
      };
    }
    if (branches.length === 1) {
      // Una sola zona: un rango, acotado a las sedes del alcance si lo hay.
      const locationScope =
        scopeIds === undefined
          ? {}
          : scopeIds.length === 1
            ? { locationId: scopeIds[0] }
            : { locationId: { in: scopeIds } };
      return {
        where: { ...locationScope, paidAt: paidAtIn(branches[0]) },
        timeZoneOf,
        sql:
          scopeIds === undefined
            ? paidAtSql(branches[0])
            : Prisma.sql`p."locationId" = ANY(${scopeIds}::uuid[]) AND ${paidAtSql(branches[0])}`,
        zones: configured,
      };
    }
    return {
      where: {
        OR: branches.map((b) => ({
          locationId: { in: b.locationIds },
          paidAt: paidAtIn(b),
        })),
      },
      timeZoneOf,
      sql: Prisma.sql`(${Prisma.join(
        branches.map(
          (b) =>
            Prisma.sql`(p."locationId" = ANY(${b.locationIds}::uuid[]) AND ${paidAtSql(b)})`,
        ),
        ' OR ',
      )})`,
      zones: configured,
    };
  }

  /**
   * Abonos con su `paidOn` (DX-097): la zona de las sedes de TODAS las filas
   * en UNA consulta, en la misma transacción.
   */
  private async toEntities(
    tx: Prisma.TransactionClient,
    rows: PrismaPayment[],
  ): Promise<Payment[]> {
    if (rows.length === 0) return [];
    const zoneOf = await resolveLocationTimeZones(
      tx,
      this.tenantContext.requireTenantId(),
      rows.map((row) => row.locationId),
    );
    return rows.map((row) => mapToEntity(row, zoneOf(row.locationId)));
  }

  private async toEntity(
    tx: Prisma.TransactionClient,
    row: PrismaPayment | null,
  ): Promise<Payment | null> {
    if (!row) return null;
    const [entity] = await this.toEntities(tx, [row]);
    return entity;
  }

  async create(input: CreatePaymentRepoInput): Promise<Payment> {
    try {
      return await this.insert(input);
    } catch (error) {
      // DB-014: dos reintentos SIMULTÁNEOS con la misma Idempotency-Key pasan
      // los dos el atajo del caso de uso; el segundo INSERT espera al COMMIT
      // del primero y choca con el único parcial. El contrato de idempotencia
      // promete devolver el abono original, no un 409: se relee y se devuelve.
      if (input.idempotencyKey && isUniqueViolation(error)) {
        const original = await this.findByIdempotencyKey(input.idempotencyKey);
        if (original) {
          // DX-109: solo si es la MISMA petición (plan + cuerpo).
          if (
            input.requestFingerprint !== undefined &&
            !isSameRequest(
              original,
              paymentTargetKey({
                treatmentPlanId: input.treatmentPlanId,
                openingBalanceId: input.openingBalanceId ?? null,
                productSaleId: input.productSale?.id ?? null,
              }),
              input.requestFingerprint,
            )
          ) {
            throw new UnprocessableEntityException(
              IDEMPOTENCY_KEY_REUSED_MESSAGE,
            );
          }
          return original.payment;
        }
      }
      throw error;
    }
  }

  private async insert(input: CreatePaymentRepoInput): Promise<Payment> {
    return this.prisma.runWithTenant(async (tx) => {
      const line = await this.insertLine(tx, input, null);
      // DX-136: el recibo numerado nace en la MISMA transacción que el abono.
      const receiptNumber = await issuePaymentReceipt(
        tx,
        line.receiptRow,
        // Revisión DX-375: el saldo del recibo salió de la tasa cotizada
        // fuera; si aquí ya no vale, el abono queda «sin tasa» y el saldo no
        // lo cuenta, así que el recibo sale sin saldo (como sin tasa).
        line.targetBalance ??
          (line.rateInvalidated
            ? null
            : await this.balanceForReceipt(
                tx,
                input.treatmentPlanId,
                [line.entity.id],
                input.receiptBalanceInTx,
                input.receiptPlanBalance,
              )),
      );
      const payment = { ...line.entity, receiptNumber };
      // DX-569: lo último antes del COMMIT (confirmar el reporte que lo
      // origina): si falla, no queda ni el abono ni su recibo.
      await input.afterInsertInTx?.(tx, payment);
      return payment;
    });
  }

  async createSplit(
    input: CreateSplitPaymentRepoInput,
  ): Promise<SplitPaymentRecord> {
    try {
      return await this.insertSplit(input);
    } catch (error) {
      // DB-014, como `create`: dos reintentos simultáneos del mismo cobro; el
      // segundo choca con el único parcial de la clave en la línea 1.
      if (input.idempotencyKey && isUniqueViolation(error)) {
        const original = await this.findByIdempotencyKey(input.idempotencyKey);
        const head = original?.payment;
        if (original && head) {
          if (
            head.splitId !== head.id ||
            (input.requestFingerprint !== undefined &&
              !isSameRequest(
                original,
                paymentTargetKey(head),
                input.requestFingerprint,
              )) ||
            head.treatmentPlanId !== input.lines[0]?.treatmentPlanId
          ) {
            throw new UnprocessableEntityException(
              IDEMPOTENCY_KEY_REUSED_MESSAGE,
            );
          }
          const split = await this.findSplit(head.id);
          if (split) return split;
        }
      }
      throw error;
    }
  }

  /**
   * DX-390: las líneas en orden, cada una con las mismas reglas que un abono
   * suelto (`insertLine`: plan bloqueado, caja de quien cobra, tasa congelada
   * y base), y después UN recibo con todas, en la MISMA transacción: un fallo
   * en cualquier línea (o en el recibo) deshace el cobro entero, también el
   * número del contador. La línea 1 lleva el recibo y la Idempotency-Key, y
   * su id es el del cobro (`splitId`, también en ella misma).
   */
  private async insertSplit(
    input: CreateSplitPaymentRepoInput,
  ): Promise<SplitPaymentRecord> {
    const splitId = randomUUID();
    return this.prisma.runWithTenant(async (tx) => {
      if (input.balanceGuard) {
        await this.assertPlanMovementsUnchanged(
          tx,
          input.lines[0]?.treatmentPlanId ?? null,
          input.balanceGuard.planMovementsSeen,
        );
      }
      // DX-463 (L4): con el plan ya bloqueado, lo pendiente de AHORA.
      const guardedPlanId = input.lines[0]?.treatmentPlanId;
      if (input.excessGuardInTx && guardedPlanId) {
        const tenantId = this.tenantContext.requireTenantId();
        const snapshot = await readPlanBalanceSnapshotIn(
          tx,
          tenantId,
          guardedPlanId,
        );
        if (!snapshot)
          throw new NotFoundException('Plan de tratamiento no encontrado');
        await input.excessGuardInTx({
          planId: guardedPlanId,
          snapshot,
          creditMovements: await netCreditIn(
            tx,
            tenantId,
            guardedPlanId,
            snapshot.plan.currency,
          ),
        });
      }
      const lines: InsertedLine[] = [];
      for (const [index, line] of input.lines.entries()) {
        lines.push(
          await this.insertLine(
            tx,
            {
              ...line,
              idempotencyKey: index === 0 ? input.idempotencyKey : undefined,
              requestFingerprint:
                index === 0 ? input.requestFingerprint : undefined,
            },
            {
              id: index === 0 ? splitId : undefined,
              splitId,
              line: index + 1,
            },
          ),
        );
      }
      const [head] = lines;
      const receiptNumber = await issuePaymentReceipt(
        tx,
        {
          ...head.receiptRow,
          split: {
            lines: lines.map((l, index) => ({
              paymentId: l.entity.id,
              line: index + 1,
              amount: l.entity.amount,
              currency: l.entity.currency,
              method: l.entity.method,
              paymentMethodName: l.entity.paymentMethodName,
              reference: l.entity.reference,
              equivalentAmount: l.equivalentAmount,
              // DX-516: los ajustes de cada línea, solo si los tiene.
              ...(l.entity.adjustments.length > 0
                ? { adjustments: l.entity.adjustments }
                : {}),
            })),
            planCurrency: head.planCurrency,
          },
        },
        // Como en `insert`: si la tasa de alguna línea ya no vale aquí, esa
        // línea queda «sin tasa» y el recibo sale sin saldo.
        lines.some((l) => l.rateInvalidated)
          ? null
          : await this.balanceForReceipt(
              tx,
              head.entity.treatmentPlanId,
              lines.map((l) => l.entity.id),
              input.receiptBalanceInTx,
              input.receiptPlanBalance,
            ),
      );
      return {
        splitId,
        receiptNumber,
        payments: lines.map((l) => ({ ...l.entity, receiptNumber })),
      };
    });
  }

  /**
   * Un abono dentro de la transacción que lo registra (el suelto o una línea
   * de un cobro dividido, DX-390), sin el recibo: lo emite quien llama.
   */
  private async insertLine(
    tx: Prisma.TransactionClient,
    input: CreatePaymentRepoInput,
    split: { id?: string; splitId: string; line: number } | null,
  ): Promise<InsertedLine> {
    const tenantId = this.tenantContext.requireTenantId();
    // DB-014: el plan se vuelve a validar DENTRO de la transacción del
    // INSERT, vivo y con el paciente del abono, y queda bloqueado (FOR NO KEY
    // UPDATE, DX-182) hasta el COMMIT: nadie puede retirarlo entre la
    // comprobación y el alta. La FK compuesta no mira `deletedAt`.
    //
    // DX-109 (BE-013): en el MISMO SELECT bloqueante se lee el estado: un
    // plan rechazado o cancelado no admite abonos (409), y nadie puede
    // rechazarlo o cancelarlo entre esta lectura y el INSERT. COMPLETED sí.
    const targetBalance = input.openingBalanceId
      ? await this.lockOpeningBalance(tx, input)
      : null;
    // DX-051: la moneda del plan bloqueado, la de la base del abono.
    // DX-579: la de la venta, que se guarda abajo.
    const planCurrency = input.productSale
      ? input.productSale.currency
      : input.openingBalanceId
        ? null
        : await this.lockPlan(tx, input);
    // Sede del request si el cliente la fijó (X-Location-Id, ya validada
    // contra esta clínica); si no, la de escritura de la sesión: la sede por
    // defecto sin restricción (lo de siempre) o la primera permitida
    // (DX-089).
    const locationId = await this.tenantContext.writeLocationId(tx);
    // DX-579: la venta y su salida de existencias, antes que el abono (que la
    // referencia) y que el recibo (que la lleva en la foto).
    await input.productSale?.saveInTx?.(tx, locationId);
    // DX-097: un pago con solo el día se guarda al mediodía de ESA sede, así
    // cae en su día de caja (medianoche UTC sería la tarde del día anterior
    // en una sede al oeste de UTC).
    const timeZone = (
      await resolveLocationTimeZones(tx, tenantId, [locationId])
    )(locationId);
    const paidAt =
      input.paidAt instanceof Date
        ? input.paidAt
        : civilNoonIn(input.paidAt.civilDate, timeZone);
    // DX-027: la caja abierta de quien cobra en esta sede (bloqueada hasta
    // el COMMIT); sin caja, 409 si la clínica exige caja para el efectivo.
    // DX-375: la moneda de destino es la del plan bloqueado (o la del saldo
    // migrado, que es la del abono). La tasa cotizada fuera se congela solo
    // si sigue valiendo aquí; si no, el abono queda «sin tasa» y sin base.
    const targetCurrency = planCurrency ?? input.currency;
    const frozen = input.frozenRate;
    const freeze =
      frozen !== null &&
      frozen.currency === targetCurrency &&
      (frozen.quotedOn ?? frozen.date) === civilDateIn(paidAt, timeZone) &&
      // DX-569: una tasa que fijó recepción no sale de las manuales.
      (input.frozenRateOverride === true ||
        (await manualRatesStillMatch(tx, tenantId, input.currency, frozen)))
        ? frozen
        : null;
    // DX-091: el día civil del abono en su sede no puede estar cerrado (409
    // PERIOD_LOCKED), salvo la excepción del ADMIN con motivo, que queda
    // registrada. La BD lo repite (payments_financial_lock_guard): el id se
    // fija aquí para abrirle la excepción solo a ESTE abono.
    const paymentId = split?.id ?? randomUUID();
    const paidOn = civilDateIn(paidAt, timeZone);
    const lock = await guardFinancialLock(tx, {
      tenantId,
      operation: 'PAYMENT_CREATE',
      probes: [{ day: paidOn, timeZone }],
      now: new Date(),
      actor: input.lockActor ?? null,
    });
    const cash = await assignPaymentToCashSession(tx, {
      tenantId,
      locationId,
      userId: input.createdById,
      method: input.method,
      paidAt,
      timeZone,
      now: new Date(),
    });
    if (lock.decision.kind === 'override') {
      await openLockOverride(tx, [paymentId]);
    }
    const created = await tx.payment.create({
      data: {
        id: paymentId,
        locationId,
        tenantId,
        cashSessionId: cash.cashSessionId,
        treatmentPlanId: input.treatmentPlanId,
        openingBalanceId: input.openingBalanceId ?? null,
        productSaleId: input.productSale?.id ?? null,
        patientId: input.patientId,
        amount: input.amount,
        currency: input.currency,
        paidAt,
        method: input.method,
        paymentMethodId: input.paymentMethodId ?? null,
        reference: input.reference ?? null,
        referenceNormalized: input.referenceNormalized ?? null,
        duplicateReferenceReason: input.duplicateReferenceReason ?? null,
        splitId: split?.splitId ?? null,
        splitLine: split?.line ?? null,
        notes: input.notes,
        idempotencyKey: input.idempotencyKey,
        idempotencyFingerprint: input.requestFingerprint,
        createdById: input.createdById,
        exchangeRateCurrency: targetCurrency,
        ...(freeze ? frozenRateData(freeze) : {}),
        // DX-570: lo recibido y el resto sumado al importe (solo con vuelto).
        ...(input.cashChange
          ? {
              tenderedAmount: input.cashChange.tendered,
              changeRemainder:
                input.cashChange.remainderToCredit > 0
                  ? input.cashChange.remainderToCredit
                  : null,
            }
          : {}),
      },
      include: { paymentMethod: { select: { name: true } } },
    });
    if (lock.decision.kind === 'override' && input.lockActor) {
      await closeLockOverride(tx);
      await recordLockOverride(tx, {
        tenantId,
        locationId,
        operation: 'PAYMENT_CREATE',
        paymentId,
        businessDate: paidOn,
        lockedThrough: lock.decision.through,
        reason: lock.decision.reason,
        actorUserId: input.lockActor.userId,
      });
    }
    // DX-516: los ajustes del medio, congelados con el abono (misma
    // transacción, antes del recibo y del ajuste de caja tardío).
    const methodAdjustments = await insertPaymentAdjustments(
      tx,
      { tenantId, paymentId: created.id },
      input.adjustments ?? [],
    );
    // DX-389: el comprobante nace con el abono, en la misma transacción.
    const proof = input.proof
      ? await tx.paymentProof
          .create({
            data: {
              tenantId,
              paymentId: created.id,
              uploadId: input.proof.uploadId,
              key: input.proof.key,
              mime: input.proof.mime,
              size: input.proof.size,
              sha256: input.proof.sha256,
              name: input.proof.name,
              createdById: input.createdById ?? null,
            },
            select: { id: true },
          })
          // La subida ya respalda otro abono (único por clínica): 400 en
          // español, y la transacción entera se deshace.
          .catch((error: unknown) => {
            if (isProofUploadReuse(error)) {
              throw new BadRequestException(PROOF_ALREADY_USED_MESSAGE);
            }
            throw error;
          })
      : null;
    // DX-570: las líneas del vuelto, con el abono (antes del recibo y del
    // ajuste de caja tardío). El cuadre lo repite la BD al COMMIT.
    const changeLines = input.cashChange
      ? await insertChangeLines(
          tx,
          { tenantId, paymentId: created.id },
          input.cashChange.lines,
        )
      : [];
    const entity = mapToEntity(
      {
        ...created,
        receipt: null,
        splitHead: null,
        methodAdjustments,
        proof: input.proof ? { id: proof?.id ?? '' } : null,
        changeLines: [],
      },
      timeZone,
    );
    if (input.cashChange) entity.cashChange = input.cashChange;
    // DX-027: con fecha de un día cuya caja ya cerró, es un ajuste de la
    // caja abierta (o pendiente), con enlace a la cerrada. DX-516: por lo
    // cobrado (importe ± ajustes), que es lo que entra en el cajón.
    // DX-570: con vuelto, entra lo recibido y cada línea sale de su grupo.
    if (cash.late && created.createdById) {
      await recordLatePaymentAdjustment(
        tx,
        {
          ...created,
          amount: new Prisma.Decimal(
            input.cashChange?.tendered ?? entity.collectedAmount,
          ),
          createdById: created.createdById,
        },
        cash.late,
        changeLines,
      );
    }
    // DX-051 (R4): la base del abono nace con él si se convirtió a la moneda
    // que el plan tiene con su fila bloqueada y con el día civil con que se
    // guardó; el plan queda encolado y el reparto corre tras el COMMIT. Si
    // no, el barrido la crea después (R9.3).
    const planAmount = input.planAmount;
    const converts =
      planAmount !== null &&
      planAmount.planCurrency === planCurrency &&
      planAmount.rateDate === entity.paidOn &&
      // DX-375: la base sale de la tasa congelada; sin ella, tampoco base.
      (input.currency === planCurrency || freeze !== null);
    // DX-579: una venta no tiene plan: lleva equivalente, pero no base.
    const withBase = converts && created.treatmentPlanId !== null;
    if (withBase && planAmount && created.treatmentPlanId) {
      await tx.paymentPlanAmount.create({
        data: {
          paymentId: created.id,
          tenantId,
          treatmentPlanId: created.treatmentPlanId,
          amount: planAmount.amount,
          currency: planAmount.planCurrency,
          rateDate: new Date(`${planAmount.rateDate}T00:00:00.000Z`),
        },
        select: { paymentId: true },
      });
      await enqueuePlanRebalance(tx, tenantId, created.treatmentPlanId);
    }
    return {
      entity,
      planCurrency: targetCurrency,
      // DX-390: lo que la línea suma en la moneda del plan para el recibo
      // (la base, con la tasa congelada aquí); `null` si quedó «sin tasa».
      equivalentAmount:
        input.currency === targetCurrency
          ? entity.amount
          : converts && planAmount
            ? planAmount.amount
            : null,
      rateInvalidated: frozen !== null && freeze === null,
      targetBalance,
      receiptRow: {
        id: created.id,
        tenantId,
        locationId,
        treatmentPlanId: created.treatmentPlanId,
        openingBalanceId: created.openingBalanceId,
        productSaleId: created.productSaleId,
        patientId: created.patientId,
        amount: entity.amount,
        currency: created.currency,
        method: created.method,
        paymentMethodName: created.paymentMethod?.name ?? null,
        reference: created.reference,
        paidAt: created.paidAt,
        paidOn: entity.paidOn,
        createdById: created.createdById,
        adjustments: entity.adjustments,
        cashChange: input.cashChange ?? null,
      },
    };
  }

  /**
   * DX-182: el saldo del plan tras el abono para su recibo, calculado aquí,
   * con el plan bloqueado por esta transacción (`lockPlan`) y el abono y su
   * base ya insertados: los abonos al mismo plan se ponen en fila en ese
   * bloqueo, así que la foto incluye exactamente los anteriores y este. Sin
   * `compute` (o sin plan: saldo migrado) vale el calculado fuera.
   */
  private async balanceForReceipt(
    tx: Prisma.TransactionClient,
    planId: string | null | undefined,
    paymentIds: readonly string[],
    compute: ReceiptBalanceInTx | undefined,
    fallback: ReceiptPlanBalance | null,
  ): Promise<ReceiptPlanBalance | null> {
    if (!compute || !planId) return fallback;
    const tenantId = this.tenantContext.requireTenantId();
    const snapshot = await readPlanBalanceSnapshotIn(tx, tenantId, planId);
    if (!snapshot) return null;
    return compute({
      planId,
      paymentIds,
      snapshot,
      creditMovements: await netCreditIn(
        tx,
        tenantId,
        planId,
        snapshot.plan.currency,
      ),
    });
  }

  /**
   * DB-014 / DX-109: el plan se vuelve a validar DENTRO de la transacción del
   * INSERT, vivo y con el paciente del abono, y queda bloqueado hasta el
   * COMMIT: nadie puede retirarlo entre la comprobación y el alta (la FK
   * compuesta no mira `deletedAt`). DX-182: FOR NO KEY UPDATE, no FOR SHARE:
   * FOR SHARE no pone en fila a dos abonos al mismo plan, y el saldo del
   * recibo de cada uno tiene que incluir a los anteriores. Es el primer
   * bloqueo de la transacción (el orden «plan primero» de todo escritor de
   * abonos, R6), así que no hay mejora de SHARE a UPDATE entre dos abonos que
   * se crucen; no choca con el FOR KEY SHARE de las FK hacia el plan. En el MISMO
   * SELECT se lee el estado: un plan rechazado o cancelado no admite abonos
   * (409). COMPLETED sí. Devuelve la moneda del plan (DX-051: la de la base).
   */
  private async lockPlan(
    tx: Prisma.TransactionClient,
    input: CreatePaymentRepoInput,
  ): Promise<string> {
    const [plan] = await tx.$queryRaw<
      { id: string; status: TreatmentPlanStatus; currency: string }[]
    >`
      SELECT "id", "status", "currency" FROM "treatment_plans"
       WHERE "id" = ${input.treatmentPlanId}::uuid
         AND "patientId" = ${input.patientId}::uuid
         AND "deletedAt" IS NULL
       FOR NO KEY UPDATE`;
    if (!plan) {
      throw new NotFoundException('Plan de tratamiento no encontrado');
    }
    if (!isPlanBillable(plan.status)) {
      throw new ConflictException(notBillableMessage(plan.status));
    }
    return plan.currency;
  }

  /**
   * DX-262: el saldo migrado del abono, vivo y del paciente, bloqueado FOR
   * UPDATE hasta el COMMIT (dos abonos simultáneos al mismo saldo se ponen en
   * fila y el segundo ve el primero), en su moneda y sin pasarse de lo
   * pendiente (400). Devuelve el saldo tras el abono para el recibo.
   */
  private async lockOpeningBalance(
    tx: Prisma.TransactionClient,
    input: CreatePaymentRepoInput,
  ): Promise<ReceiptPlanBalance> {
    const tenantId = this.tenantContext.requireTenantId();
    const [balance] = await tx.$queryRaw<
      { amount: Prisma.Decimal; currency: string; locationId: string }[]
    >`
      SELECT "amount", "currency", "locationId" FROM "opening_balances"
       WHERE "tenantId" = ${tenantId}::uuid
         AND "id" = ${input.openingBalanceId}::uuid
         AND "patientId" = ${input.patientId}::uuid
         AND "voidedAt" IS NULL
       FOR UPDATE`;
    if (!balance) {
      throw new NotFoundException(OPENING_BALANCE_NOT_FOUND_MESSAGE);
    }
    if (balance.currency !== input.currency) {
      throw new BadRequestException(
        openingBalanceCurrencyMessage(balance.currency),
      );
    }
    const [{ paid }] = await tx.$queryRaw<{ paid: Prisma.Decimal | null }[]>`
      SELECT sum("amount") AS "paid" FROM "payments"
       WHERE "tenantId" = ${tenantId}::uuid
         AND "openingBalanceId" = ${input.openingBalanceId}::uuid
         AND "currency" = ${balance.currency}
         AND "deletedAt" IS NULL`;
    const amountCents = toCents(balance.amount.toNumber());
    const paidCents = toCents(paid?.toNumber() ?? 0);
    const pendingCents = amountCents - paidCents;
    const thisCents = toCents(input.amount);
    if (thisCents > pendingCents) {
      throw new BadRequestException(
        pendingCents <= 0
          ? OPENING_BALANCE_PAID_MESSAGE
          : openingBalanceOverpaidMessage(
              pendingCents / 100,
              balance.currency,
              await this.locationFormatIn(tx, balance.locationId),
              await this.currencyTextsIn(tx),
            ),
      );
    }
    return {
      currency: balance.currency,
      billable: amountCents / 100,
      paid: (paidCents + thisCents) / 100,
      balance: (pendingCents - thisCents) / 100,
    };
  }

  locationFormat(locationId: string): Promise<RegionalFormat> {
    return this.prisma.runWithTenant((tx) =>
      this.locationFormatIn(tx, locationId),
    );
  }

  clinicCurrencyTexts(): Promise<CurrencyTexts> {
    return this.prisma.runWithTenant((tx) => this.currencyTextsIn(tx));
  }

  /** DX-517-bis: el texto propio de cada moneda de la clínica, solo para pintar. */
  private async currencyTextsIn(
    tx: Prisma.TransactionClient,
  ): Promise<CurrencyTexts> {
    const tenant = await tx.tenant.findUnique({
      where: { id: this.tenantContext.requireTenantId() },
      select: { currencyTexts: true },
    });
    return tenant ? readCurrencyTexts(tenant.currencyTexts) : NO_CURRENCY_TEXTS;
  }

  /** G1-B: formato de una sede (la del dato, R12), solo para pintar (I4). */
  private async locationFormatIn(
    tx: Prisma.TransactionClient,
    id: string,
  ): Promise<RegionalFormat> {
    const location = await tx.location.findFirst({
      where: { id, tenantId: this.tenantContext.requireTenantId() },
      select: { locale: true, hourCycle: true },
    });
    return requireLocationFormat({
      id,
      locale: location?.locale ?? null,
      hourCycle: location?.hourCycle ?? null,
    });
  }

  async resolvePaidOn(paidAt: Date | { civilDate: string }): Promise<string> {
    if (!(paidAt instanceof Date)) return paidAt.civilDate;
    const tenantId = this.tenantContext.requireTenantId();
    return this.prisma.runWithTenant(async (tx) => {
      // La misma sede que usará `insert`.
      const locationId = await this.tenantContext.writeLocationId(tx);
      const timeZone = (
        await resolveLocationTimeZones(tx, tenantId, [locationId])
      )(locationId);
      return civilDateIn(paidAt, timeZone);
    });
  }

  async siteToday(now: Date): Promise<SiteToday | null> {
    const tenantId = this.tenantContext.requireTenantId();
    return this.prisma.runWithTenant(async (tx) => {
      const locationId = await this.tenantContext.writeLocationId(tx);
      const zones = await loadLocationZones(tx, tenantId, [locationId]);
      const timeZone = zones.configured.get(locationId);
      return timeZone === undefined
        ? null
        : { today: civilDateIn(now, timeZone), timeZone };
    });
  }

  async findById(id: string): Promise<Payment | null> {
    return this.prisma.runWithTenant(async (tx) =>
      this.toEntity(
        tx,
        await tx.payment.findFirst({
          where: { id, deletedAt: null },
          include: PAYMENT_INCLUDE,
        }),
      ),
    );
  }

  async findProof(paymentId: string): Promise<PaymentProofRecord | null> {
    const tenantId = this.tenantContext.requireTenantId();
    return this.prisma.runWithTenant(async (tx) => {
      // RLS acota a la clínica: el abono de otra no existe aquí. Un abono
      // anulado conserva su comprobante (es evidencia para conciliar).
      const row = await tx.paymentProof.findFirst({
        where: { tenantId, paymentId },
        include: {
          payment: { select: { patientId: true, locationId: true } },
        },
      });
      if (!row) return null;
      return {
        paymentId: row.paymentId,
        patientId: row.payment.patientId,
        locationId: row.payment.locationId,
        attachment: {
          uploadId: row.uploadId,
          key: row.key,
          mime: row.mime as PaymentProofAttachment['mime'],
          size: row.size,
          sha256: row.sha256,
          name: row.name,
        },
      };
    });
  }

  async proofKeyInUse(key: string): Promise<boolean> {
    // DX-044 (DB-019): una sentencia, una ida y vuelta.
    const [count] = await this.prisma.readWithTenant((db) => [
      db.paymentProof.count({
        where: { tenantId: this.tenantContext.requireTenantId(), key },
      }),
    ]);
    return count > 0;
  }

  async findByIdempotencyKey(
    idempotencyKey: string,
  ): Promise<IdempotentPayment | null> {
    // RLS (runWithTenant) scopes this to the current tenant, matching the
    // (tenantId, idempotencyKey) unique index. NOT filtered by `deletedAt`: a
    // replay must resolve to the SAME row even if it was later voided, so we
    // never insert a duplicate for a key that already exists.
    return this.prisma.runWithTenant(async (tx) => {
      const row = await tx.payment.findFirst({
        where: { idempotencyKey },
        include: PAYMENT_INCLUDE,
      });
      const payment = await this.toEntity(tx, row);
      if (!row || !payment) return null;
      return { payment, requestFingerprint: row.idempotencyFingerprint };
    });
  }

  /**
   * Revisión DX-390: la guarda del saldo a favor sin confirmar. Bloquea el
   * plan FOR NO KEY UPDATE ANTES que nada (el primer bloqueo de la
   * transacción, el mismo orden «plan primero» de todo escritor de abonos, R6):
   * espera a cualquier abono en curso al plan (que lo tiene FOR NO KEY UPDATE, DX-182) y pone
   * en fila otro cobro dividido. Con el plan bloqueado, la cuenta ve todo lo
   * confirmado: si creció desde la lectura de lo pendiente, 409. NO KEY: no
   * choca con el FOR KEY SHARE de las FK que apuntan al plan.
   */
  private async assertPlanMovementsUnchanged(
    tx: Prisma.TransactionClient,
    treatmentPlanId: string | null,
    planMovementsSeen: number,
  ): Promise<void> {
    if (!treatmentPlanId) return;
    const tenantId = this.tenantContext.requireTenantId();
    await tx.$queryRaw`
      SELECT 1 FROM "treatment_plans"
       WHERE "tenantId" = ${tenantId}::uuid AND "id" = ${treatmentPlanId}::uuid
         FOR NO KEY UPDATE`;
    const count = await this.planMovements(tx, treatmentPlanId);
    if (count !== planMovementsSeen) {
      throw new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        code: SPLIT_PAYMENT_BALANCE_CHANGED,
        message: SPLIT_PAYMENT_BALANCE_CHANGED_MESSAGE,
      });
    }
  }

  async countPlanMovements(treatmentPlanId: string): Promise<number> {
    return this.prisma.runWithTenant((tx) =>
      this.planMovements(tx, treatmentPlanId),
    );
  }

  /**
   * Abonos (vivos y anulados: un abono nunca se borra) más asientos de saldo
   * a favor del plan (traspasos y devoluciones, DX-253: tampoco se borran).
   * DX-463: un traspaso al plan a la vez que un cobro cambia lo pendiente sin
   * ser un abono, así que también cuenta; la cuenta solo crece.
   */
  private async planMovements(
    tx: Prisma.TransactionClient,
    treatmentPlanId: string,
  ): Promise<number> {
    const tenantId = this.tenantContext.requireTenantId();
    const payments = await tx.payment.count({
      where: { tenantId, treatmentPlanId },
    });
    const entries = await tx.patientCreditEntry.count({
      where: { tenantId, treatmentPlanId },
    });
    return payments + entries;
  }

  async findSplit(splitId: string): Promise<SplitPaymentRecord | null> {
    // payments_tenant_split_line_key; RLS acota a la clínica. Sin filtrar por
    // `deletedAt`, como `findByIdempotencyKey`: el reintento devuelve el cobro
    // tal como quedó.
    return this.prisma.runWithTenant(async (tx) => {
      const rows = await tx.payment.findMany({
        where: { tenantId: this.tenantContext.requireTenantId(), splitId },
        include: PAYMENT_INCLUDE,
        orderBy: { splitLine: 'asc' },
      });
      if (rows.length === 0) return null;
      const payments = await this.toEntities(tx, rows);
      return {
        splitId,
        receiptNumber: payments[0].receiptNumber,
        payments,
      };
    });
  }

  // OJO: listByPlan/listByPatient NO filtran por sede a propósito. El plan y
  // el paciente son de la CLÍNICA, no de una sede; filtrarlos haría que el
  // saldo del paciente cambiara según desde qué sede se mire, que es
  // justamente lo contrario de la "ficha centralizada" que define este modelo.
  async listByPlan(treatmentPlanId: string): Promise<Payment[]> {
    return this.prisma.runWithTenant(async (tx) => {
      const payments = await tx.payment.findMany({
        where: { treatmentPlanId, deletedAt: null },
        include: PAYMENT_INCLUDE,
        orderBy: [{ paidAt: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }],
      });
      return this.toEntities(tx, payments);
    });
  }

  async balancePayments(
    treatmentPlanId: string,
    planCurrency: string,
  ): Promise<PlanBalancePayments> {
    return this.prisma.runWithTenant(async (tx) => {
      // Una sentencia: la fila resumen (id NULL) con la suma y el conteo de
      // los abonos en la moneda del plan, y los de otra moneda uno a uno.
      const rows = await tx.$queryRaw<
        {
          id: string | null;
          amount: Prisma.Decimal | null;
          count: number;
          currency: string;
          locationId: string | null;
          paidAt: Date | null;
          exchangeRateCurrency: string | null;
          exchangeRateFrom: Prisma.Decimal | null;
          exchangeRateTo: Prisma.Decimal | null;
          exchangeRateSource: ExchangeRateSource | null;
          exchangeRateDate: Date | null;
        }[]
      >`
        (SELECT NULL::uuid AS "id", sum(p."amount") AS "amount",
                count(*)::int AS "count", ${planCurrency}::text AS "currency",
                NULL::uuid AS "locationId", NULL::timestamp AS "paidAt",
                NULL::text AS "exchangeRateCurrency",
                NULL::numeric AS "exchangeRateFrom", NULL::numeric AS "exchangeRateTo",
                NULL::"ExchangeRateSource" AS "exchangeRateSource",
                NULL::date AS "exchangeRateDate"
           FROM "payments" p
          WHERE p."treatmentPlanId" = ${treatmentPlanId}::uuid
            AND p."deletedAt" IS NULL
            AND p."currency" = ${planCurrency})
        UNION ALL
        (SELECT p."id", p."amount", 1, p."currency", p."locationId", p."paidAt",
                p."exchangeRateCurrency", p."exchangeRateFrom", p."exchangeRateTo",
                p."exchangeRateSource", p."exchangeRateDate"
           FROM "payments" p
          WHERE p."treatmentPlanId" = ${treatmentPlanId}::uuid
            AND p."deletedAt" IS NULL
            AND p."currency" <> ${planCurrency}
          ORDER BY p."paidAt" DESC, p."createdAt" DESC, p."id" DESC)`;
      const summary = rows.find((r) => r.id === null);
      const others = rows.filter((r) => r.id !== null);
      const zoneOf =
        others.length === 0
          ? () => 'UTC'
          : await resolveLocationTimeZones(
              tx,
              this.tenantContext.requireTenantId(),
              others.map((r) => r.locationId!),
            );
      return {
        count: (summary?.count ?? 0) + others.length,
        paidInPlanCurrency: summary?.amount?.toNumber() ?? 0,
        otherCurrency: others.map((r) => ({
          id: r.id!,
          amount: r.amount!.toNumber(),
          currency: r.currency,
          paidOn: civilDateIn(r.paidAt!, zoneOf(r.locationId!)),
          exchangeRateCurrency: r.exchangeRateCurrency,
          frozenRate: frozenRateOf(r),
        })),
      };
    });
  }

  findReferenceMatches(params: {
    paymentMethodId: string;
    referenceNormalized: string;
    from: Date;
    to: Date;
  }): Promise<ReferenceMatch[]> {
    // payments_tenant_method_reference_idx (tenantId por RLS y el filtro).
    // DX-044 (DB-019): una sentencia, una ida y vuelta.
    return this.prisma
      .readWithTenant((db) => [
        db.payment.findMany({
          where: {
            tenantId: this.tenantContext.requireTenantId(),
            paymentMethodId: params.paymentMethodId,
            referenceNormalized: params.referenceNormalized,
            paidAt: { gte: params.from, lte: params.to },
            deletedAt: null,
          },
          select: {
            id: true,
            paidAt: true,
            amount: true,
            currency: true,
            receipt: RECEIPT_NUMBER_SELECT,
            splitHead: { select: { receipt: RECEIPT_NUMBER_SELECT } },
          },
          orderBy: [{ paidAt: 'desc' }, { id: 'desc' }],
          take: 5,
        }),
      ])
      .then(([rows]) =>
        rows.map((row) => ({
          id: row.id,
          paidAt: row.paidAt,
          amount: row.amount.toNumber(),
          currency: row.currency,
          receiptNumber: receiptNumberOf(
            row.receipt ?? row.splitHead?.receipt ?? null,
          ),
        })),
      );
  }

  async findOpeningBalance(id: string): Promise<OpeningBalanceTarget | null> {
    const tenantId = this.tenantContext.requireTenantId();
    return this.prisma.runWithTenant(async (tx) => {
      const balance = await tx.openingBalance.findFirst({
        where: { id, tenantId, voidedAt: null },
        select: {
          id: true,
          patientId: true,
          currency: true,
          amount: true,
          locationId: true,
        },
      });
      if (!balance) return null;
      const paid = await tx.payment.aggregate({
        where: {
          tenantId,
          openingBalanceId: id,
          currency: balance.currency,
          deletedAt: null,
        },
        _sum: { amount: true },
      });
      return {
        id: balance.id,
        patientId: balance.patientId,
        currency: balance.currency,
        amount: balance.amount.toNumber(),
        paid: paid._sum.amount?.toNumber() ?? 0,
        locationId: balance.locationId,
      };
    });
  }

  async listByOpeningBalance(openingBalanceId: string): Promise<Payment[]> {
    return this.prisma.runWithTenant(async (tx) => {
      const payments = await tx.payment.findMany({
        where: { openingBalanceId, deletedAt: null },
        include: PAYMENT_INCLUDE,
        orderBy: [{ paidAt: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }],
      });
      return this.toEntities(tx, payments);
    });
  }

  async listByPatient(patientId: string): Promise<Payment[]> {
    return this.prisma.runWithTenant(async (tx) => {
      const payments = await tx.payment.findMany({
        where: { patientId, deletedAt: null },
        include: PAYMENT_INCLUDE,
        orderBy: [{ paidAt: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }],
      });
      return this.toEntities(tx, payments);
    });
  }

  async findVoidTarget(id: string): Promise<PaymentVoidTarget | null> {
    return this.prisma.runWithTenant(async (tx) => {
      const payment = await tx.payment.findFirst({
        where: { id, deletedAt: null },
        select: {
          id: true,
          createdById: true,
          createdAt: true,
          locationId: true,
          splitId: true,
        },
      });
      if (!payment) {
        return null;
      }
      // DX-390: las líneas vivas de su cobro dividido, que se anulan juntas.
      const splitPaymentIds = payment.splitId
        ? (
            await tx.payment.findMany({
              where: {
                tenantId: this.tenantContext.requireTenantId(),
                splitId: payment.splitId,
                deletedAt: null,
              },
              select: { id: true },
              orderBy: { splitLine: 'asc' },
            })
          ).map((line) => line.id)
        : [];
      // "Hoy" es el día civil de la sede del abono (su horario), nunca el
      // UTC del servidor; ver `resolveLocationTimeZones`.
      const timeZoneOf = await resolveLocationTimeZones(
        tx,
        this.tenantContext.requireTenantId(),
        [payment.locationId],
      );
      return {
        id: payment.id,
        locationId: payment.locationId,
        createdById: payment.createdById,
        createdAt: payment.createdAt,
        timeZone: timeZoneOf(payment.locationId),
        splitPaymentIds,
      };
    });
  }

  async softDelete(id: string, audit: PaymentVoidAudit): Promise<boolean> {
    // Single atomic UPDATE ... WHERE id = ? AND deletedAt IS NULL (RLS
    // additionally scopes it to the current tenant) instead of a
    // findFirst-then-update pair -- that sequence let two concurrent voids
    // of the same payment both pass the "not yet voided" check (TOCTOU
    // race), since `update({ where: { id } })` alone never re-checked
    // `deletedAt`. `count` tells the caller, in one round trip, whether
    // THIS call actually voided the row. The audit (who/when/why, SEC-013)
    // goes in the SAME statement, so a voided row never lacks it.
    return this.prisma.runWithTenant(async (tx) => {
      const tenantId = this.tenantContext.requireTenantId();
      // DX-390: una línea de un cobro dividido se anula con todas sus líneas
      // vivas y su recibo único (un recibo, una anulación).
      const target = await tx.payment.findFirst({
        where: { id, deletedAt: null },
        select: { splitId: true, productSaleId: true },
      });
      if (!target) return false;
      const lineIds = target.splitId
        ? (
            await tx.payment.findMany({
              where: { tenantId, splitId: target.splitId, deletedAt: null },
              select: { id: true },
              orderBy: { splitLine: 'asc' },
            })
          ).map((line) => line.id)
        : [id];
      // DX-253: ni un abono de referencia de una devolución ni el que deja
      // al descubierto saldo a favor ya traspasado o devuelto se anulan
      // (409). Bloquea sus planes como el traspaso y la devolución.
      await assertVoidKeepsPatientCredit(tx, tenantId, lineIds);
      // DX-091: un abono de un período contable cerrado (su día civil en su
      // sede) no se anula (409 PERIOD_LOCKED), tampoco desde Caja o Estado de
      // cuenta (todos llegan aquí), salvo la excepción del ADMIN con motivo.
      const lines = await tx.payment.findMany({
        where: { tenantId, id: { in: lineIds } },
        select: { id: true, paidAt: true, locationId: true },
      });
      const zoneOf = await resolveLocationTimeZones(
        tx,
        tenantId,
        lines.map((line) => line.locationId),
      );
      const probes = lines.map((line) => {
        const timeZone = zoneOf(line.locationId);
        return {
          id: line.id,
          locationId: line.locationId,
          day: civilDateIn(line.paidAt, timeZone),
          timeZone,
        };
      });
      const lock = await guardFinancialLock(tx, {
        tenantId,
        operation: 'PAYMENT_VOID',
        probes,
        now: audit.voidedAt,
        actor: {
          userId: audit.voidedById,
          role: audit.voidedByRole,
          overrideReason: audit.lockOverrideReason ?? null,
        },
      });
      // DX-579: anular el cobro de una venta es anular la venta. Va antes que
      // los abonos: mismo orden que al vender (artículos, luego caja).
      if (
        target.productSaleId &&
        !(await this.voidProductSale(tx, target.productSaleId, audit))
      ) {
        return false;
      }
      if (lock.decision.kind === 'override') {
        await openLockOverride(tx, lineIds);
      }
      // Siempre en el orden de las líneas: dos anulaciones simultáneas de
      // líneas del mismo cobro bloquean en el mismo orden (sin interbloqueo).
      // La que llega segunda no anula la línea pedida y responde 404.
      let voided = false;
      for (const lineId of lineIds) {
        const done = await this.voidLine(tx, lineId, audit);
        if (lineId === id) voided = done;
      }
      if (!voided) return false;
      if (lock.decision.kind === 'override') {
        const { through, reason } = lock.decision;
        await closeLockOverride(tx);
        for (const probe of probes.filter((p) => p.day <= through)) {
          await recordLockOverride(tx, {
            tenantId,
            locationId: probe.locationId,
            operation: 'PAYMENT_VOID',
            paymentId: probe.id,
            businessDate: probe.day,
            lockedThrough: through,
            reason,
            actorUserId: audit.voidedById,
          });
        }
      }
      // DX-136: el recibo conserva su número y queda marcado ANULADO con la
      // misma fecha, autor y motivo, en la misma transacción. Los abonos
      // anteriores a la numeración no tienen recibo (0 filas). DX-390: el de
      // un cobro dividido es el de su línea 1.
      await tx.paymentReceipt.updateMany({
        where: { paymentId: target.splitId ?? id, voidedAt: null },
        data: {
          voidedAt: audit.voidedAt,
          voidedById: audit.voidedById,
          voidReason: audit.reason,
        },
      });
      return true;
    });
  }

  /**
   * DX-579: marca la venta como anulada y devuelve sus existencias. `false` si
   * ya lo estaba (otra anulación simultánea): las existencias vuelven una vez.
   */
  private async voidProductSale(
    tx: Prisma.TransactionClient,
    saleId: string,
    audit: PaymentVoidAudit,
  ): Promise<boolean> {
    const tenantId = this.tenantContext.requireTenantId();
    const { count } = await tx.productSale.updateMany({
      where: { id: saleId, tenantId, voidedAt: null },
      data: {
        voidedAt: audit.voidedAt,
        voidedById: audit.voidedById,
        voidReason: audit.reason,
      },
    });
    if (count === 0) return false;
    await returnSoldStock(
      tx,
      { tenantId, saleId },
      {
        tenantId,
        locationId: audit.request?.locationId ?? null,
        actor: { userId: audit.voidedById, role: audit.voidedByRole },
        requestId: audit.request?.requestId ?? null,
        ip: audit.request?.ip ?? null,
        userAgent: audit.request?.userAgent ?? null,
      },
    );
    return true;
  }

  /**
   * Anula un abono vivo en la transacción de `softDelete`: su imputación, su
   * ajuste de caja y los compromisos que cumplía. `false` si ya no estaba vivo.
   */
  private async voidLine(
    tx: Prisma.TransactionClient,
    lineId: string,
    audit: PaymentVoidAudit,
  ): Promise<boolean> {
    const tenantId = this.tenantContext.requireTenantId();
    // DX-051 (R12, pre-flight C1): plan FOR SHARE, la fila del abono, su
    // base FOR UPDATE y los ítems de sus imputaciones ANTES de anularlo. Un reparto
    // concurrente o espera a esta anulación (y al leer la liveness tras su
    // bloqueo ya lo ve anulado) o termina antes (y el DELETE de abajo borra
    // lo que imputó).
    const planId = await lockPaymentAllocations(tx, tenantId, lineId);
    const result = await tx.payment.updateMany({
      where: { id: lineId, deletedAt: null },
      data: {
        deletedAt: audit.voidedAt,
        voidedAt: audit.voidedAt,
        voidedById: audit.voidedById,
        voidReason: audit.reason,
      },
    });
    if (result.count === 0) return false;
    if (planId) await removeVoidedAllocations(tx, tenantId, lineId, planId);
    // DX-027: si contaba en una caja ya cerrada, la anulación es un ajuste
    // en la caja abierta de quien anula (la cerrada no cambia).
    await recordVoidAdjustment(tx, {
      tenantId: this.tenantContext.requireTenantId(),
      paymentId: lineId,
      voidedById: audit.voidedById,
    });
    // DX-215 (BE-032): cada compromiso de pago CUMPLIDO del paciente en
    // su moneda para el que contaba este abono, si ya no queda cubierto, vuelve a OPEN (o
    // BROKEN pasada su fecha), auditado, en esta misma transacción.
    await reopenPromiseOnVoid(tx, {
      tenantId: this.tenantContext.requireTenantId(),
      paymentId: lineId,
      now: audit.voidedAt,
      actor: { userId: audit.voidedById, role: audit.voidedByRole },
      locationId: audit.request?.locationId ?? null,
      requestId: audit.request?.requestId ?? null,
      ip: audit.request?.ip ?? null,
      userAgent: audit.request?.userAgent ?? null,
    });
    // DX-571: si estaba conciliado con un movimiento del extracto, el
    // emparejado se cierra y el movimiento vuelve a «Movimiento sin abono».
    await releaseBankMatchOnVoid(tx, {
      tenantId: this.tenantContext.requireTenantId(),
      paymentId: lineId,
      voidedById: audit.voidedById,
    });
    return true;
  }

  async listReceivedInRange(
    params: ListPaymentsReceivedInRangeParams,
  ): Promise<ReceivedPayment[]> {
    // La CAJA del período sí es por sede (es lo que se arquea): `periodScope`
    // filtra por la sede activa si la hay.
    return this.prisma.runWithTenant(
      async (tx) => {
        const scope = await this.periodScope(tx, params);
        const payments = await tx.payment.findMany({
          where: { deletedAt: null, ...scope.where },
          include: PAYMENT_INCLUDE,
          orderBy: { paidAt: 'desc' },
        });
        return payments.map((payment) =>
          mapToEntity(payment, scope.timeZoneOf(payment.locationId)),
        );
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }

  /**
   * DX-044 (DB-007): `listReceivedInRange` agregado en la BD. El día civil de
   * cada abono se calcula en SQL con la zona de SU sede (la misma que
   * `periodScope` leyó, pasada como tabla `unnest`), y se agrupa por lo que
   * decide su conversión: día, moneda, importe y tasa congelada. Una
   * consulta de abonos (más la de zonas de `periodScope`), sin filas
   * completas ni includes.
   */
  async aggregateReceivedInRange(
    params: ListPaymentsReceivedInRangeParams,
  ): Promise<ReceivedPaymentGroup[]> {
    return this.prisma.runWithTenant(
      async (tx) => {
        const scope = await this.periodScope(tx, params);
        if (scope.zones.size === 0) return [];
        const ids = [...scope.zones.keys()];
        const zones = ids.map((id) => scope.zones.get(id)!);
        const rows = await tx.$queryRaw<
          {
            currency: string;
            paidOn: string;
            amount: Prisma.Decimal;
            exchangeRateCurrency: string | null;
            exchangeRateFrom: Prisma.Decimal | null;
            exchangeRateTo: Prisma.Decimal | null;
            exchangeRateSource: ExchangeRateSource | null;
            exchangeRateDate: Date | null;
            count: number;
          }[]
        >`
          SELECT p."currency",
                 to_char((p."paidAt" AT TIME ZONE 'UTC') AT TIME ZONE z."zone", 'YYYY-MM-DD') AS "paidOn",
                 p."amount",
                 p."exchangeRateCurrency",
                 p."exchangeRateFrom",
                 p."exchangeRateTo",
                 p."exchangeRateSource",
                 p."exchangeRateDate",
                 count(*)::int AS "count"
            FROM "payments" p
            JOIN unnest(${ids}::uuid[], ${zones}::text[]) AS z("locationId", "zone")
              ON z."locationId" = p."locationId"
           WHERE p."tenantId" = ${this.tenantContext.requireTenantId()}::uuid
             AND p."deletedAt" IS NULL
             AND ${scope.sql}
           GROUP BY 1, 2, 3, 4, 5, 6, 7, 8
           ORDER BY 2, 1, 3`;
        return rows.map((row) => ({
          currency: row.currency,
          paidOn: row.paidOn,
          amount: row.amount.toNumber(),
          exchangeRateCurrency: row.exchangeRateCurrency,
          frozenRate: frozenRateOf(row),
          count: row.count,
        }));
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }

  async listForCashRegister(
    params: ListCashRegisterParams,
  ): Promise<CashRegisterPage> {
    const locationId = this.tenantContext.getLocationId();

    return this.prisma.runWithTenant(
      async (tx) => {
        // La caja es por sede, igual que listReceivedInRange: es lo que se
        // arquea. El período se corta en la zona de cada sede (DX-097), leída
        // en esta misma foto; ver `periodScope` para los índices que la sirven.
        const scope = await this.periodScope(tx, params);
        const medium = params.paymentMethod;
        // SEC-043: el ajuste de la clínica leído en esta misma foto.
        const blindHidden =
          params.blindViewer === true &&
          (
            await tx.tenant.findUniqueOrThrow({
              where: { id: this.tenantContext.requireTenantId() },
              select: { cashBlindClose: true },
            })
          ).cashBlindClose;
        const where: Prisma.PaymentWhereInput = {
          deletedAt: null,
          ...scope.where,
          ...(params.method ? { method: params.method } : {}),
          // DX-515: con o sin nº de factura externa (para cuadrar lo facturado).
          ...(params.externalInvoice === 'WITH'
            ? { externalInvoiceNumber: { not: null } }
            : params.externalInvoice === 'WITHOUT'
              ? { externalInvoiceNumber: null }
              : {}),
          // En AND: `scope.where` ya trae su propio OR (una rama por sede).
          AND: [
            // DX-395: el medio, y si es inicial también los abonos sin medio
            // de su método (réplicas anteriores), como los nombra el resumen.
            ...(medium
              ? [
                  {
                    OR: [
                      { paymentMethodId: medium.id },
                      ...(medium.legacyMethod
                        ? [
                            {
                              paymentMethodId: null,
                              method: medium.legacyMethod,
                            },
                          ]
                        : []),
                    ],
                  },
                ]
              : []),
          ],
        };
        // SEC-043: el resumen no suma lo que cuenta en una caja abierta de
        // cualquiera (también la de otra recepcionista, que podría pasarle la
        // cifra): el abono de esa caja, el que llegó tarde (LATE_PAYMENT) y el
        // anulado que la descuenta (VOID). Las filas sí salen, sin importe.
        const summaryWhere: Prisma.PaymentWhereInput = blindHidden
          ? { AND: [where, { NOT: IN_OPEN_CASH_SESSION }] }
          : where;

        // Página, conteo, agregado y sede en la MISMA transacción REPEATABLE
        // READ: todas las sentencias ven la misma foto, así que un abono
        // registrado o anulado a mitad de camino no puede dejar un total que
        // describa otras filas que las devueltas (en READ COMMITTED, el nivel
        // por defecto, cada sentencia vería su propia foto).
        const [rows, total, groups, scopeLocation, methods, adjustmentGroups] =
          await Promise.all([
            tx.payment.findMany({
              where,
              select: CASH_PAYMENT_SELECT,
              // Varios abonos pueden compartir `paidAt` (los registrados solo
              // con fecha caen al mediodía de la sede): sin un desempate estable
              // la paginación podría repetir o saltarse filas entre páginas.
              // Desempate por alta y luego por id: dentro de un día, los
              // registrados solo con fecha comparten el mediodía (DX-097).
              orderBy: [
                { paidAt: 'desc' },
                { createdAt: 'desc' },
                { id: 'desc' },
              ],
              skip: params.skip,
              take: params.take,
            }),
            tx.payment.count({ where }),
            tx.payment.groupBy({
              by: ['currency', 'method', 'paymentMethodId'],
              where: summaryWhere,
              _sum: { amount: true },
              _count: { _all: true },
              orderBy: [
                { currency: 'asc' },
                { method: 'asc' },
                { paymentMethodId: 'asc' },
              ],
            }),
            locationId
              ? tx.location.findFirst({
                  // El interceptor ya la validó (activa y de esta clínica); se
                  // repite el filtro para que una sede retirada entre la
                  // validación y esta lectura no reaparezca como alcance.
                  where: { id: locationId, deletedAt: null },
                  select: { id: true, name: true },
                })
              : Promise.resolve(null),
            // DX-377: el catálogo es corto (decenas de filas como mucho).
            tx.clinicPaymentMethod.findMany({
              select: { id: true, name: true, legacyMethod: true },
            }),
            // DX-516: los ajustes de esos mismos abonos, por moneda y tipo.
            tx.paymentAdjustment.groupBy({
              by: ['currency', 'type'],
              where: { payment: summaryWhere },
              _sum: { amount: true },
              _count: { _all: true },
              orderBy: [{ currency: 'asc' }, { type: 'asc' }],
            }),
          ]);
        const catalog = catalogOf(methods);
        // SEC-043: qué filas de la página cuentan en una caja abierta (el
        // caso de uso les quita el importe), en esta misma foto.
        const inOpenSession = blindHidden
          ? new Set(
              (
                await tx.payment.findMany({
                  where: {
                    id: { in: rows.map((row) => row.id) },
                    ...IN_OPEN_CASH_SESSION,
                  },
                  select: { id: true },
                })
              ).map((row) => row.id),
            )
          : new Set<string>();

        // La zona de cada sede ya se leyó para el período, en la misma foto:
        // el `canVoid` de cada fila usa el mismo "hoy" que la anulación.
        return {
          items: rows.map((row) => ({
            ...mapToCashRow(row, scope.timeZoneOf, catalog),
            inOpenCashSession: inOpenSession.has(row.id),
          })),
          total,
          groups: groups.map((group) => ({
            currency: group.currency,
            method: group.method,
            paymentMethod: methodRefOf(
              catalog,
              group.paymentMethodId,
              group.method,
            ),
            total: group._sum.amount?.toNumber() ?? 0,
            count: group._count._all,
          })),
          adjustmentGroups: adjustmentGroups.map((group) => ({
            currency: group.currency,
            type: group.type,
            total: group._sum.amount?.toNumber() ?? 0,
            count: group._count._all,
          })),
          scopeLocation,
          blindHidden,
        };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }
}
