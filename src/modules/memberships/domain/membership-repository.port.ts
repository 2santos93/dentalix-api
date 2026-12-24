import type { ClinicRole } from '@prisma/client';
import type { MembershipInterval } from './membership-periods';
import type { MembershipStatus } from './membership-status';
import type { MembershipPlanInput } from './membership-rules';

export const MEMBERSHIP_REPOSITORY = Symbol('MEMBERSHIP_REPOSITORY');
export const MEMBERSHIP_CLOCK = Symbol('MEMBERSHIP_CLOCK');
export type MembershipClock = () => Date;

export interface MembershipPlanView {
  id: string;
  name: string;
  currency: string;
  interval: MembershipInterval;
  fee: number;
  signupFee: number;
  minimumTermMonths: number;
  discountPercent: number;
  graceDays: number;
  active: boolean;
  /** Con socios (vivos o de baja) la cuota, la moneda y el periodo no cambian. */
  hasMembers: boolean;
  /** Socios vivos hoy. */
  activeMembers: number;
  benefits: {
    catalogItemId: string;
    label: string;
    quantityPerYear: number;
  }[];
}

export interface MembershipChargeView {
  id: string;
  kind: 'SIGNUP' | 'FEE';
  sequence: number;
  dueOn: string;
  amount: number;
  balance: number;
  voidedAt: Date | null;
  voidReason: string | null;
}

export interface PatientMembershipView {
  id: string;
  patientId: string;
  planId: string;
  planName: string;
  locationId: string;
  locationName: string;
  /** El plan de tratamiento donde se cobran sus cuotas. */
  feePlanId: string;
  currency: string;
  interval: MembershipInterval;
  fee: number;
  signupFee: number;
  discountPercent: number;
  graceDays: number;
  status: MembershipStatus;
  startsOn: string;
  minimumTermEndsOn: string;
  /** Primer día sin plan; null si sigue. */
  endsOn: string | null;
  endReason: string | null;
  earlyEnd: boolean;
  /** Próxima cuota; null si la baja llega antes. */
  nextFeeDueOn: string | null;
  /** Aniversario en que se renuevan las prestaciones incluidas. */
  benefitsRenewOn: string;
  /** Lo que falta por pagar de todas sus cuotas. */
  balance: number;
  benefits: {
    catalogItemId: string;
    label: string;
    quantityPerYear: number;
    remaining: number;
  }[];
  /** La más reciente primero. */
  charges: MembershipChargeView[];
}

export interface MembershipFlag {
  planName: string;
  status: 'ACTIVE' | 'PAST_DUE';
}

/** Lo que la resolución del precio necesita de un socio AL DÍA. */
export interface PricingMembership {
  id: string;
  planName: string;
  percent: number;
  yearIndex: number;
  /** Cuántas quedan este año del procedimiento pedido. */
  benefitRemaining: number;
}

export interface MembershipReportRow {
  locationId: string;
  locationName: string;
  currency: string;
  /** Socios el último día del mes (o hoy, si es el mes en curso). */
  active: number;
  /** De esos, los que están en mora AHORA. */
  pastDue: number;
  joined: number;
  left: number;
  /** Cuotas de los activos llevadas a un mes (la anual, entre 12). */
  monthlyRecurring: number;
}

export interface MembershipActor {
  userId: string;
  role: ClinicRole;
}

export interface EndMembershipInput {
  /** Primer día sin plan; sin él, hoy. */
  endsOn?: string;
  reason?: string;
}

export interface MembershipRepository {
  listPlans(includeInactive: boolean): Promise<MembershipPlanView[]>;
  createPlan(
    input: MembershipPlanInput,
    actorId: string,
  ): Promise<MembershipPlanView>;
  updatePlan(
    id: string,
    input: MembershipPlanInput,
  ): Promise<MembershipPlanView>;
  /** Las altas del paciente, la más reciente primero. */
  ofPatient(patientId: string): Promise<PatientMembershipView[]>;
  enroll(
    patientId: string,
    planId: string,
    actor: MembershipActor,
  ): Promise<PatientMembershipView>;
  end(
    patientId: string,
    membershipId: string,
    input: EndMembershipInput,
    actor: MembershipActor,
  ): Promise<PatientMembershipView>;
  voidCharge(
    patientId: string,
    membershipId: string,
    chargeId: string,
    reason: string,
    actor: MembershipActor,
  ): Promise<PatientMembershipView>;
  flags(patientIds: readonly string[]): Promise<Map<string, MembershipFlag>>;
  pricingFor(
    patientId: string,
    catalogItemId: string,
  ): Promise<PricingMembership | null>;
  report(month: string | null): Promise<{
    month: string;
    rows: MembershipReportRow[];
  }>;
  tenantIds(): Promise<string[]>;
  /** Crea las cuotas ya vencidas de la clínica del contexto; cuántas creó. */
  generateDueFees(): Promise<number>;
}
