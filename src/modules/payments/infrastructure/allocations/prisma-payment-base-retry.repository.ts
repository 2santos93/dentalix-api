import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../../shared/prisma/prisma.service';
import { TenantContextService } from '../../../../shared/tenancy/tenant-context.service';
import { resolveLocationTimeZones } from '../../../../shared/locations/location-time-zone';
import { civilDateIn, parseCivilDate } from '../../../../shared/time/civil-day';
import {
  frozenRateOf,
  type FrozenRateColumns,
} from '../repositories/frozen-exchange-rate.mapper';
import type {
  PaymentBaseBacklog,
  PaymentBaseRetryCandidate,
  PaymentBaseRetryFailure,
  PaymentBaseRetryRepository,
  PaymentRatePendingDay,
  PostponeResult,
} from '../../domain/ports/payment-base-retry-repository.port';
import { pendingOnDayOf } from '../../domain/payment-rate-pending-day';

/** Hora UTC de la BD: las columnas son `timestamp(3)` sin zona, en UTC. */
const NOW = Prisma.sql`timezone('UTC', now())`;

/**
 * `payment_base_retries` (DX-380), RLS FORCE: todo en la clínica del
 * contexto con `tenantId` explícito, salvo `dueTenantIds`, que llama a la
 * función del barrido (SECURITY INVOKER: recorre las clínicas fijando su
 * tenant, así que solo lee lo de cada una) en una sola sentencia.
 */
@Injectable()
export class PrismaPaymentBaseRetryRepository implements PaymentBaseRetryRepository {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tenantContext: TenantContextService,
  ) {}

  async dueTenantIds(): Promise<string[]> {
    // Fuera de una transacción de la app: el set_config local de la función
    // muere con la transacción implícita de la sentencia.
    const rows = await this.prisma.$queryRaw<{ id: string }[]>`
      SELECT t AS "id" FROM dx_payment_allocation_sweep_tenants() AS t`;
    return rows.map((r) => r.id);
  }

  async due(limit: number): Promise<PaymentBaseRetryCandidate[]> {
    const tenantId = this.tenantContext.requireTenantId();
    return this.prisma.runWithTenant(async (tx) => {
      // El orden es el del índice payment_base_retries_due_idx.
      const rows = await tx.$queryRaw<
        ({
          paymentId: string;
          attempts: number;
          wakeCount: number;
          amount: Prisma.Decimal;
          currency: string;
          paidAt: Date;
          locationId: string;
          voided: boolean;
          targetCurrency: string | null;
          planCurrency: string | null;
          hasBase: boolean;
        } & FrozenRateColumns)[]
      >`
        SELECT r."paymentId", r."attempts", r."wakeCount",
               p."amount", p."currency", p."paidAt", p."locationId",
               p."deletedAt" IS NOT NULL AS "voided",
               p."exchangeRateCurrency", p."exchangeRateFrom",
               p."exchangeRateTo", p."exchangeRateSource", p."exchangeRateDate",
               COALESCE(t."currency", o."currency", s."currency") AS "targetCurrency",
               CASE WHEN t."deletedAt" IS NULL THEN t."currency" END AS "planCurrency",
               EXISTS (
                 SELECT 1 FROM "payment_plan_amounts" b
                  WHERE b."tenantId" = p."tenantId" AND b."paymentId" = p."id"
               ) AS "hasBase"
          FROM "payment_base_retries" r
          JOIN "payments" p
            ON p."tenantId" = r."tenantId" AND p."id" = r."paymentId"
          LEFT JOIN "treatment_plans" t
            ON t."tenantId" = p."tenantId" AND t."id" = p."treatmentPlanId"
          LEFT JOIN "opening_balances" o
            ON o."tenantId" = p."tenantId" AND o."id" = p."openingBalanceId"
          LEFT JOIN "product_sales" s
            ON s."tenantId" = p."tenantId" AND s."id" = p."productSaleId"
         WHERE r."tenantId" = ${tenantId}::uuid
           AND r."nextAttemptAt" <= ${NOW}
         ORDER BY r."nextAttemptAt", r."paymentId"
         LIMIT ${limit}::int`;
      if (rows.length === 0) return [];
      // DX-097: la fecha de la tasa es el día civil del abono en SU sede.
      const zoneOf = await resolveLocationTimeZones(
        tx,
        tenantId,
        rows.map((r) => r.locationId),
      );
      return rows.map((r) => ({
        paymentId: r.paymentId,
        attempts: r.attempts,
        wakeCount: r.wakeCount,
        live: !r.voided && r.targetCurrency !== null,
        amount: Number(r.amount),
        currency: r.currency,
        paidOn: civilDateIn(r.paidAt, zoneOf(r.locationId)),
        targetCurrency: r.targetCurrency ?? r.currency,
        planCurrency: r.planCurrency,
        hasBase: r.hasBase,
        exchangeRateCurrency: r.exchangeRateCurrency,
        frozenRate: frozenRateOf(r),
      }));
    });
  }

  async resolve(paymentId: string): Promise<void> {
    const tenantId = this.tenantContext.requireTenantId();
    // Borrado duro legítimo: la fila es estado operativo del reintento, no
    // dato de negocio (el abono y su base quedan).
    await this.prisma.runWithTenant(
      (tx) => tx.$executeRaw`
        DELETE FROM "payment_base_retries"
         WHERE "tenantId" = ${tenantId}::uuid
           AND "paymentId" = ${paymentId}::uuid`,
    );
  }

  async postpone(
    paymentId: string,
    failure: PaymentBaseRetryFailure,
  ): Promise<PostponeResult> {
    const tenantId = this.tenantContext.requireTenantId();
    // DX-413: condicional. Si `wake()` despertó la fila durante el intento
    // ("wakeCount" cambió), no se pisa: el reintento queda adelantado. Con la
    // fila bloqueada por un wake en curso, Postgres reevalúa el WHERE al
    // soltarse (READ COMMITTED) y tampoco aplaza.
    return this.prisma.runWithTenant(async (tx) => {
      const updated = await tx.$executeRaw`
        UPDATE "payment_base_retries"
           SET "attempts" = ${failure.attempts}::int,
               "lastReason" = ${failure.reason}::"PaymentBaseRetryReason",
               "nextAttemptAt" = ${NOW} + make_interval(secs => ${failure.delayMs / 1000}::float8),
               "updatedAt" = ${NOW}
         WHERE "tenantId" = ${tenantId}::uuid
           AND "paymentId" = ${paymentId}::uuid
           AND "wakeCount" = ${failure.wakeCount}::int`;
      if (updated > 0) return { postponed: true, wakeCount: null };
      // Otra sentencia (otra instantánea): ve el wake que acaba de confirmarse.
      const [row] = await tx.$queryRaw<{ wakeCount: number }[]>`
        SELECT "wakeCount" FROM "payment_base_retries"
         WHERE "tenantId" = ${tenantId}::uuid
           AND "paymentId" = ${paymentId}::uuid`;
      return { postponed: false, wakeCount: row?.wakeCount ?? null };
    });
  }

  async wake(): Promise<number> {
    const tenantId = this.tenantContext.requireTenantId();
    // Todas las filas de la clínica anotan el despertar; solo las aplazadas
    // se adelantan (LEAST no retrasa a las vencidas). `later` cuenta las que
    // estaban aplazadas.
    const rows = await this.prisma.runWithTenant(
      (tx) => tx.$queryRaw<{ later: boolean }[]>`
        WITH prev AS (
          SELECT "paymentId", "nextAttemptAt" > ${NOW} AS "later"
            FROM "payment_base_retries"
           WHERE "tenantId" = ${tenantId}::uuid
             FOR UPDATE
        )
        UPDATE "payment_base_retries" r
           SET "wakeCount" = r."wakeCount" + 1,
               "nextAttemptAt" = LEAST(r."nextAttemptAt", ${NOW}),
               "updatedAt" = ${NOW}
          FROM prev
         WHERE r."tenantId" = ${tenantId}::uuid
           AND r."paymentId" = prev."paymentId"
        RETURNING prev."later"`,
    );
    return rows.filter((r) => r.later).length;
  }

  async backlog(olderThanHours: number): Promise<PaymentBaseBacklog> {
    const tenantId = this.tenantContext.requireTenantId();
    const [row] = await this.prisma.runWithTenant(
      (tx) => tx.$queryRaw<{ count: number; oldestSince: Date | null }[]>`
        SELECT count(*)::int AS "count", min(r."createdAt") AS "oldestSince"
          FROM "payment_base_retries" r
          JOIN "payments" p
            ON p."tenantId" = r."tenantId" AND p."id" = r."paymentId"
         WHERE r."tenantId" = ${tenantId}::uuid
           AND p."deletedAt" IS NULL
           AND r."createdAt" <= ${NOW} - make_interval(hours => ${olderThanHours}::int)`,
    );
    return { count: row.count, oldestSince: row.oldestSince };
  }

  async pendingOnDay(
    date: string,
    currency: string,
  ): Promise<PaymentRatePendingDay> {
    const tenantId = this.tenantContext.requireTenantId();
    const day = parseCivilDate(date);
    if (day === null) return pendingOnDayOf([], currency, new Set(), false);
    // El día civil de una sede cae entre las 14:00 UTC del anterior y las
    // 12:00 UTC del siguiente (zonas de -12 a +14): con ±2 días se acota la
    // lectura y el día exacto se decide con la zona de cada sede.
    const from = new Date(`${day}T00:00:00Z`);
    from.setUTCDate(from.getUTCDate() - 2);
    const to = new Date(`${day}T00:00:00Z`);
    to.setUTCDate(to.getUTCDate() + 3);
    const [{ pairs, manual }, snapshot] = await Promise.all([
      this.prisma.runWithTenant(async (tx) => {
        // El destino, como en `due`: el plan aunque esté eliminado (el abono
        // sigue congelando su tasa) o el saldo migrado.
        const found = await tx.$queryRaw<
          {
            paidAt: Date;
            locationId: string;
            currency: string;
            targetCurrency: string;
          }[]
        >`
          SELECT p."paidAt", p."locationId", p."currency",
                 COALESCE(t."currency", o."currency", s."currency") AS "targetCurrency"
            FROM "payment_base_retries" r
            JOIN "payments" p
              ON p."tenantId" = r."tenantId" AND p."id" = r."paymentId"
            LEFT JOIN "treatment_plans" t
              ON t."tenantId" = p."tenantId" AND t."id" = p."treatmentPlanId"
            LEFT JOIN "opening_balances" o
              ON o."tenantId" = p."tenantId" AND o."id" = p."openingBalanceId"
          LEFT JOIN "product_sales" s
            ON s."tenantId" = p."tenantId" AND s."id" = p."productSaleId"
           WHERE r."tenantId" = ${tenantId}::uuid
             AND p."deletedAt" IS NULL
             AND p."exchangeRateFrom" IS NULL
             AND COALESCE(t."currency", o."currency", s."currency") IS NOT NULL
             AND p."currency" <> COALESCE(t."currency", o."currency", s."currency")
             AND ${currency} IN (p."currency", COALESCE(t."currency", o."currency", s."currency"))
             AND p."paidAt" >= ${from} AND p."paidAt" < ${to}`;
        if (found.length === 0) return { pairs: [], manual: new Set<string>() };
        const zoneOf = await resolveLocationTimeZones(
          tx,
          tenantId,
          found.map((r) => r.locationId),
        );
        // Las tasas manuales de ese día: la de respaldo necesita las dos
        // monedas del abono (salvo la base).
        const rates = await tx.$queryRaw<{ currency: string }[]>`
          SELECT "currency" FROM "manual_exchange_rates"
           WHERE "tenantId" = ${tenantId}::uuid AND "date" = ${day}::date`;
        return {
          pairs: found.filter(
            (r) => civilDateIn(r.paidAt, zoneOf(r.locationId)) === day,
          ),
          manual: new Set(rates.map((r) => r.currency)),
        };
      }),
      // Tabla global de la caché del proveedor (sin tenant ni RLS).
      this.prisma.exchangeRateSnapshot.findFirst({
        where: { date: day },
        select: { id: true },
      }),
    ]);
    return pendingOnDayOf(pairs, currency, manual, snapshot !== null);
  }
}
