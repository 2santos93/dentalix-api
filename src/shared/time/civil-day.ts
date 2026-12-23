/**
 * Días civiles (YYYY-MM-DD) en la zona IANA de una sede (DX-097).
 *
 * La caja y el dashboard se consultan por días del CALENDARIO de la sede, pero
 * los abonos se guardan como instantes (UTC). Cortar el día a medianoche UTC
 * deja un abono de las 20:00 en una sede a UTC−5 (01:00 UTC del día siguiente) fuera de
 * «hoy». Esta es la única traducción día civil ↔ instante del dominio: sin
 * dependencias, con `Intl` (que trae la base de zonas de ICU, DST incluido).
 *
 * Los rangos son SEMIABIERTOS `[start, end)`: `end` es el primer instante del
 * día siguiente, así un día de 23 o 25 horas (cambio de hora) se cubre entero
 * sin solapes ni huecos con el siguiente.
 */

const CIVIL_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

export interface InstantRange {
  /** Primer instante del rango (inclusive). */
  start: Date;
  /** Primer instante FUERA del rango (exclusive). */
  end: Date;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

/** Formateador cacheado por zona; lanza `RangeError` si la zona no existe. */
function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let formatter = formatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    formatters.set(timeZone, formatter);
  }
  return formatter;
}

interface WallClock {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

function wallClockIn(instant: Date, timeZone: string): WallClock {
  const parts: Record<string, number> = {};
  for (const part of formatterFor(timeZone).formatToParts(instant)) {
    if (part.type !== 'literal') parts[part.type] = Number(part.value);
  }
  return {
    year: parts.year,
    month: parts.month,
    day: parts.day,
    hour: parts.hour,
    minute: parts.minute,
    second: parts.second,
  };
}

/** Desfase de la zona en `instant`: (hora de pared leída como UTC) − instante. */
function offsetAt(instantMs: number, timeZone: string): number {
  const w = wallClockIn(new Date(instantMs), timeZone);
  const asUtc = Date.UTC(
    w.year,
    w.month - 1,
    w.day,
    w.hour,
    w.minute,
    w.second,
  );
  return asUtc - Math.floor(instantMs / 1000) * 1000;
}

function pad(n: number, width = 2): string {
  return String(n).padStart(width, '0');
}

/** ¿Es `timeZone` una zona IANA que este runtime conoce? */
export function isValidTimeZone(timeZone: string): boolean {
  if (!timeZone) return false;
  try {
    formatterFor(timeZone);
    return true;
  } catch {
    return false;
  }
}

function assertTimeZone(timeZone: string): void {
  if (!isValidTimeZone(timeZone)) {
    throw new RangeError(`Invalid time zone: ${timeZone}`);
  }
}

/**
 * `value` si es un día civil que EXISTE (`2026-02-30` no: `new Date` lo
 * llevaría en silencio al 2 de marzo), o `null`.
 */
export function parseCivilDate(value: string): string | null {
  const match = CIVIL_DATE_RE.exec(value);
  if (!match) return null;
  const [y, m, d] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const date = new Date(Date.UTC(y, m - 1, d));
  if (
    date.getUTCFullYear() !== y ||
    date.getUTCMonth() !== m - 1 ||
    date.getUTCDate() !== d
  ) {
    return null;
  }
  return value;
}

/**
 * BE-044 (DX-305): días admitidos en un PERÍODO de consulta (informes, caja).
 * Fuera de aquí la fecha no tiene sentido para una clínica, y en los bordes del
 * calendario (`9999-12-31`) el día siguiente que cierra el rango semiabierto ya
 * no es una fecha `YYYY-MM-DD`. Las fechas de nacimiento o de vigencia no usan
 * este rango: solo `checkPeriodDays`.
 */
export const PERIOD_DAY_MIN = '2000-01-01';
export const PERIOD_DAY_MAX = '2100-12-31';
export const PERIOD_DAY_OUT_OF_RANGE_MESSAGE =
  'Las fechas del período tienen que estar entre el 01/01/2000 y el 31/12/2100.';

/** Por qué no vale un período: forma o día inexistente / fuera del rango. */
export type PeriodDaysProblem = 'INVALID' | 'OUT_OF_RANGE';

export type PeriodDaysCheck =
  | { ok: true; from: string; to: string; days: number }
  | { ok: false; problem: PeriodDaysProblem };

/**
 * ÚNICA validación de los días de un período `from`..`to` (ambos inclusive):
 * que existan, que `from <= to` (si no, `INVALID`) y que los dos caigan en
 * `PERIOD_DAY_MIN`..`PERIOD_DAY_MAX` (si no, `OUT_OF_RANGE`). Cada caso de uso
 * traduce el problema a su 400 y aplica su tope de días con `days`.
 */
export function checkPeriodDays(from: string, to: string): PeriodDaysCheck {
  const validFrom = parseCivilDate(from);
  const validTo = parseCivilDate(to);
  if (!validFrom || !validTo) return { ok: false, problem: 'INVALID' };
  const inRange = (day: string) =>
    day >= PERIOD_DAY_MIN && day <= PERIOD_DAY_MAX;
  if (!inRange(validFrom) || !inRange(validTo)) {
    return { ok: false, problem: 'OUT_OF_RANGE' };
  }
  if (validFrom > validTo) return { ok: false, problem: 'INVALID' };
  return {
    ok: true,
    from: validFrom,
    to: validTo,
    days: civilDaysInclusive(validFrom, validTo),
  };
}

function requireCivilDate(value: string): [number, number, number] {
  if (parseCivilDate(value) === null) {
    throw new RangeError(`Invalid civil date: ${value}`);
  }
  const [y, m, d] = value.split('-').map(Number);
  return [y, m, d];
}

/** `day` más `days` días de calendario (negativo resta). */
export function addCivilDays(day: string, days: number): string {
  const [y, m, d] = requireCivilDate(day);
  const next = new Date(Date.UTC(y, m - 1, d + days));
  return `${pad(next.getUTCFullYear(), 4)}-${pad(next.getUTCMonth() + 1)}-${pad(next.getUTCDate())}`;
}

/**
 * DX-217: `day` más `months` meses de calendario (negativo resta). Si el mes de
 * llegada no tiene ese día, el último que tenga: 31/01 + 1 mes = 28/02 (29/02
 * en bisiesto) y 29/02 + 12 meses = 28/02.
 */
export function addCivilMonths(day: string, months: number): string {
  const [y, m, d] = requireCivilDate(day);
  const first = new Date(Date.UTC(y, m - 1 + months, 1));
  const year = first.getUTCFullYear();
  const month = first.getUTCMonth();
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return `${pad(year, 4)}-${pad(month + 1)}-${pad(Math.min(d, lastDay))}`;
}

/** Días de calendario de `from` a `to`, contando ambos (`from = to` → 1). */
export function civilDaysInclusive(from: string, to: string): number {
  const [fy, fm, fd] = requireCivilDate(from);
  const [ty, tm, td] = requireCivilDate(to);
  return (
    Math.round((Date.UTC(ty, tm - 1, td) - Date.UTC(fy, fm - 1, fd)) / DAY_MS) +
    1
  );
}

/**
 * Día civil (YYYY-MM-DD) de un instante en una zona IANA. `en-CA` formatea
 * como `2026-10-16`, así que el resultado se compara como texto.
 */
export function civilDateIn(instant: Date, timeZone: string): string {
  const w = wallClockIn(instant, timeZone);
  return `${pad(w.year, 4)}-${pad(w.month)}-${pad(w.day)}`;
}

/**
 * DX-112 (BE-009): «hoy» (`YYYY-MM-DD`) en la zona `timeZone` según el reloj
 * `now`. Es la ÚNICA utilidad de «hoy en la zona» (con `isValidTimeZone` para
 * «zona válida»): los módulos no copian su propio `Intl.DateTimeFormat`.
 * Lanza `RangeError` si la zona no existe.
 */
export function todayIn(timeZone: string, now: Date = new Date()): string {
  return civilDateIn(now, timeZone);
}

/**
 * `civilDateIn` para MUCHOS instantes en la misma zona (la cartera, DX-145,
 * fecha miles de planes por petición). `Intl` cuesta ~10 µs por llamada; aquí
 * se mide el desfase de la zona al principio y al final de cada día UTC (dos
 * llamadas por día distinto) y, si coincide, el día civil sale de sumarlo. El
 * día UTC en que la zona cambia de hora vuelve a `civilDateIn`, exacto.
 */
export function civilDateResolver(timeZone: string): (instant: Date) => string {
  assertTimeZone(timeZone);
  const offsetByUtcDay = new Map<number, number | null>();
  return (instant) => {
    const ms = instant.getTime();
    const utcDay = Math.floor(ms / DAY_MS);
    let offset = offsetByUtcDay.get(utcDay);
    if (offset === undefined) {
      const first = offsetAt(utcDay * DAY_MS, timeZone);
      const last = offsetAt((utcDay + 1) * DAY_MS - 1000, timeZone);
      offset = first === last ? first : null;
      offsetByUtcDay.set(utcDay, offset);
    }
    if (offset === null) return civilDateIn(instant, timeZone);
    const wall = new Date(ms + offset);
    return `${pad(wall.getUTCFullYear(), 4)}-${pad(wall.getUTCMonth() + 1)}-${pad(wall.getUTCDate())}`;
  };
}

/**
 * Primer instante del día civil `day` en `timeZone`.
 *
 * Se prueban los desfases que la zona tiene alrededor de ese día (antes,
 * durante y después) y se queda el menor candidato que cae a las 00:00 de
 * pared: con la hora repetida de otoño eso es la PRIMERA medianoche. Si la
 * medianoche no existe (zonas que adelantan el reloj a las 00:00, p. ej.
 * America/Santiago), el día empieza en el primer instante cuya fecha de pared
 * ya es `day`, que es el del salto (01:00).
 */
export function zonedStartOfDay(day: string, timeZone: string): Date {
  const [y, m, d] = requireCivilDate(day);
  assertTimeZone(timeZone);
  const wallMidnight = Date.UTC(y, m - 1, d);
  const offsets = new Set(
    [-36, -12, 0, 12, 36].map((h) =>
      offsetAt(wallMidnight + h * HOUR_MS, timeZone),
    ),
  );
  const candidates = [...offsets]
    .map((offset) => wallMidnight - offset)
    .sort((a, b) => a - b);

  const exact = candidates.find((instant) => {
    const w = wallClockIn(new Date(instant), timeZone);
    return (
      w.year === y &&
      w.month === m &&
      w.day === d &&
      w.hour === 0 &&
      w.minute === 0 &&
      w.second === 0
    );
  });
  if (exact !== undefined) return new Date(exact);

  const firstOfDay = candidates.find(
    (instant) => civilDateIn(new Date(instant), timeZone) === day,
  );
  if (firstOfDay === undefined) {
    throw new RangeError(`Cannot resolve start of ${day} in ${timeZone}`);
  }
  return new Date(firstOfDay);
}

/** El día civil `day` en `timeZone` como rango `[start, end)` de instantes. */
export function civilDayRange(day: string, timeZone: string): InstantRange {
  return civilRangeInZone(day, day, timeZone);
}

/**
 * Los días civiles `from`..`to` (AMBOS inclusive) en `timeZone`, como rango
 * `[start, end)`: desde la medianoche de `from` hasta la del día siguiente a
 * `to`, cada una con el desfase que la zona tenga ESE día.
 */
export function civilRangeInZone(
  from: string,
  to: string,
  timeZone: string,
): InstantRange {
  if (civilDaysInclusive(from, to) < 1) {
    throw new RangeError('La fecha inicial no puede ser posterior a la final.');
  }
  return {
    start: zonedStartOfDay(from, timeZone),
    end: zonedStartOfDay(addCivilDays(to, 1), timeZone),
  };
}

/** Un tramo del período: las sedes de UNA zona y sus instantes `[start, end)`. */
export interface ZonedPeriodBranch extends InstantRange {
  timeZone: string;
  locationIds: string[];
}

/**
 * El período `from`..`to` (ambos inclusive) para varias sedes: una rama por
 * zona, con las sedes que la usan. Así la consulta filtra con un
 * `(locationId IN (...) AND paidAt >= start AND paidAt < end)` por ZONA —no
 * por sede ni por fila—, que sirve el índice (tenantId, locationId, paidAt).
 * Orden estable por zona.
 */
export function civilPeriodByZone(
  from: string,
  to: string,
  zoneByLocation: ReadonlyMap<string, string>,
): ZonedPeriodBranch[] {
  const byZone = new Map<string, string[]>();
  for (const [locationId, timeZone] of zoneByLocation) {
    const ids = byZone.get(timeZone) ?? [];
    ids.push(locationId);
    byZone.set(timeZone, ids);
  }
  return [...byZone.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([timeZone, locationIds]) => ({
      timeZone,
      locationIds: [...locationIds].sort(),
      ...civilRangeInZone(from, to, timeZone),
    }));
}

/**
 * El instante con que se guarda un pago del que solo se sabe el DÍA (el
 * formulario de abono manda `YYYY-MM-DD`): 12 horas después del inicio de ese
 * día en la zona de la sede — el mediodía, salvo en un día con cambio de hora
 * (11:00 o 13:00). Queda dentro del día civil en esa zona y, para zonas entre
 * UTC−11 y UTC+11, también en el mismo día UTC.
 */
export function civilNoonIn(day: string, timeZone: string): Date {
  return new Date(zonedStartOfDay(day, timeZone).getTime() + 12 * HOUR_MS);
}

/** Día de la semana del día civil `day` (0 = domingo … 6 = sábado). */
export function civilWeekday(day: string): number {
  const [y, m, d] = requireCivilDate(day);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

/**
 * DX-562: hora de PARED de `instant` en `timeZone`, en milisegundos desde las
 * 00:00 de su día civil (sin el desfase: las 10:00 son 36 000 000 todo el
 * año, haya o no cambio de hora). Con `zonedWallTime` repite la misma hora de
 * pared otro día.
 */
export function wallMillisOfDay(instant: Date, timeZone: string): number {
  const w = wallClockIn(instant, timeZone);
  const ms = ((instant.getTime() % 1000) + 1000) % 1000;
  return ((w.hour * 60 + w.minute) * 60 + w.second) * 1000 + ms;
}

/**
 * Instante de la hora de PARED `minute` (minutos desde las 00:00, hasta 1440)
 * del día civil `day` en `timeZone` (DX-122: los tramos del horario de la sede
 * son hora de pared). Se resuelve con el desfase que la zona tiene ESE día, así
 * que las 9:00 del domingo de un cambio de hora caen donde deben. En la hora
 * que no existe (adelanto de primavera) se devuelve el instante equivalente
 * con el desfase anterior; en la repetida (otoño), la primera.
 */
export function zonedWallTime(
  day: string,
  minute: number,
  timeZone: string,
): Date {
  assertTimeZone(timeZone);
  const days = Math.floor(minute / (24 * 60));
  const civil = days === 0 ? day : addCivilDays(day, days);
  const rest = minute - days * 24 * 60;
  if (rest === 0) return zonedStartOfDay(civil, timeZone);
  const [y, m, d] = requireCivilDate(civil);
  const wall = Date.UTC(y, m - 1, d, 0, rest);
  const first = wall - offsetAt(wall, timeZone);
  return new Date(wall - offsetAt(first, timeZone));
}
