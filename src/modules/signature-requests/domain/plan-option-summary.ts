import { linesTotal } from '../../../shared/money/line-rounding';

/**
 * DX-421: cuántos procedimientos nombra la etiqueta del plan en el selector
 * del consentimiento («Endodoncia, Corona, Implante dental y 2 más»).
 */
export const PLAN_OPTION_PROCEDURES = 3;

export interface PlanOptionItem {
  /** Nombre del procedimiento (el del catálogo, como en {{tratamiento}}). */
  label: string;
  price: number;
  discount: number;
}

export interface PlanOptionSummary {
  /** Los primeros procedimientos del plan, en su orden (hasta 3). */
  procedures: string[];
  /** Cuántos tiene en total: «y N más» = procedureCount − procedures.length. */
  procedureCount: number;
  /** Σ(precio − descuento) de los ítems vivos, en la moneda del plan. */
  total: number;
}

/**
 * La etiqueta de un plan para el selector del consentimiento (DX-421): los
 * primeros procedimientos, cuántos son y el total con la MISMA regla que el
 * detalle del plan y el presupuesto (`linesTotal`, céntimos exactos).
 * `items` llega ya sin los borrados y en el orden del plan.
 */
export function summarizePlanOption(
  items: readonly PlanOptionItem[],
): PlanOptionSummary {
  return {
    procedures: items.slice(0, PLAN_OPTION_PROCEDURES).map((i) => i.label),
    procedureCount: items.length,
    total: linesTotal(items),
  };
}
