import { round2 } from '../../../shared/money/money';
import { round1 } from './timing';

/** Realizados de un profesional, procedimiento y moneda, y cuántos se rehicieron. */
export interface RedoSums {
  professionalId: string | null;
  professionalName: string | null;
  catalogItemId: string;
  code: string;
  label: string;
  currency: string;
  /** Ítems realizados en el período. */
  done: number;
  /** De ellos, los que tienen un retratamiento vivo (aunque sea posterior). */
  redone: number;
  /** Lo que no se cobró por esos retratamientos. */
  waived: number;
}

export interface WaivedAmount {
  currency: string;
  amount: number;
}

export interface RedoFigures {
  done: number;
  redone: number;
  /** Rehechos ÷ realizados, en % con 1 decimal; null sin realizados. */
  ratePercent: number | null;
  /** Por moneda, sin convertir; solo las que tienen importe. */
  waived: WaivedAmount[];
}

export interface RedoProfessionalRow extends RedoFigures {
  professionalId: string | null;
  professionalName: string | null;
}

export interface RedoProcedureRow extends RedoFigures {
  catalogItemId: string;
  code: string;
  label: string;
}

export interface RedoReport {
  byProfessional: RedoProfessionalRow[];
  byProcedure: RedoProcedureRow[];
  total: RedoFigures;
}

function figures(sums: readonly RedoSums[]): RedoFigures {
  const done = sums.reduce((n, s) => n + s.done, 0);
  const redone = sums.reduce((n, s) => n + s.redone, 0);
  const waived = new Map<string, number>();
  for (const s of sums) {
    waived.set(s.currency, round2((waived.get(s.currency) ?? 0) + s.waived));
  }
  return {
    done,
    redone,
    ratePercent: done === 0 ? null : round1((redone / done) * 100),
    waived: [...waived]
      .filter(([, amount]) => amount !== 0)
      .map(([currency, amount]) => ({ currency, amount }))
      .sort((a, b) => a.currency.localeCompare(b.currency)),
  };
}

function groupBy(
  sums: readonly RedoSums[],
  keyOf: (s: RedoSums) => string,
): RedoSums[][] {
  const groups = new Map<string, RedoSums[]>();
  for (const s of sums) {
    const key = keyOf(s);
    groups.set(key, [...(groups.get(key) ?? []), s]);
  }
  return [...groups.values()];
}

const byRedone = (a: RedoFigures, b: RedoFigures) =>
  b.redone - a.redone || b.done - a.done;

/**
 * «Retratamientos» (DX-217): cuenta para quien realizó el ORIGINAL. Las filas
 * son solo las que tienen algún rehecho; el total lleva todos los realizados.
 */
export function buildRedoReport(sums: readonly RedoSums[]): RedoReport {
  return {
    byProfessional: groupBy(sums, (s) => s.professionalId ?? '')
      .map((group) => ({
        professionalId: group[0].professionalId,
        professionalName: group[0].professionalName,
        ...figures(group),
      }))
      .filter((row) => row.redone > 0)
      .sort(
        (a, b) =>
          byRedone(a, b) ||
          (a.professionalName ?? '').localeCompare(
            b.professionalName ?? '',
            'es',
          ),
      ),
    byProcedure: groupBy(sums, (s) => s.catalogItemId)
      .map((group) => ({
        catalogItemId: group[0].catalogItemId,
        code: group[0].code,
        label: group[0].label,
        ...figures(group),
      }))
      .filter((row) => row.redone > 0)
      .sort((a, b) => byRedone(a, b) || a.code.localeCompare(b.code)),
    total: figures(sums),
  };
}
