import { addCivilDays } from '../../../shared/time/civil-day';
import { membershipYear } from './membership-periods';

/**
 * DX-206: el estado de un socio se CALCULA; no se guarda. Así un abono (o su
 * anulación) lo cambia en el acto, sin un barrido que pueda ir por detrás.
 */
export type MembershipStatus = 'ACTIVE' | 'PAST_DUE' | 'ENDED';

export interface OpenFee {
  dueOn: string;
  /** Lo que falta por pagar de la cuota, en céntimos. */
  balanceCents: number;
}

/** `graceDays` completos tras el vencimiento; al siguiente, en mora. */
export function membershipStatus(
  membership: { endsOn: string | null; graceDays: number },
  fees: readonly OpenFee[],
  today: string,
): MembershipStatus {
  if (membership.endsOn !== null && membership.endsOn <= today) return 'ENDED';
  const late = fees.some(
    (fee) =>
      fee.balanceCents > 0 &&
      addCivilDays(fee.dueOn, membership.graceDays) < today,
  );
  return late ? 'PAST_DUE' : 'ACTIVE';
}

export interface BenefitUse {
  catalogItemId: string;
  /** Año de socio en el que se presupuestó (`membershipYear().index`). */
  yearIndex: number;
}

/** Cuántas quedan este año de cada prestación incluida; nunca negativo. */
export function remainingBenefits(
  startsOn: string,
  benefits: readonly { catalogItemId: string; quantityPerYear: number }[],
  uses: readonly BenefitUse[],
  today: string,
): { catalogItemId: string; quantityPerYear: number; remaining: number }[] {
  const { index } = membershipYear(startsOn, today);
  return benefits.map((benefit) => {
    const used = uses.filter(
      (use) =>
        use.catalogItemId === benefit.catalogItemId && use.yearIndex === index,
    ).length;
    return {
      ...benefit,
      remaining: Math.max(0, benefit.quantityPerYear - used),
    };
  });
}
