import {
  APP_UPDATE_COLUMNS_ONLY,
  NO_APP_DELETE,
  NO_APP_UPDATE_DELETE,
} from './append-only-tables';

/**
 * DX-477 (DB-072): privilegios de `dentalix_app` en las tablas de `public` que
 * su migración recorta y que no están en prisma/append-only-tables.ts ni son
 * de referencia global. Cada tabla lleva EXACTAMENTE los privilegios de tabla
 * que la app conserva (sin TRUNCATE nunca); las demás tablas tienen SELECT,
 * INSERT, UPDATE y DELETE (ALTER DEFAULT PRIVILEGES de create-app-role.sql).
 *
 * Es la fuente de verdad de los recortes, junto con append-only-tables.ts:
 *   - docker/prod/create-app-role.sql repite esta lista en su bloque DX-477 y,
 *     tras el GRANT … ON ALL TABLES, revoca lo que sobra: repetir el bootstrap
 *     sobre una base migrada no devuelve nada que la migración quitó.
 *     test/invariants/app-role-privileges.spec.ts comprueba que el script y
 *     esta lista coinciden, y que todo REVOKE … FROM dentalix_app de una
 *     migración tiene su tabla declarada.
 *   - test/app-role-rerun.int-spec.ts compara, tabla a tabla, lo que deja
 *     `migrate deploy` con `expectedAppTablePrivileges()` y ejecuta el script
 *     dos veces sin que cambie nada.
 *   - `npm run db:check-force` falla si la app tiene en una de estas tablas
 *     algo que no está en la lista (`app_restricted`).
 *
 * APP_UPDATE_COLUMNS añade el UPDATE por columnas que conservan algunas.
 *
 * Una migración que recorte privilegios de la app en una tabla nueva añade
 * aquí la tabla y en el bloque DX-477 del script la misma línea.
 */
export type AppTablePrivilege = 'SELECT' | 'INSERT' | 'UPDATE' | 'DELETE';

export const APP_TABLE_PRIVILEGES: Record<
  string,
  readonly AppTablePrivilege[]
> = {
  // SEC-058: el tope global del proveedor de cambio no es de la app: ni lo
  // lee, ni lo pone a cero, ni lo borra.
  exchange_provider_budget: [],
  exchange_provider_clinic_budgets: ['SELECT', 'INSERT', 'UPDATE'],
  // Tabla de control del relleno de payments.paidAt de DX-097 (solo el owner).
  payments_paidat_backfill_dx097: [],
  // DX-051: imputaciones de pagos a planes (UPDATE solo de columnas:
  // APP_UPDATE_COLUMNS).
  payment_plan_amounts: ['SELECT', 'INSERT'],
  payment_allocations: ['SELECT', 'INSERT', 'DELETE'],
  plan_allocation_rebalance_requests: ['SELECT', 'INSERT', 'DELETE'],
  // DX-273: la reversión de estado de una cita solo se añade.
  appointment_status_reversals: ['SELECT', 'INSERT'],
  // DX-291: la decisión sobre la penalización no se reescribe; solo se anula
  // (UPDATE de las columnas de la anulación, SEC-050).
  cancellation_fees: ['SELECT', 'INSERT'],
  // DX-374: tasas manuales (UPDATE solo de la tasa).
  manual_exchange_rates: ['SELECT', 'INSERT'],
  // DX-377 y DX-516: medios de pago y sus ajustes se desactivan.
  payment_methods: ['SELECT', 'INSERT', 'UPDATE'],
  payment_method_adjustments: ['SELECT', 'INSERT', 'UPDATE'],
  // DX-307: los anestésicos se desactivan.
  anesthetic_products: ['SELECT', 'INSERT', 'UPDATE'],
  // DX-253: el contador de devoluciones de saldo (UPDATE solo de lastNumber).
  patient_credit_refund_counters: ['SELECT', 'INSERT'],
  // DX-339: la agenda de contingencia no se borra.
  contingency_agenda_snapshots: ['SELECT', 'INSERT', 'UPDATE'],
  // DX-211: los sillones se desactivan.
  chairs: ['SELECT', 'INSERT', 'UPDATE'],
  // DX-389: los comprobantes de pago solo se añaden.
  payment_proofs: ['SELECT', 'INSERT'],
  // DX-542: los equipos se dan de baja, no se borran.
  equipment: ['SELECT', 'INSERT', 'UPDATE'],
  // DX-484: el contador de códigos de paciente (UPDATE solo de lastNumber).
  patient_code_counters: ['SELECT', 'INSERT'],
  // DX-342: la revisión de mayoría de edad solo se añade.
  patient_majority_reviews: ['SELECT', 'INSERT'],
  // DX-559: las plantillas de plan se desactivan.
  treatment_plan_templates: ['SELECT', 'INSERT', 'UPDATE'],
  // DX-016: reserva en línea (ajustes, solicitudes y verificaciones).
  appointment_type_online_settings: ['SELECT', 'INSERT', 'UPDATE'],
  online_booking_requests: ['SELECT', 'INSERT', 'UPDATE'],
  online_booking_settings: ['SELECT', 'INSERT', 'UPDATE'],
  online_booking_verifications: ['SELECT', 'INSERT', 'UPDATE'],
  // DX-391: el enlace de autorreserva del recall se gasta, no se borra.
  recall_booking_links: ['SELECT', 'INSERT', 'UPDATE'],
  // DX-101: los enlaces de acceso del paciente se revocan.
  patient_access_links: ['SELECT', 'INSERT', 'UPDATE'],
  // DX-172: los orígenes de paciente se retiran con borrado lógico.
  patient_sources: ['SELECT', 'INSERT', 'UPDATE'],
  // DX-557: se edita en su sitio; la app no la borra.
  acquisition_spends: ['SELECT', 'INSERT', 'UPDATE'],
  // DX-571: qué medios concilia cada cuenta (se reemplazan al editarla).
  bank_account_payment_methods: ['SELECT', 'INSERT', 'DELETE'],
  // DX-585: tasas del BCV guardadas (no se borran).
  bcv_rate_snapshots: ['SELECT', 'INSERT', 'UPDATE'],
  // DX-078: proveedores y lotes de inventario no se borran.
  inventory_suppliers: ['SELECT', 'INSERT', 'UPDATE'],
  inventory_lots: ['SELECT', 'INSERT', 'UPDATE'],
};

/**
 * UPDATE solo de estas columnas en tablas de APP_TABLE_PRIVILEGES sin UPDATE
 * de tabla. Un REVOKE UPDATE de tabla quita también los de columna: el
 * script los vuelve a conceder después.
 */
export const APP_UPDATE_COLUMNS: Record<string, readonly string[]> = {
  cancellation_fees: ['voidReason', 'voidedAt', 'voidedById'],
  manual_exchange_rates: ['rate'],
  patient_code_counters: ['lastNumber'],
  patient_credit_refund_counters: ['lastNumber'],
  payment_allocations: ['amount', 'updatedAt'],
  payment_plan_amounts: ['manual'],
  plan_allocation_rebalance_requests: ['requestedAt'],
};

/** Tablas de referencia global: la app solo lee (DX-236). */
export const READ_ONLY_REFERENCES = [
  'icd10_codes',
  'currencies',
  'countries',
  'cities',
] as const;

/** Lo que tiene la app en cualquier tabla de public no declarada. */
export const DEFAULT_APP_TABLE_PRIVILEGES: readonly AppTablePrivilege[] = [
  'SELECT',
  'INSERT',
  'UPDATE',
  'DELETE',
];

/**
 * Privilegios de tabla esperados de `dentalix_app` en cada tabla declarada:
 * referencia, append-only, `prescriptions` (UPDATE solo por columnas) y
 * APP_TABLE_PRIVILEGES. Las no declaradas tienen DEFAULT_APP_TABLE_PRIVILEGES.
 */
export function expectedAppTablePrivileges(): Map<
  string,
  readonly AppTablePrivilege[]
> {
  const expected = new Map<string, readonly AppTablePrivilege[]>();
  const add = (table: string, privileges: readonly AppTablePrivilege[]) => {
    if (expected.has(table)) {
      throw new Error(`${table} está declarada dos veces`);
    }
    expected.set(table, privileges);
  };
  for (const t of READ_ONLY_REFERENCES) add(t, ['SELECT']);
  for (const t of NO_APP_UPDATE_DELETE) add(t, ['SELECT', 'INSERT']);
  for (const t of NO_APP_DELETE) add(t, ['SELECT', 'INSERT', 'UPDATE']);
  for (const t of Object.keys(APP_UPDATE_COLUMNS_ONLY)) {
    add(t, ['SELECT', 'INSERT']);
  }
  for (const [t, privileges] of Object.entries(APP_TABLE_PRIVILEGES)) {
    add(t, privileges);
  }
  return expected;
}

/** UPDATE por columnas esperado de la app: `tabla.columna`, ordenado. */
export function expectedAppColumnUpdates(): string[] {
  return Object.entries({ ...APP_UPDATE_COLUMNS_ONLY, ...APP_UPDATE_COLUMNS })
    .flatMap(([table, columns]) => columns.map((c) => `${table}.${c}`))
    .sort();
}
