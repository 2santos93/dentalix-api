import { civilDateIn, wallMillisOfDay } from '../../../shared/time/civil-day';

const NOON = 12 * 3_600_000;

/**
 * DX-575: de todas las horas libres (en orden), unas pocas que den a elegir:
 * la primera de la mañana y la primera de la tarde de cada día, y si no
 * llegan, las siguientes más próximas. Devueltas en orden.
 */
export function spreadSlots(
  free: readonly Date[],
  timeZone: string,
  max: number,
): Date[] {
  const seen = new Set<string>();
  const first: Date[] = [];
  const rest: Date[] = [];
  for (const start of free) {
    const half = wallMillisOfDay(start, timeZone) < NOON ? 'am' : 'pm';
    const key = `${civilDateIn(start, timeZone)} ${half}`;
    (seen.has(key) ? rest : first).push(start);
    seen.add(key);
  }
  return [...first, ...rest]
    .slice(0, max)
    .sort((a, b) => a.getTime() - b.getTime());
}
