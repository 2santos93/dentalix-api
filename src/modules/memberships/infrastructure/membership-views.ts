import { Prisma } from '@prisma/client';
import { requireLocationTimeZone } from '../../../shared/locations/location-time-zone';
import { fromCents, toCents } from '../../../shared/money/money';
import { civilDateIn } from '../../../shared/time/civil-day';
import {
  membershipYear,
  minimumTermEndsOn,
} from '../domain/membership-periods';
import type {
  MembershipChargeView,
  PatientMembershipView,
} from '../domain/membership-repository.port';
import { membershipStatus } from '../domain/membership-status';

export const isoDay = (value: Date): string => value.toISOString().slice(0, 10);
export const dayColumn = (day: string): Date =>
  new Date(`${day}T00:00:00.000Z`);

const MEMBERSHIP_INCLUDE = {
  location: { select: { id: true, name: true, timeZone: true } },
  benefits: {
    select: {
      catalogItemId: true,
      quantityPerYear: true,
      catalogItem: { select: { labelEs: true } },
    },
  },
} satisfies Prisma.PatientMembershipInclude;

interface ChargeRow {
  id: string;
  membershipId: string;
  kind: 'SIGNUP' | 'FEE';
  sequence: number;
  dueOn: Date;
  amount: Prisma.Decimal;
  paid: Prisma.Decimal;
  voidedAt: Date | null;
  voidReason: string | null;
}

interface UseRow {
  membershipId: string;
  catalogItemId: string;
  year: number;
  used: number;
}

/**
 * Las altas que cumplen `where`, con su estado, sus cuotas y lo que queda de
 * cada prestación, en TRES consultas por lote (sin N+1). El estado se calcula
 * hoy en la sede de cada alta. La cuenta del cupo es la del disparador
 * `dx_membership_benefit_quota`: en un grupo de alternativas gasta la que más.
 */
export async function membershipViewsIn(
  tx: Prisma.TransactionClient,
  tenantId: string,
  where: Prisma.PatientMembershipWhereInput,
  now: Date,
): Promise<PatientMembershipView[]> {
  const rows = await tx.patientMembership.findMany({
    where: { ...where, tenantId },
    include: MEMBERSHIP_INCLUDE,
    orderBy: [{ startsOn: 'desc' }, { createdAt: 'desc' }, { id: 'asc' }],
  });
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id);
  const charges = await tx.$queryRaw<ChargeRow[]>`
    SELECT ch."id", ch."membershipId", ch."kind"::text AS "kind",
           ch."sequence"::int AS "sequence", ch."dueOn",
           (i."price" - i."discount") AS "amount",
           coalesce((
             SELECT sum(a."amount") FROM "payment_allocations" a
              WHERE a."tenantId" = i."tenantId" AND a."treatmentPlanItemId" = i."id"
           ), 0)::numeric AS "paid",
           ch."voidedAt", ch."voidReason"
      FROM "membership_charges" ch
      JOIN "treatment_plan_items" i
        ON i."tenantId" = ch."tenantId" AND i."id" = ch."planItemId"
     WHERE ch."tenantId" = ${tenantId}::uuid
       AND ch."membershipId" = ANY(${ids}::uuid[])
     ORDER BY ch."dueOn" DESC, ch."kind" DESC, ch."sequence" DESC`;
  const uses = await tx.$queryRaw<UseRow[]>`
    SELECT g."membershipId", g."catalogItemId", g."year"::int AS "year",
           sum(g."n")::int AS "used"
      FROM (
        SELECT p."membershipId", p."catalogItemId", p."year", p."grp",
               max(p."n") AS "n"
          FROM (
            SELECT i."membershipId", i."catalogItemId", i."membershipYear" AS "year",
                   coalesce(tp."optionGroupId", tp."id") AS "grp", count(*) AS "n"
              FROM "treatment_plan_items" i
              JOIN "treatment_plans" tp
                ON tp."tenantId" = i."tenantId" AND tp."id" = i."planId"
             WHERE i."tenantId" = ${tenantId}::uuid
               AND i."membershipId" = ANY(${ids}::uuid[])
               AND i."membershipYear" IS NOT NULL
               AND i."deletedAt" IS NULL AND tp."deletedAt" IS NULL
               AND tp."status" NOT IN ('REJECTED', 'CANCELLED')
             GROUP BY 1, 2, 3, 4, tp."id"
          ) p
         GROUP BY 1, 2, 3, 4
      ) g
     GROUP BY 1, 2, 3`;

  return rows.map((row) => {
    const today = civilDateIn(now, requireLocationTimeZone(row.location));
    const startsOn = isoDay(row.startsOn);
    const endsOn = row.endsOn ? isoDay(row.endsOn) : null;
    const own = charges
      .filter((c) => c.membershipId === row.id)
      .map((c): MembershipChargeView & { balanceCents: number } => {
        const amount = toCents(c.amount.toNumber());
        const balanceCents = c.voidedAt
          ? 0
          : Math.max(0, amount - toCents(c.paid.toNumber()));
        return {
          id: c.id,
          kind: c.kind,
          sequence: c.sequence,
          dueOn: isoDay(c.dueOn),
          amount: fromCents(amount),
          balance: fromCents(balanceCents),
          balanceCents,
          voidedAt: c.voidedAt,
          voidReason: c.voidReason,
        };
      });
    // Un alta de hoy puede ser «mañana» para un reloj que cruza la medianoche.
    const year = membershipYear(startsOn, today < startsOn ? startsOn : today);
    const nextFeeDueOn = isoDay(row.nextFeeDueOn);
    return {
      id: row.id,
      patientId: row.patientId,
      planId: row.planId,
      planName: row.planName,
      locationId: row.locationId,
      locationName: row.location.name,
      feePlanId: row.feePlanId,
      currency: row.currency,
      interval: row.interval,
      fee: row.fee.toNumber(),
      signupFee: row.signupFee.toNumber(),
      discountPercent: row.discountPercent.toNumber(),
      graceDays: row.graceDays,
      status: membershipStatus(
        { endsOn, graceDays: row.graceDays },
        own,
        today,
      ),
      startsOn,
      minimumTermEndsOn: minimumTermEndsOn(startsOn, row.minimumTermMonths),
      endsOn,
      endReason: row.endReason,
      earlyEnd: row.earlyEnd,
      nextFeeDueOn:
        endsOn !== null && nextFeeDueOn >= endsOn ? null : nextFeeDueOn,
      benefitsRenewOn: year.until,
      balance: fromCents(own.reduce((sum, c) => sum + c.balanceCents, 0)),
      benefits: row.benefits
        .map((b) => ({
          catalogItemId: b.catalogItemId,
          label: b.catalogItem.labelEs,
          quantityPerYear: b.quantityPerYear,
          remaining: Math.max(
            0,
            b.quantityPerYear -
              (uses.find(
                (u) =>
                  u.membershipId === row.id &&
                  u.catalogItemId === b.catalogItemId &&
                  u.year === year.index,
              )?.used ?? 0),
          ),
        }))
        .sort((x, y) => x.label.localeCompare(y.label, 'es')),
      charges: own.map(({ balanceCents: _cents, ...charge }) => charge),
    };
  });
}
