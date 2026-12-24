import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, type PatientMembership } from '@prisma/client';
import { requireLocationTimeZone } from '../../../shared/locations/location-time-zone';
import { averageCents, fromCents, toCents } from '../../../shared/money/money';
import { prismaRuleCode } from '../../../shared/prisma/prisma-exception.filter';
import { PrismaService } from '../../../shared/prisma/prisma.service';
import { TenantContextService } from '../../../shared/tenancy/tenant-context.service';
import {
  addCivilDays,
  addCivilMonths,
  civilDateIn,
} from '../../../shared/time/civil-day';
import {
  membershipYear,
  minimumTermEndsOn,
} from '../domain/membership-periods';
import {
  MEMBERSHIP_CLOCK,
  type EndMembershipInput,
  type MembershipActor,
  type MembershipClock,
  type MembershipFlag,
  type MembershipPlanView,
  type MembershipReportRow,
  type MembershipRepository,
  type PatientMembershipView,
  type PricingMembership,
} from '../domain/membership-repository.port';
import {
  MEMBERSHIP_END_MAX_MONTHS,
  MEMBERSHIP_MESSAGES,
  planTermsChanged,
  type MembershipBenefit,
  type MembershipPlanInput,
} from '../domain/membership-rules';
import { createChargeIn, generateFeesIn } from './membership-fees';
import { dayColumn, isoDay, membershipViewsIn } from './membership-views';

type Tx = Prisma.TransactionClient;

const PLAN_INCLUDE = {
  benefits: {
    select: {
      catalogItemId: true,
      quantityPerYear: true,
      catalogItem: { select: { labelEs: true } },
    },
  },
  _count: { select: { memberships: true } },
} satisfies Prisma.MembershipPlanInclude;

type PlanRow = Prisma.MembershipPlanGetPayload<{
  include: typeof PLAN_INCLUDE;
}>;

/** Altas vivas algún día desde `day` (una baja futura todavía cuenta). */
const liveOn = (day: string): Prisma.PatientMembershipWhereInput => ({
  OR: [{ endsOn: null }, { endsOn: { gt: dayColumn(day) } }],
});

/**
 * El día civil más tardío y el más temprano de la Tierra a esa hora: acotan en
 * SQL lo que después decide cada sede con su zona.
 */
const latestDay = (now: Date) => addCivilDays(isoDay(now), 1);
const earliestDay = (now: Date) => addCivilDays(isoDay(now), -1);

/** Socios (DX-206) bajo RLS y, además, filtrando por clínica para los índices. */
@Injectable()
export class PrismaMembershipRepository implements MembershipRepository {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tenantContext: TenantContextService,
    @Inject(MEMBERSHIP_CLOCK) private readonly now: MembershipClock,
  ) {}

  // -------------------------------------------------------------------------
  // Planes
  // -------------------------------------------------------------------------

  listPlans(includeInactive: boolean): Promise<MembershipPlanView[]> {
    const tenantId = this.tenantContext.requireTenantId();
    return this.prisma.runWithTenant((tx) =>
      this.planViews(tx, {
        tenantId,
        ...(includeInactive ? {} : { active: true }),
      }),
    );
  }

  async createPlan(
    input: MembershipPlanInput,
    actorId: string,
  ): Promise<MembershipPlanView> {
    const tenantId = this.tenantContext.requireTenantId();
    const { benefits, ...terms } = input;
    return this.savingPlan(async (tx) => {
      await this.assertPlanRefs(tx, input);
      const { id } = await tx.membershipPlan.create({
        data: {
          ...terms,
          tenantId,
          createdById: actorId,
          benefits: {
            create: benefits,
          },
        },
        select: { id: true },
      });
      return id;
    });
  }

  async updatePlan(
    id: string,
    input: MembershipPlanInput,
  ): Promise<MembershipPlanView> {
    const tenantId = this.tenantContext.requireTenantId();
    return this.savingPlan(async (tx) => {
      // FOR UPDATE: un alta (FOR SHARE) espera y congela lo ya guardado.
      await tx.$queryRaw`SELECT "id" FROM "membership_plans"
        WHERE "tenantId" = ${tenantId}::uuid AND "id" = ${id}::uuid FOR UPDATE`;
      const [before] = await this.planViews(tx, { tenantId, id });
      if (!before) {
        throw new NotFoundException(MEMBERSHIP_MESSAGES.planNotFound);
      }
      const { benefits, ...terms } = input;
      if (before.hasMembers && planTermsChanged(before, input)) {
        throw new ConflictException(MEMBERSHIP_MESSAGES.planTermsLocked);
      }
      await this.assertPlanRefs(tx, {
        currency: input.currency,
        // Las que ya tenía pueden haberse retirado del catálogo después.
        benefits: benefits.filter(
          (b) =>
            !before.benefits.some((x) => x.catalogItemId === b.catalogItemId),
        ),
      });
      await tx.membershipPlan.update({ where: { id }, data: terms });
      // eslint-disable-next-line no-restricted-syntax -- DX-206: configuración que se sustituye entera (HARD_DELETE_ALLOWLIST).
      await tx.membershipPlanBenefit.deleteMany({
        where: { tenantId, planId: id },
      });
      await tx.membershipPlanBenefit.createMany({
        data: benefits.map((b) => ({ ...b, tenantId, planId: id })),
      });
      return id;
    });
  }

  /** Guarda un plan y devuelve cómo queda; el nombre repetido, 409. */
  private async savingPlan(
    write: (tx: Tx) => Promise<string>,
  ): Promise<MembershipPlanView> {
    const tenantId = this.tenantContext.requireTenantId();
    try {
      return await this.prisma.runWithTenant(async (tx) => {
        const id = await write(tx);
        const [plan] = await this.planViews(tx, { tenantId, id });
        return plan;
      });
    } catch (error) {
      if (prismaRuleCode(error) === '23505') {
        throw new ConflictException(MEMBERSHIP_MESSAGES.planNameTaken);
      }
      throw error;
    }
  }

  private async assertPlanRefs(
    tx: Tx,
    input: { currency: string; benefits: MembershipBenefit[] },
  ): Promise<void> {
    const currency = await tx.currency.findUnique({
      where: { code: input.currency },
      select: { code: true },
    });
    if (!currency) throw new BadRequestException(MEMBERSHIP_MESSAGES.currency);
    const ids = input.benefits.map((b) => b.catalogItemId);
    const found = await tx.dentalCatalogItem.count({
      where: { id: { in: ids }, deletedAt: null },
    });
    if (found !== ids.length) {
      throw new BadRequestException(MEMBERSHIP_MESSAGES.benefitItem);
    }
  }

  private async planViews(
    tx: Tx,
    where: Prisma.MembershipPlanWhereInput & { tenantId: string },
  ): Promise<MembershipPlanView[]> {
    const rows = await tx.membershipPlan.findMany({
      where,
      include: PLAN_INCLUDE,
      orderBy: [{ active: 'desc' }, { name: 'asc' }, { id: 'asc' }],
    });
    const now = this.now();
    const live = await tx.patientMembership.findMany({
      where: {
        tenantId: where.tenantId,
        planId: { in: rows.map((r) => r.id) },
        ...liveOn(earliestDay(now)),
      },
      select: {
        planId: true,
        endsOn: true,
        location: { select: { id: true, timeZone: true } },
      },
    });
    const members = new Map<string, number>();
    for (const m of live) {
      const today = civilDateIn(now, requireLocationTimeZone(m.location));
      if (m.endsOn && isoDay(m.endsOn) <= today) continue;
      members.set(m.planId, (members.get(m.planId) ?? 0) + 1);
    }
    return rows.map((row) => toPlanView(row, members.get(row.id) ?? 0));
  }

  // -------------------------------------------------------------------------
  // Socios
  // -------------------------------------------------------------------------

  ofPatient(patientId: string): Promise<PatientMembershipView[]> {
    const tenantId = this.tenantContext.requireTenantId();
    return this.prisma.runWithTenant(async (tx) => {
      const patient = await tx.patient.findFirst({
        where: { id: patientId, deletedAt: null },
        select: { id: true },
      });
      if (!patient) {
        throw new NotFoundException(MEMBERSHIP_MESSAGES.patientNotFound);
      }
      return membershipViewsIn(tx, tenantId, { patientId }, this.now());
    });
  }

  enroll(
    patientId: string,
    planId: string,
    actor: MembershipActor,
  ): Promise<PatientMembershipView> {
    const tenantId = this.tenantContext.requireTenantId();
    return this.prisma.runWithTenant(async (tx) => {
      const locationId = await this.tenantContext.writeLocationId(tx);
      // El paciente bloqueado: dos altas a la vez no hacen dos socios.
      const locked = await tx.$queryRaw<{ id: string }[]>`
        SELECT "id" FROM "patients"
         WHERE "tenantId" = ${tenantId}::uuid AND "id" = ${patientId}::uuid
           AND "deletedAt" IS NULL FOR UPDATE`;
      if (locked.length === 0) {
        throw new NotFoundException(MEMBERSHIP_MESSAGES.patientNotFound);
      }
      await tx.$queryRaw`SELECT "id" FROM "membership_plans"
        WHERE "tenantId" = ${tenantId}::uuid AND "id" = ${planId}::uuid FOR SHARE`;
      const plan = await tx.membershipPlan.findFirst({
        where: { tenantId, id: planId },
        include: { benefits: true },
      });
      if (!plan) throw new NotFoundException(MEMBERSHIP_MESSAGES.planNotFound);
      if (!plan.active) {
        throw new ConflictException(MEMBERSHIP_MESSAGES.planInactive);
      }
      const now = this.now();
      const existing = await membershipViewsIn(
        tx,
        tenantId,
        { patientId, ...liveOn(earliestDay(now)) },
        now,
      );
      if (existing.some((m) => m.status !== 'ENDED')) {
        throw new ConflictException(MEMBERSHIP_MESSAGES.alreadyMember);
      }
      const location = await tx.location.findUniqueOrThrow({
        where: { id: locationId },
        select: { id: true, timeZone: true },
      });
      const today = civilDateIn(now, requireLocationTimeZone(location));

      const feePlan = await tx.treatmentPlan.create({
        data: {
          tenantId,
          patientId,
          status: 'ACCEPTED',
          currency: plan.currency,
          acceptedAt: now,
          acceptedLocationId: locationId,
          notes: `Cuotas de «${plan.name}».`,
          createdById: actor.userId,
        },
        select: { id: true },
      });
      const membership = await tx.patientMembership.create({
        data: {
          tenantId,
          patientId,
          planId,
          locationId,
          feePlanId: feePlan.id,
          planName: plan.name,
          currency: plan.currency,
          interval: plan.interval,
          fee: plan.fee,
          signupFee: plan.signupFee,
          minimumTermMonths: plan.minimumTermMonths,
          discountPercent: plan.discountPercent,
          graceDays: plan.graceDays,
          startsOn: dayColumn(today),
          nextFeeDueOn: dayColumn(today),
          createdById: actor.userId,
          benefits: {
            create: plan.benefits.map((b) => ({
              catalogItemId: b.catalogItemId,
              quantityPerYear: b.quantityPerYear,
            })),
          },
        },
      });
      if (plan.signupFee.greaterThan(0)) {
        await createChargeIn(tx, membership, {
          kind: 'SIGNUP',
          sequence: 0,
          dueOn: today,
          now,
          createdById: actor.userId,
        });
      }
      await generateFeesIn(tx, membership, today, now, actor.userId);
      return this.viewOf(tx, tenantId, membership.id, now);
    });
  }

  end(
    patientId: string,
    membershipId: string,
    input: EndMembershipInput,
    actor: MembershipActor,
  ): Promise<PatientMembershipView> {
    const tenantId = this.tenantContext.requireTenantId();
    return this.prisma.runWithTenant(async (tx) => {
      const now = this.now();
      const { row, today } = await this.lockMembership(
        tx,
        tenantId,
        patientId,
        membershipId,
        now,
      );
      if (row.endsOn && isoDay(row.endsOn) <= today) {
        throw new ConflictException(MEMBERSHIP_MESSAGES.ended);
      }
      const endsOn = input.endsOn ?? today;
      if (endsOn < today) {
        throw new BadRequestException(MEMBERSHIP_MESSAGES.endPast);
      }
      if (endsOn > addCivilMonths(today, MEMBERSHIP_END_MAX_MONTHS)) {
        throw new BadRequestException(MEMBERSHIP_MESSAGES.endTooFar);
      }
      const term = minimumTermEndsOn(
        isoDay(row.startsOn),
        row.minimumTermMonths,
      );
      const early = endsOn < term;
      if (early && actor.role !== 'ADMIN') {
        throw new ForbiddenException({
          statusCode: 403,
          error: 'Forbidden',
          code: 'MEMBERSHIP_EARLY_END',
          message: MEMBERSHIP_MESSAGES.earlyAdmin(term),
          minimumTermEndsOn: term,
        });
      }
      const reason = input.reason?.trim() || null;
      if (early && !reason) {
        throw new BadRequestException(MEMBERSHIP_MESSAGES.earlyReason);
      }
      await tx.patientMembership.update({
        where: { id: membershipId },
        data: {
          endsOn: dayColumn(endsOn),
          endReason: reason,
          earlyEnd: early,
          endedById: actor.userId,
          endRequestedAt: now,
        },
      });
      return this.viewOf(tx, tenantId, membershipId, now);
    });
  }

  voidCharge(
    patientId: string,
    membershipId: string,
    chargeId: string,
    reason: string,
    actor: MembershipActor,
  ): Promise<PatientMembershipView> {
    const tenantId = this.tenantContext.requireTenantId();
    return this.prisma.runWithTenant(async (tx) => {
      const now = this.now();
      await this.lockMembership(tx, tenantId, patientId, membershipId, now);
      const charge = await tx.membershipCharge.findFirst({
        where: { tenantId, id: chargeId, membershipId },
      });
      if (!charge) {
        throw new NotFoundException(MEMBERSHIP_MESSAGES.chargeNotFound);
      }
      if (charge.voidedAt) {
        throw new ConflictException(MEMBERSHIP_MESSAGES.chargeVoided);
      }
      // El plan bloqueado como lo bloquea un abono: ninguno entra a la vez.
      await tx.$queryRaw`SELECT "id" FROM "treatment_plans"
        WHERE "tenantId" = ${tenantId}::uuid AND "id" = ${charge.planId}::uuid FOR UPDATE`;
      const paid = await tx.paymentAllocation.aggregate({
        where: { tenantId, treatmentPlanItemId: charge.planItemId },
        _sum: { amount: true },
      });
      if (paid._sum.amount?.greaterThan(0)) {
        throw new ConflictException(MEMBERSHIP_MESSAGES.chargePaid);
      }
      await tx.treatmentPlanItem.update({
        where: { id: charge.planItemId },
        data: { deletedAt: now },
      });
      await tx.membershipCharge.update({
        where: { id: chargeId },
        data: { voidedAt: now, voidedById: actor.userId, voidReason: reason },
      });
      return this.viewOf(tx, tenantId, membershipId, now);
    });
  }

  private async lockMembership(
    tx: Tx,
    tenantId: string,
    patientId: string,
    membershipId: string,
    now: Date,
  ): Promise<{ row: PatientMembership; today: string }> {
    await tx.$queryRaw`SELECT "id" FROM "patient_memberships"
      WHERE "tenantId" = ${tenantId}::uuid AND "id" = ${membershipId}::uuid FOR UPDATE`;
    const found = await tx.patientMembership.findFirst({
      where: { tenantId, id: membershipId, patientId },
      include: { location: { select: { id: true, timeZone: true } } },
    });
    if (!found) throw new NotFoundException(MEMBERSHIP_MESSAGES.notFound);
    const { location, ...row } = found;
    return { row, today: civilDateIn(now, requireLocationTimeZone(location)) };
  }

  private async viewOf(
    tx: Tx,
    tenantId: string,
    id: string,
    now: Date,
  ): Promise<PatientMembershipView> {
    const [view] = await membershipViewsIn(tx, tenantId, { id }, now);
    return view;
  }

  // -------------------------------------------------------------------------
  // Lecturas para otros módulos
  // -------------------------------------------------------------------------

  flags(patientIds: readonly string[]): Promise<Map<string, MembershipFlag>> {
    const ids = [...new Set(patientIds)];
    if (ids.length === 0)
      return Promise.resolve(new Map<string, MembershipFlag>());
    return this.prisma.runWithTenant(async (tx) => {
      const now = this.now();
      const views = await membershipViewsIn(
        tx,
        this.tenantContext.requireTenantId(),
        { patientId: { in: ids }, ...liveOn(earliestDay(now)) },
        now,
      );
      const out = new Map<string, MembershipFlag>();
      for (const { patientId, planName, status } of views) {
        if (status === 'ENDED') continue;
        // Dos altas vivas (pacientes fusionados): vale la que esté al día.
        if (out.get(patientId)?.status === 'ACTIVE') continue;
        out.set(patientId, { planName, status });
      }
      return out;
    });
  }

  pricingFor(
    patientId: string,
    catalogItemId: string,
  ): Promise<PricingMembership | null> {
    return this.prisma.runWithTenant(async (tx) => {
      const now = this.now();
      const views = await membershipViewsIn(
        tx,
        this.tenantContext.requireTenantId(),
        { patientId, ...liveOn(earliestDay(now)) },
        now,
      );
      const current = views.findLast((m) => m.status === 'ACTIVE');
      if (!current) return null;
      return {
        id: current.id,
        planName: current.planName,
        percent: current.discountPercent,
        yearIndex: membershipYear(
          current.startsOn,
          addCivilDays(current.benefitsRenewOn, -1),
        ).index,
        benefitRemaining:
          current.benefits.find((b) => b.catalogItemId === catalogItemId)
            ?.remaining ?? 0,
      };
    });
  }

  report(month: string | null): Promise<{
    month: string;
    rows: MembershipReportRow[];
  }> {
    const tenantId = this.tenantContext.requireTenantId();
    return this.prisma.runWithTenant(async (tx) => {
      const now = this.now();
      const scope = this.tenantContext.scopeLocationIds();
      const wanted = month ?? isoDay(now).slice(0, 7);
      const first = `${wanted}-01`;
      const next = addCivilMonths(first, 1);
      const views = await membershipViewsIn(
        tx,
        tenantId,
        {
          startsOn: { lt: dayColumn(next) },
          OR: [{ endsOn: null }, { endsOn: { gte: dayColumn(first) } }],
          ...(scope ? { locationId: { in: scope } } : {}),
        },
        now,
      );
      return { month: wanted, rows: reportRows(views, first, next, now) };
    });
  }

  // -------------------------------------------------------------------------
  // Trabajo diario
  // -------------------------------------------------------------------------

  async tenantIds(): Promise<string[]> {
    const rows = await this.prisma.tenant.findMany({
      where: { deletedAt: null },
      select: { id: true },
      orderBy: { id: 'asc' },
    });
    return rows.map((r) => r.id);
  }

  async generateDueFees(): Promise<number> {
    const tenantId = this.tenantContext.requireTenantId();
    const now = this.now();
    // Sin mirar si ya está de baja: tras una parada larga aún faltan las cuotas
    // que vencieron antes de ella.
    const due = await this.prisma.runWithTenant(
      (tx) => tx.$queryRaw<{ id: string; patientId: string }[]>`
        SELECT "id", "patientId" FROM "patient_memberships"
         WHERE "tenantId" = ${tenantId}::uuid
           AND "nextFeeDueOn" <= ${latestDay(now)}::date
           AND ("endsOn" IS NULL OR "nextFeeDueOn" < "endsOn")
         ORDER BY "nextFeeDueOn", "id"`,
    );
    let created = 0;
    // Una transacción por socio: un fallo no deshace lo de los demás.
    for (const { id, patientId } of due) {
      created += await this.prisma.runWithTenant(async (tx) => {
        const { row, today } = await this.lockMembership(
          tx,
          tenantId,
          patientId,
          id,
          now,
        );
        return generateFeesIn(tx, row, today, now, null);
      });
    }
    return created;
  }
}

function toPlanView(row: PlanRow, activeMembers: number): MembershipPlanView {
  return {
    id: row.id,
    name: row.name,
    currency: row.currency,
    interval: row.interval,
    fee: row.fee.toNumber(),
    signupFee: row.signupFee.toNumber(),
    minimumTermMonths: row.minimumTermMonths,
    discountPercent: row.discountPercent.toNumber(),
    graceDays: row.graceDays,
    active: row.active,
    hasMembers: row._count.memberships > 0,
    activeMembers,
    benefits: row.benefits
      .map((b) => ({
        catalogItemId: b.catalogItemId,
        label: b.catalogItem.labelEs,
        quantityPerYear: b.quantityPerYear,
      }))
      .sort((a, b) => a.label.localeCompare(b.label, 'es')),
  };
}

/** Una fila por sede y moneda (los importes no se suman entre monedas). */
function reportRows(
  views: readonly PatientMembershipView[],
  first: string,
  next: string,
  now: Date,
): MembershipReportRow[] {
  const groups = new Map<
    string,
    { row: MembershipReportRow; monthly: number; yearly: number }
  >();
  for (const m of views) {
    const key = `${m.locationId}|${m.currency}`;
    const group = groups.get(key) ?? {
      row: {
        locationId: m.locationId,
        locationName: m.locationName,
        currency: m.currency,
        active: 0,
        pastDue: 0,
        joined: 0,
        left: 0,
        monthlyRecurring: 0,
      },
      monthly: 0,
      yearly: 0,
    };
    groups.set(key, group);
    const { row } = group;
    if (m.startsOn >= first) row.joined += 1;
    const left = m.endsOn !== null && m.endsOn < next;
    if (left) row.left += 1;
    // Una baja programada para lo que queda de mes sigue activa hoy.
    if (left && (m.status === 'ENDED' || isoDay(now) >= next)) continue;
    row.active += 1;
    if (m.status === 'PAST_DUE') row.pastDue += 1;
    if (m.interval === 'MONTHLY') group.monthly += toCents(m.fee);
    else group.yearly += toCents(m.fee);
  }
  return [...groups.values()]
    .map(({ row, monthly, yearly }) => ({
      ...row,
      monthlyRecurring: fromCents(monthly + averageCents(yearly, 12)),
    }))
    .sort(
      (a, b) =>
        a.locationName.localeCompare(b.locationName, 'es') ||
        a.currency.localeCompare(b.currency),
    );
}
