import { ConflictException } from '@nestjs/common';
import { MEMBERSHIP_FEE_PLAN_LOCKED_MESSAGE } from '../../../memberships';
import type { TreatmentPlanWithItems } from '../../domain/entities/treatment-plan.entity';
import {
  closedPlanItemsMessage,
  isPlanClosed,
} from '../../domain/plan-status-machine';

export const SIGNED_PLAN_LOCKED_MESSAGE =
  'El plan está aceptado y firmado: sus ítems ya no se pueden cambiar.';
export const SIGNED_PLAN_HEADER_LOCKED_MESSAGE =
  'El plan está aceptado y firmado: no puede cambiar de moneda ni volver a borrador.';

/**
 * Un plan aceptado con firma (DX-012) congela lo que se firmó: sus ítems no se
 * añaden, quitan ni editan. Es la capa de aplicación (409 limpio); la capa DB
 * es el trigger `treatment_plan_items_locked_when_accepted`.
 */
export function assertItemsEditable(plan: TreatmentPlanWithItems): void {
  assertNotMembershipFees(plan);
  assertPlanOpenForItems(plan);
  if (plan.acceptance) {
    throw new ConflictException(SIGNED_PLAN_LOCKED_MESSAGE);
  }
}

/**
 * Un plan cerrado (cancelado, rechazado o completado, DX-109) no admite
 * cambios en sus ítems, ni siquiera de estado (la única excepción es
 * `isClosedPlanItemChangeAllowed`). La capa DB es el trigger
 * `treatment_plan_items_locked_when_closed`.
 */
export function assertPlanOpenForItems(
  plan: Pick<TreatmentPlanWithItems, 'status'>,
): void {
  if (isPlanClosed(plan.status)) {
    throw new ConflictException(closedPlanItemsMessage(plan.status));
  }
}

/**
 * DX-206: el plan que lleva las cuotas de un socio solo lo escribe su
 * membresía: firmado o cerrado, la cuota siguiente ya no entraría.
 */
export function assertNotMembershipFees(
  plan: Pick<TreatmentPlanWithItems, 'items'>,
): void {
  if (plan.items.some((item) => item.membershipFee)) {
    throw new ConflictException(MEMBERSHIP_FEE_PLAN_LOCKED_MESSAGE);
  }
}
