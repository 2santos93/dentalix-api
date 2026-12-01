import { ClinicRole } from '@prisma/client';
import { isTenantPayload } from '../../../shared/crypto/token.service';
import type { AuditableRequest } from '../../audit/presentation/audit-request-context';

/**
 * DX-078: el coste del inventario solo lo ve el ADMIN. Para cualquier otro
 * rol, las respuestas salen SIN estas claves (no con `null`): ni el coste de
 * referencia, ni el de un lote o una entrada, ni los estimados de «Por pedir».
 * La valoración es una ruta solo de ADMIN.
 */
export const COST_KEYS: ReadonlySet<string> = new Set([
  'unitCost',
  'estimatedCost',
  'estimatedTotals',
]);

export function seesCost(req: AuditableRequest): boolean {
  return isTenantPayload(req.user) && req.user.role === ClinicRole.ADMIN;
}

/** Copia sin las claves de coste, en objetos planos y listas anidados. */
export function withoutCost<T>(value: T): T {
  if (Array.isArray(value)) return value.map(withoutCost) as T;
  if (value === null || typeof value !== 'object' || value instanceof Date) {
    return value;
  }
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter(([key]) => !COST_KEYS.has(key))
      .map(([key, inner]) => [key, withoutCost(inner)]),
  ) as T;
}

/** La respuesta tal cual para el ADMIN; sin coste para los demás. */
export function costFor<T>(req: AuditableRequest, value: T): T {
  return seesCost(req) ? value : withoutCost(value);
}
