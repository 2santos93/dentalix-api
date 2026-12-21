import type { Interval } from './openings';

/** Citas de un bloque familiar (DX-563), contando la que ya existía. */
export const FAMILY_BLOCK_MIN = 2;
export const FAMILY_BLOCK_MAX = 6;
/** Profesionales entre los que se busca de una vez. */
export const FAMILY_BLOCK_MAX_PROVIDERS = 6;
/** Tope de opciones por modo (la web enseña las primeras). */
export const FAMILY_BLOCK_MAX_OPTIONS = 60;

const MINUTE_MS = 60_000;
const GRID_MS = 30 * MINUTE_MS;
const STEP_MS = 5 * MINUTE_MS;

export interface FamilyBlockQuery {
  /** Un miembro por cita, en el orden pedido. */
  members: readonly { durationMinutes: number }[];
  providerIds: readonly string[];
  /**
   * `gaps[miembro][profesional]`: los huecos de «Buscar hueco» para ESA cita
   * con ESE profesional (horarios, festivos, bloqueos, citas de los dos).
   */
  gaps: readonly (readonly (readonly Interval[])[])[];
  /** Sillones entre los que elegir, con lo que los ocupa; null = sin sillón. */
  chairs: readonly { id: string; busy: readonly Interval[] }[] | null;
  /** La cita que ya existe y junto a la que se agenda. */
  anchor?: Interval;
  limit?: number;
}

export interface FamilyBlockSlot extends Interval {
  /** Posición del miembro en `members`. */
  member: number;
  providerId: string;
  chairId: string | null;
}

export interface FamilyBlockOption extends Interval {
  slots: FamilyBlockSlot[];
  /** Con ancla: empieza al acabar la cita, o acaba al empezar ella. */
  adjacent: boolean;
}

export interface FamilyBlockOpenings {
  /** Una detrás de otra, con un solo profesional. */
  consecutive: FamilyBlockOption[];
  /** Todas a la misma hora, cada una con su profesional (y su sillón). */
  parallel: FamilyBlockOption[];
  truncated: boolean;
}

const overlaps = (a: Interval, b: Interval): boolean =>
  a.start < b.end && b.start < a.end;

const fits = (gaps: readonly Interval[], slot: Interval): boolean =>
  gaps.some((g) => g.start <= slot.start && slot.end <= g.end);

/** Inicios que merece la pena probar: el de cada hueco y cada media hora. */
function startsOf(gaps: readonly Interval[], extra: readonly number[]) {
  const starts = new Set(extra);
  for (const g of gaps) {
    const end = g.end.getTime();
    starts.add(g.start.getTime());
    let t = Math.ceil(g.start.getTime() / GRID_MS) * GRID_MS;
    for (; t < end; t += GRID_MS) starts.add(t);
  }
  return [...starts].sort((a, b) => a - b);
}

/**
 * Huecos para las citas de una familia (DX-563) a partir de los huecos de cada
 * miembro con cada profesional: no decide qué está libre (eso es de «Buscar
 * hueco»), solo combina. Puro: sin reloj ni BD.
 */
export function findFamilyBlockOpenings(
  query: FamilyBlockQuery,
): FamilyBlockOpenings {
  const { members, providerIds, gaps, chairs, anchor } = query;
  const limit = query.limit ?? FAMILY_BLOCK_MAX_OPTIONS;
  const durations = members.map((m) => m.durationMinutes * MINUTE_MS);
  const total = durations.reduce((sum, d) => sum + d, 0);
  // Un sillón que se libera también abre un inicio (alineado a 5 min).
  const chairStarts = (chairs ?? []).flatMap((c) =>
    c.busy.map((b) => Math.ceil(b.end.getTime() / STEP_MS) * STEP_MS),
  );
  const anchorStarts = anchor
    ? [anchor.end.getTime(), anchor.start.getTime() - total]
    : [];

  /** El sillón libre en la franja: antes el preferido, luego en orden. */
  const pickChair = (
    slot: Interval,
    preferred: string | null,
    taken: readonly (string | null)[],
  ): string | null | undefined => {
    if (chairs === null) return null;
    const free = chairs.filter(
      (c) => !taken.includes(c.id) && !c.busy.some((b) => overlaps(b, slot)),
    );
    return (free.find((c) => c.id === preferred) ?? free[0])?.id;
  };

  const consecutiveFrom = (
    provider: number,
    start: number,
  ): FamilyBlockSlot[] | null => {
    // La hora tras colocar un conjunto de miembros no depende del orden: un
    // conjunto que ya falló no se vuelve a probar.
    const dead = new Set<number>();
    const place = (
      mask: number,
      at: number,
      chair: string | null,
    ): FamilyBlockSlot[] | null => {
      if (mask === (1 << members.length) - 1) return [];
      if (dead.has(mask)) return null;
      for (let m = 0; m < members.length; m++) {
        if (mask & (1 << m)) continue;
        const slot = { start: new Date(at), end: new Date(at + durations[m]) };
        if (!fits(gaps[m][provider], slot)) continue;
        const chairId = pickChair(slot, chair, []);
        if (chairId === undefined) continue;
        const rest = place(mask | (1 << m), at + durations[m], chairId);
        if (rest) {
          return [
            { member: m, providerId: providerIds[provider], chairId, ...slot },
            ...rest,
          ];
        }
      }
      dead.add(mask);
      return null;
    };
    return place(0, start, null);
  };

  /** Un sillón distinto por cita a la misma hora, o null si no alcanzan. */
  const chairsAt = (
    slots: readonly Interval[],
  ): (string | null)[] | null => {
    const chosen: (string | null)[] = slots.map(() => null);
    if (chairs === null) return chosen;
    // Empiezan a la vez: el sillón que sirve a la cita más larga sirve a las
    // demás. Repartir de la más larga a la más corta encuentra reparto si lo hay.
    const longestFirst = slots
      .map((slot, m) => ({ slot, m }))
      .sort((a, b) => b.slot.end.getTime() - a.slot.end.getTime());
    for (const { slot, m } of longestFirst) {
      const chairId = pickChair(slot, null, chosen);
      if (chairId === undefined) return null;
      chosen[m] = chairId;
    }
    return chosen;
  };

  const parallelAt = (start: number): FamilyBlockSlot[] | null => {
    const slots = durations.map((d) => ({
      start: new Date(start),
      end: new Date(start + d),
    }));
    const assign = (chosen: number[]): number[] | null => {
      const m = chosen.length;
      if (m === members.length) return chosen;
      for (let p = 0; p < providerIds.length; p++) {
        if (chosen.includes(p) || !fits(gaps[m][p], slots[m])) continue;
        const done = assign([...chosen, p]);
        if (done) return done;
      }
      return null;
    };
    const providers = assign([]);
    const chairIds = providers && chairsAt(slots);
    if (!providers || !chairIds) return null;
    return slots.map((slot, m) => ({
      member: m,
      providerId: providerIds[providers[m]],
      chairId: chairIds[m],
      ...slot,
    }));
  };

  const toOption = (slots: FamilyBlockSlot[]): FamilyBlockOption => {
    const start = new Date(Math.min(...slots.map((s) => s.start.getTime())));
    const end = new Date(Math.max(...slots.map((s) => s.end.getTime())));
    return {
      start,
      end,
      slots,
      adjacent:
        anchor !== undefined &&
        (start.getTime() === anchor.end.getTime() ||
          end.getTime() === anchor.start.getTime()),
    };
  };

  const consecutive = providerIds
    .flatMap((_, p) =>
      startsOf(
        gaps.flatMap((byProvider) => byProvider[p]),
        [...chairStarts, ...anchorStarts],
      ).map((start) => consecutiveFrom(p, start)),
    )
    .filter((slots) => slots !== null)
    .map(toOption)
    .filter((o) => !anchor || !overlaps(o, anchor));

  // Junto a una cita, «en paralelo» es a su misma hora.
  const parallelStarts = anchor
    ? [anchor.start.getTime()]
    : members.length > providerIds.length
      ? []
      : startsOf(gaps.flat(2), chairStarts);
  const parallel = parallelStarts
    .map(parallelAt)
    .filter((slots) => slots !== null)
    .map(toOption);

  const distance = (o: FamilyBlockOption): number =>
    anchor
      ? Math.max(
          o.start.getTime() - anchor.end.getTime(),
          anchor.start.getTime() - o.end.getTime(),
        )
      : 0;
  consecutive.sort(
    (a, b) =>
      distance(a) - distance(b) || a.start.getTime() - b.start.getTime(),
  );
  return {
    consecutive: consecutive.slice(0, limit),
    parallel: parallel.slice(0, limit),
    truncated: consecutive.length > limit || parallel.length > limit,
  };
}
