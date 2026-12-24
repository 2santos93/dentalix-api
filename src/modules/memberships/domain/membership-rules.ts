import type { MembershipInterval } from './membership-periods';

/**
 * DX-206: textos y límites de los planes de la clínica. Un plan es un precio
 * propio de la clínica: ningún texto lo presenta como un seguro.
 */
export const MEMBERSHIP_NAME_MAX = 80;
export const MEMBERSHIP_BENEFITS_MAX = 50;
export const MEMBERSHIP_QUANTITY_MAX = 99;
export const MEMBERSHIP_TERM_MAX = 60;
export const MEMBERSHIP_GRACE_MAX = 90;
export const MEMBERSHIP_REASON_MIN = 3;
export const MEMBERSHIP_REASON_MAX = 500;
/** Con cuánta antelación se puede programar una baja. */
export const MEMBERSHIP_END_MAX_MONTHS = 60;

/** Procedimiento (inactivo) del catálogo que nombra las cuotas. */
export const MEMBERSHIP_FEE_CATALOG_CODE = 'ADM-SOCIOS';
export const MEMBERSHIP_FEE_CATALOG_LABEL = 'Cuota del plan de la clínica';
export const MEMBERSHIP_FEE_CATALOG_CATEGORY = 'Planes de la clínica';

export const MEMBERSHIP_MESSAGES = {
  planNotFound: 'Plan de la clínica no encontrado.',
  planInactive: 'Este plan está desactivado: no admite socios nuevos.',
  planNameTaken: 'Ya existe un plan con ese nombre.',
  planTermsLocked:
    'Este plan ya tiene socios: su cuota, moneda y periodicidad no cambian. Crea otro plan con las condiciones nuevas y desactiva este.',
  benefitItem:
    'Una de las prestaciones incluidas no está en el catálogo de la clínica.',
  benefitRepeated: 'Una prestación aparece más de una vez en el plan.',
  currency: 'La moneda no existe en el catálogo de monedas.',
  patientNotFound: 'Paciente no encontrado',
  notFound: 'Este paciente no tiene ese plan.',
  alreadyMember:
    'El paciente ya es socio de un plan. Dalo de baja antes de darle de alta en otro.',
  ended: 'Esta membresía ya está dada de baja.',
  endPast: 'La baja no puede ser anterior a hoy.',
  endTooFar: 'La fecha de baja es demasiado lejana.',
  earlyAdmin: (day: string) =>
    `La permanencia mínima termina el ${day}. Antes de esa fecha, solo un administrador puede dar la baja.`,
  earlyReason: 'Indica el motivo de la baja anticipada.',
  chargeNotFound: 'Cuota no encontrada.',
  chargeVoided: 'Esta cuota ya está anulada.',
  chargePaid: 'Esta cuota tiene abonos. Anula antes el abono.',
} as const;

/** El ítem de una cuota no se toca desde el plan de tratamiento. */
export const MEMBERSHIP_FEE_ITEM_LOCKED_MESSAGE =
  'Este ítem es una cuota del plan de la clínica: no se cambia ni se quita desde aquí. Para anularla, usa «Anular cuota» en la ficha del paciente.';
/** El plan que lleva las cuotas no admite otros ítems ni cambios de estado. */
export const MEMBERSHIP_FEE_PLAN_LOCKED_MESSAGE =
  'Este plan lleva las cuotas de un plan de la clínica: no admite otros tratamientos, firma, descuentos ni cambios de estado o moneda.';

export interface MembershipBenefit {
  catalogItemId: string;
  quantityPerYear: number;
}

/** Lo que define un plan (alta y edición). */
export interface MembershipPlanInput {
  name: string;
  currency: string;
  interval: MembershipInterval;
  fee: number;
  signupFee: number;
  minimumTermMonths: number;
  discountPercent: number;
  graceDays: number;
  active: boolean;
  benefits: MembershipBenefit[];
}

/** Lo que no cambia en un plan con socios. */
export function planTermsChanged(
  before: Pick<MembershipPlanInput, 'currency' | 'interval' | 'fee'>,
  after: Pick<MembershipPlanInput, 'currency' | 'interval' | 'fee'>,
): boolean {
  return (
    before.currency !== after.currency ||
    before.interval !== after.interval ||
    before.fee !== after.fee
  );
}

/** Texto del ítem de una cuota, para el plan, el recibo y el estado de cuenta. */
export function chargeNote(
  planName: string,
  kind: 'SIGNUP' | 'FEE',
  sequence: number,
): string {
  return kind === 'SIGNUP'
    ? `${planName} · cuota de alta`
    : `${planName} · cuota n.º ${sequence + 1}`;
}
