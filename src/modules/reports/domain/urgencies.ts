/**
 * DX-471-bis: el informe «Urgencias». El repositorio lee HECHOS agrupados (con
 * su conteo) y aquí se clasifican y se suman; las definiciones
 * están también en la descripción de `GET /reports/urgencies`.
 */

/** Las señales que se anotan al atender sin cita, en el orden de esa pantalla. */
export const URGENCY_SIGNALS = [
  'PAIN',
  'SWELLING',
  'INFECTION',
  'FEVER',
  'BLEEDING',
  'TRAUMA',
] as const;
export type UrgencySignal = (typeof URGENCY_SIGNALS)[number];

/** Días para presentar un plan: del día civil de la urgencia (0) al 30, incluido. */
export const URGENCY_PLAN_DAYS = 30;

/** Urgencias atendidas de una sede con los mismos rasgos. */
export interface UrgencyFact {
  locationId: string;
  /** Llegó sin cita («Atender sin cita», DX-470). */
  walkIn: boolean;
  hasSignals: boolean;
  /** Ya pasó el día 30 en la sede: el resultado no puede cambiar. */
  windowClosed: boolean;
  /** Se le presentó un plan entre el día 0 y el 30. */
  planPresented: boolean;
  count: number;
}

export interface UrgencySignalFact {
  signal: UrgencySignal;
  count: number;
}

/** Huecos reservados para urgencias de una sede con los mismos rasgos. */
export interface UrgencySlotFact {
  locationId: string;
  ended: boolean;
  /** Tiene «Liberar a partir de» (siempre antes de su inicio, DX-446). */
  releasable: boolean;
  /** Lo ocupó una cita de un tipo permitido. */
  allowedType: boolean;
  /** Lo ocupó una cita de otro tipo, saltándose la reserva con su motivo. */
  override: boolean;
  /** Lo ocupó cualquier cita de otro tipo. */
  otherType: boolean;
  count: number;
}

export interface UrgenciesFacts {
  urgencies: UrgencyFact[];
  signals: UrgencySignalFact[];
  slots: UrgencySlotFact[];
}

export type UrgencySlotOutcome =
  | 'USED'
  | 'USED_BY_OTHER_TYPE'
  | 'RELEASED'
  | 'RELEASED_FILLED'
  | 'LOST'
  | 'PENDING';

/**
 * Qué pasó con un hueco reservado. Hasta que termina, pendiente. Usado si lo
 * ocupó una cita de un tipo permitido, o de otro tipo mientras seguía
 * reservado; liberado si a su hora de liberación nadie lo había usado (lo
 * ocupara luego otra cita o no); perdido si no se liberaba y pasó vacío.
 */
export function urgencySlotOutcome(
  slot: Omit<UrgencySlotFact, 'locationId' | 'count'>,
): UrgencySlotOutcome {
  if (!slot.ended) return 'PENDING';
  if (slot.allowedType) return 'USED';
  if (slot.override) return 'USED_BY_OTHER_TYPE';
  if (slot.releasable) return slot.otherType ? 'RELEASED_FILLED' : 'RELEASED';
  return slot.otherType ? 'USED_BY_OTHER_TYPE' : 'LOST';
}

export interface UrgencyPlanFigures {
  /** Urgencias con los 30 días cumplidos: la base del %. */
  closed: number;
  presented: number;
  rate: number | null;
  /** Aún en plazo: fuera del %. */
  open: number;
  openPresented: number;
}

export interface UrgencySlotFigures {
  /** Ya terminados: usados + liberados + perdidos. */
  total: number;
  used: number;
  usedByOtherType: number;
  released: number;
  releasedFilled: number;
  lost: number;
  usedRate: number | null;
  releasedRate: number | null;
  lostRate: number | null;
  pending: number;
}

export interface UrgencyFigures {
  attended: number;
  withoutAppointment: number;
  withAppointment: number;
  withSignals: number;
  plan: UrgencyPlanFigures;
  slots: UrgencySlotFigures;
}

export interface UrgencySignalFigures {
  signal: UrgencySignal;
  count: number;
  rate: number;
}

const ratio = (part: number, whole: number): number | null =>
  whole === 0 ? null : part / whole;

function total<T extends { count: number }>(
  facts: readonly T[],
  keep: (fact: T) => boolean = () => true,
): number {
  return facts.reduce((sum, f) => (keep(f) ? sum + f.count : sum), 0);
}

export function urgencyFigures(
  urgencies: readonly UrgencyFact[],
  slots: readonly UrgencySlotFact[],
): UrgencyFigures {
  const outcome = (...wanted: UrgencySlotOutcome[]) =>
    total(slots, (s) => wanted.includes(urgencySlotOutcome(s)));
  const closed = total(urgencies, (u) => u.windowClosed);
  const presented = total(urgencies, (u) => u.windowClosed && u.planPresented);
  const usedByOtherType = outcome('USED_BY_OTHER_TYPE');
  const used = outcome('USED') + usedByOtherType;
  const releasedFilled = outcome('RELEASED_FILLED');
  const released = outcome('RELEASED') + releasedFilled;
  const lost = outcome('LOST');
  const ended = used + released + lost;
  return {
    attended: total(urgencies),
    withoutAppointment: total(urgencies, (u) => u.walkIn),
    withAppointment: total(urgencies, (u) => !u.walkIn),
    withSignals: total(urgencies, (u) => u.hasSignals),
    plan: {
      closed,
      presented,
      rate: ratio(presented, closed),
      open: total(urgencies, (u) => !u.windowClosed),
      openPresented: total(
        urgencies,
        (u) => !u.windowClosed && u.planPresented,
      ),
    },
    slots: {
      total: ended,
      used,
      usedByOtherType,
      released,
      releasedFilled,
      lost,
      usedRate: ratio(used, ended),
      releasedRate: ratio(released, ended),
      lostRate: ratio(lost, ended),
      pending: outcome('PENDING'),
    },
  };
}

/**
 * Las señales anotadas, de más a menos frecuente. El % va sobre las urgencias
 * con alguna señal (no sobre todas: con cita previa no se piden), y como una
 * urgencia puede tener varias, la suma puede pasar del 100 %.
 */
export function signalFigures(
  signals: readonly UrgencySignalFact[],
  withSignals: number,
): UrgencySignalFigures[] {
  return URGENCY_SIGNALS.map((signal) => {
    const count = total(signals, (s) => s.signal === signal);
    return { signal, count, rate: ratio(count, withSignals) ?? 0 };
  })
    .filter((s) => s.count > 0)
    .sort((a, b) => b.count - a.count);
}
