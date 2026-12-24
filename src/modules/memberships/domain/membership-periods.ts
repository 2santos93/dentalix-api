import { addCivilMonths } from '../../../shared/time/civil-day';

/**
 * DX-206: el calendario de un socio. Todo en días civiles `AAAA-MM-DD` de la
 * sede del alta; aquí no hay instantes ni zonas.
 */
export type MembershipInterval = 'MONTHLY' | 'YEARLY';

const MONTHS: Record<MembershipInterval, number> = { MONTHLY: 1, YEARLY: 12 };

/**
 * Vencimiento de la cuota `sequence` (0 = la del alta). Se cuenta SIEMPRE desde
 * el alta y nunca desde la cuota anterior: un alta del 31 cobra el 28 de
 * febrero y vuelve al 31 en marzo.
 */
export function feeDueOn(
  startsOn: string,
  interval: MembershipInterval,
  sequence: number,
): string {
  return addCivilMonths(startsOn, sequence * MONTHS[interval]);
}

/**
 * Las cuotas devengadas hasta `today`, incluida, con su vencimiento. Con baja,
 * las que vencen ANTES de ella: el día de la baja ya no abre periodo.
 */
export function feesDueBy(
  membership: {
    startsOn: string;
    interval: MembershipInterval;
    endsOn: string | null;
  },
  today: string,
): { sequence: number; dueOn: string }[] {
  const fees: { sequence: number; dueOn: string }[] = [];
  for (let sequence = 0; ; sequence++) {
    const dueOn = feeDueOn(membership.startsOn, membership.interval, sequence);
    if (dueOn > today) return fees;
    if (membership.endsOn !== null && dueOn >= membership.endsOn) return fees;
    fees.push({ sequence, dueOn });
  }
}

/** El año de socio que contiene `day`: `[from, until)`, de aniversario a aniversario. */
export function membershipYear(
  startsOn: string,
  day: string,
): { index: number; from: string; until: string } {
  if (day < startsOn) throw new Error('el día es anterior al alta');
  let index = Number(day.slice(0, 4)) - Number(startsOn.slice(0, 4));
  if (addCivilMonths(startsOn, index * 12) > day) index--;
  return {
    index,
    from: addCivilMonths(startsOn, index * 12),
    until: addCivilMonths(startsOn, (index + 1) * 12),
  };
}

/** Primer día en que se puede dar de baja sin que sea anticipada. */
export function minimumTermEndsOn(startsOn: string, months: number): string {
  return addCivilMonths(startsOn, months);
}
