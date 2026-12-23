/*
 * Embudo de recall (DX-391): de los controles que VENCIERON en el período,
 * cuántos pacientes se contactaron, reservaron y vinieron. Reglas puras; qué
 * hecho cuenta para cada ciclo lo decide el SQL del repositorio.
 *
 * No todo reservado pasó por contactado: hay quien pide cita solo o la deja
 * agendada al salir. `bookedWithoutContact` lo dice, para no atribuir al
 * recall lo que no hizo.
 */

export interface RecallFunnelCounts {
  /** Vencimientos del período que ya llegaron en la sede del paciente. */
  due: number;
  /** Con al menos un intento o aviso en el ciclo. */
  contacted: number;
  /** Con una cita no cancelada del ciclo. */
  booked: number;
  bookedWithoutContact: number;
  /** Con una cita atendida. */
  attended: number;
  /** Con la cita creada antes de vencer. */
  prebooked: number;
}

export interface RecallFunnelMetrics extends RecallFunnelCounts {
  /** Todas de 0 a 1 sobre los vencidos; null sin vencidos. */
  contactRate: number | null;
  bookingRate: number | null;
  attendanceRate: number | null;
  prebookingRate: number | null;
}

/** Los conteos de un tipo y un profesional. */
export interface RecallFunnelRow extends RecallFunnelCounts {
  recallTypeId: string;
  recallTypeName: string;
  /** Quien atendió la última visita antes de abrirse el ciclo. */
  providerId: string | null;
  providerName: string | null;
}

export type RecallFunnelByType = {
  recallTypeId: string;
  recallTypeName: string;
} & RecallFunnelMetrics;

export type RecallFunnelByProvider = {
  providerId: string | null;
  providerName: string | null;
} & RecallFunnelMetrics;

export interface RecallFunnelBreakdown {
  totals: RecallFunnelMetrics;
  byType: RecallFunnelByType[];
  byProvider: RecallFunnelByProvider[];
}

const COUNT_KEYS = [
  'due',
  'contacted',
  'booked',
  'bookedWithoutContact',
  'attended',
  'prebooked',
] as const satisfies readonly (keyof RecallFunnelCounts)[];

export function recallFunnelMetrics(
  rows: readonly RecallFunnelCounts[],
): RecallFunnelMetrics {
  const c: RecallFunnelCounts = {
    due: 0,
    contacted: 0,
    booked: 0,
    bookedWithoutContact: 0,
    attended: 0,
    prebooked: 0,
  };
  for (const row of rows) for (const k of COUNT_KEYS) c[k] += row[k];
  const rate = (n: number) => (c.due === 0 ? null : n / c.due);
  return {
    ...c,
    contactRate: rate(c.contacted),
    bookingRate: rate(c.booked),
    attendanceRate: rate(c.attended),
    prebookingRate: rate(c.prebooked),
  };
}

function groupBy<K>(
  rows: readonly RecallFunnelRow[],
  key: (r: RecallFunnelRow) => K,
): RecallFunnelRow[][] {
  const groups = new Map<K, RecallFunnelRow[]>();
  for (const row of rows) {
    const list = groups.get(key(row));
    if (list) list.push(row);
    else groups.set(key(row), [row]);
  }
  return [...groups.values()];
}

/** Orden por nombre; sin nombre (sin profesional), al final. */
const byName = (a: string | null, b: string | null) =>
  a === null || b === null
    ? Number(a === null) - Number(b === null)
    : a.localeCompare(b, 'es', { sensitivity: 'base' });

export function recallFunnelBreakdown(
  rows: readonly RecallFunnelRow[],
): RecallFunnelBreakdown {
  return {
    totals: recallFunnelMetrics(rows),
    byType: groupBy(rows, (r) => r.recallTypeId)
      .map((g) => ({
        recallTypeId: g[0].recallTypeId,
        recallTypeName: g[0].recallTypeName,
        ...recallFunnelMetrics(g),
      }))
      .sort((a, b) => byName(a.recallTypeName, b.recallTypeName)),
    byProvider: groupBy(rows, (r) => r.providerId)
      .map((g) => ({
        providerId: g[0].providerId,
        providerName: g[0].providerName,
        ...recallFunnelMetrics(g),
      }))
      .sort((a, b) => byName(a.providerName, b.providerName)),
  };
}

/**
 * La meta del informe: la de su sede o, con varias, la que comparten todas.
 * Con metas distintas no hay una que valga para la suma: null.
 */
export function sharedBookingGoal(
  goals: readonly (number | null)[],
): number | null {
  return new Set(goals).size === 1 ? goals[0] : null;
}
