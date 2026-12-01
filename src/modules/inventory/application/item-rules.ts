import { ClinicRole } from '@prisma/client';
import type { AuditRequestContext } from '../../audit/domain/audit-request-context';
import {
  INVENTORY_MESSAGES,
  badRequest,
  costForbidden,
} from './inventory-errors';

/** DX-078: el coste solo lo escribe (y lo ve) el ADMIN. */
export function assertCanWriteCost(
  audit: AuditRequestContext,
  unitCost: number | null | undefined,
): void {
  if (unitCost !== undefined && audit.actor.role !== ClinicRole.ADMIN) {
    throw costForbidden();
  }
}

/** DX-078: el máximo, si hay, no baja del mínimo (también lo exige un CHECK). */
export function assertMaxNotBelowMin(
  minStock: number,
  maxStock: number | null | undefined,
): void {
  if (maxStock !== undefined && maxStock !== null && maxStock < minStock) {
    throw badRequest(INVENTORY_MESSAGES.maxBelowMin);
  }
}
