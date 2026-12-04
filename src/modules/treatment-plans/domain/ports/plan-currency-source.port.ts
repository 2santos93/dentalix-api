export const PLAN_CURRENCY_SOURCE = Symbol('PLAN_CURRENCY_SOURCE');

/**
 * De dónde sale la moneda de un plan sin `currency` explícita (GLOBAL-G1,
 * R14): la sede activa del request o, sin ella, las sedes activas de la clínica.
 * Toda sede tiene moneda (NOT NULL desde DX-351).
 */
export type PlanCurrencyContext =
  | { kind: 'location'; locationId: string; currency: string }
  | {
      kind: 'clinic';
      /** Monedas distintas de las sedes activas. */
      currencies: string[];
    };

export interface PlanCurrencySource {
  context(): Promise<PlanCurrencyContext>;
}
