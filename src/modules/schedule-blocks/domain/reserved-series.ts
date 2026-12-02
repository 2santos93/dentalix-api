import {
  addCivilDays,
  civilDateIn,
  civilDaysInclusive,
  civilWeekday,
  parseCivilDate,
  wallMillisOfDay,
  zonedWallTime,
} from '../../../shared/time/civil-day';

/**
 * DX-471: huecos reservados recurrentes por día de la semana. Una serie son
 * filas de `schedule_blocks` (una por día) con el mismo `seriesId`, generadas
 * en la zona de la SEDE: «los martes de 15:00 a 15:30» es hora de pared allí
 * cada martes, también en las semanas de cambio de hora (cada fila es su
 * propio instante). No hay tabla de reglas: la regla se lee de las filas.
 */

/** Tope de días entre «Desde» y «Hasta» (como un bloqueo: un año). */
export const MAX_SERIES_DAYS = 366;
const MINUTES_PER_DAY = 24 * 60;

export const SERIES_NOT_FOUND_MESSAGE = 'Serie de reservados no encontrada';
export const SERIES_NO_FUTURE_DAYS_MESSAGE =
  'La serie no tiene ningún día por delante: revisa los días de la semana y las fechas.';

export interface WeeklySeriesRule {
  /** Primer día civil (zona de la sede), incluido. */
  fromDay: string;
  /** Último día civil, incluido. */
  untilDay: string;
  /** Días de la semana (0 = domingo … 6 = sábado), sin repetir. */
  weekdays: number[];
  /** Minutos de pared de la sede: inicio y fin del hueco cada día. */
  startMinute: number;
  endMinute: number;
}

export interface SeriesOccurrence {
  day: string;
  start: Date;
  end: Date;
}

/** Forma de la regla (fechas, días, horas), con mensajes en español. */
export function seriesRuleError(rule: WeeklySeriesRule): string | null {
  if (
    parseCivilDate(rule.fromDay) === null ||
    parseCivilDate(rule.untilDay) === null
  ) {
    return 'Las fechas de la serie tienen que ser días reales en formato AAAA-MM-DD.';
  }
  const days = civilDaysInclusive(rule.fromDay, rule.untilDay);
  if (days < 1) {
    return '«Hasta» no puede ser anterior a «Desde».';
  }
  if (days > MAX_SERIES_DAYS) {
    return `Una serie de reservados dura como mucho ${MAX_SERIES_DAYS} días.`;
  }
  if (
    rule.weekdays.length === 0 ||
    rule.weekdays.length > 7 ||
    new Set(rule.weekdays).size !== rule.weekdays.length ||
    rule.weekdays.some((d) => !Number.isInteger(d) || d < 0 || d > 6)
  ) {
    return 'Elige al menos un día de la semana para repetir el hueco reservado.';
  }
  if (
    !Number.isInteger(rule.startMinute) ||
    !Number.isInteger(rule.endMinute) ||
    rule.startMinute < 0 ||
    rule.endMinute > MINUTES_PER_DAY
  ) {
    return 'Indica horas válidas para el hueco reservado.';
  }
  if (rule.endMinute <= rule.startMinute) {
    return 'La hora de fin tiene que ser posterior a la de inicio.';
  }
  return null;
}

/**
 * Los huecos de la regla, día a día, en la zona de la sede (`zonedWallTime`:
 * el mismo reloj de pared antes y después del cambio de hora).
 */
export function expandWeeklySeries(
  rule: WeeklySeriesRule,
  timeZone: string,
): SeriesOccurrence[] {
  const out: SeriesOccurrence[] = [];
  const wanted = new Set(rule.weekdays);
  const days = civilDaysInclusive(rule.fromDay, rule.untilDay);
  for (let i = 0; i < days; i++) {
    const day = addCivilDays(rule.fromDay, i);
    if (!wanted.has(civilWeekday(day))) continue;
    out.push({
      day,
      start: zonedWallTime(day, rule.startMinute, timeZone),
      end: zonedWallTime(day, rule.endMinute, timeZone),
    });
  }
  return out;
}

/**
 * La regla que dibujan unas filas de la serie. Las horas salen del ÚLTIMO día
 * (tras editar «desde este día», la cola es la regla vigente); los días de la
 * semana, de todas; las fechas, del primero y el último.
 */
export function deriveSeriesRule(
  rows: readonly { start: Date; end: Date }[],
  timeZone: string,
): WeeklySeriesRule | null {
  if (rows.length === 0) return null;
  const sorted = [...rows].sort(
    (a, b) => a.start.getTime() - b.start.getTime(),
  );
  const first = sorted[0];
  const last = sorted[sorted.length - 1];
  const startMinute = Math.round(
    wallMillisOfDay(last.start, timeZone) / 60_000,
  );
  const duration = Math.round(
    (last.end.getTime() - last.start.getTime()) / 60_000,
  );
  return {
    fromDay: civilDateIn(first.start, timeZone),
    untilDay: civilDateIn(last.start, timeZone),
    weekdays: [
      ...new Set(
        sorted.map((r) => civilWeekday(civilDateIn(r.start, timeZone))),
      ),
    ].sort((a, b) => a - b),
    startMinute,
    endMinute: Math.min(startMinute + duration, MINUTES_PER_DAY),
  };
}
