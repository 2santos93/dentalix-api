import type { ClinicRole, ExtraPermission } from '@prisma/client';
import type { AuditEventDraft } from '../../audit/domain/audit-event';
import type { AuditStaffAccessSide } from '../../audit/domain/audit-metadata';
import {
  auditDraftFromContext,
  type AuditRequestContext,
} from '../../audit/domain/audit-request-context';

/**
 * Lo que `PATCH /staff/:userId` puede cambiar de un miembro, leído en la
 * transacción del cambio (DX-359). `locationIds: null` = todas las sedes.
 */
export interface StaffAccessSnapshot {
  /** SEC-015: nombre visible en esta clínica (`null` = el de la cuenta). */
  displayName: string | null;
  role: ClinicRole;
  locationIds: string[] | null;
  professionalLicense: string | null;
  professionalSpecialty: string | null;
}

/** Campos de acceso cuyo antes y después se guardan (nunca el nombre visible). */
const ACCESS_FIELDS = [
  'role',
  'locationIds',
  'professionalLicense',
  'professionalSpecialty',
] as const;

function sameValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * DX-359: evento de `PATCH /staff/:userId` con los campos que de verdad
 * cambiaron. Rol, sedes (ascender a ADMIN las vacía: pasan a «todas»),
 * registro profesional y especialidad llevan su antes y después; el nombre
 * visible (SEC-015, `displayName`) solo figura en `changedFields`, sin su
 * valor, como antes el nombre. `null` si nada cambió (no hay
 * evento, como en los ajustes de DX-324).
 */
export function staffUpdateAuditEvent(
  ctx: AuditRequestContext,
  userId: string,
  before: StaffAccessSnapshot,
  after: StaffAccessSnapshot,
): AuditEventDraft | null {
  const changed: string[] = [];
  const beforeSide: AuditStaffAccessSide = {};
  const afterSide: AuditStaffAccessSide = {};
  for (const field of ACCESS_FIELDS) {
    if (sameValue(before[field], after[field])) continue;
    changed.push(field);
    Object.assign(beforeSide, { [field]: before[field] });
    Object.assign(afterSide, { [field]: after[field] });
  }
  if (before.displayName !== after.displayName) changed.push('displayName');
  if (changed.length === 0) return null;
  return auditDraftFromContext(ctx, {
    action: 'UPDATE',
    resourceType: 'STAFF_MEMBER',
    resourceId: userId,
    metadata: {
      reason: 'STAFF_UPDATED',
      changedFields: changed.sort(),
      ...(Object.keys(afterSide).length > 0
        ? { staffAccess: { before: beforeSide, after: afterSide } }
        : {}),
    },
  });
}

/**
 * DX-359: desactivar (`DELETE /staff/:userId`) o reactivar un miembro. El
 * estado de su membresía antes y después; nada más.
 */
export function staffStatusAuditEvent(
  ctx: AuditRequestContext,
  userId: string,
  change: 'DEACTIVATED' | 'REACTIVATED',
): AuditEventDraft {
  return auditDraftFromContext(ctx, {
    action: 'UPDATE',
    resourceType: 'STAFF_MEMBER',
    resourceId: userId,
    metadata: {
      reason: `STAFF_${change}`,
      statusChange:
        change === 'DEACTIVATED'
          ? { from: 'ACTIVE', to: 'INACTIVE' }
          : { from: 'INACTIVE', to: 'ACTIVE' },
    },
  });
}

function sameLocationSet(a: string[] | null, b: string[] | null): boolean {
  if (a === null || b === null) return a === b;
  const left = new Set(a);
  return left.size === new Set(b).size && b.every((id) => left.has(id));
}

/**
 * DX-381: evento de `PUT /staff/:userId/locations` con las sedes antes y
 * después (`null` = todas). Mismo conjunto, sin importar el orden → `null`
 * (sin evento, como en `PATCH /staff/:userId`).
 */
export function staffLocationsAuditEvent(
  ctx: AuditRequestContext,
  userId: string,
  before: string[] | null,
  after: string[] | null,
): AuditEventDraft | null {
  if (sameLocationSet(before, after)) return null;
  return auditDraftFromContext(ctx, {
    action: 'UPDATE',
    resourceType: 'STAFF_MEMBER',
    resourceId: userId,
    metadata: {
      reason: 'LOCATIONS_CHANGED',
      staffAccess: {
        before: { locationIds: before },
        after: { locationIds: after },
      },
    },
  });
}

/**
 * DX-090: evento de `PUT /staff/:userId/permissions` con los permisos extra
 * antes y después. Mismo conjunto, sin importar el orden → `null` (sin
 * evento, como las sedes).
 */
export function staffPermissionsAuditEvent(
  ctx: AuditRequestContext,
  userId: string,
  before: ExtraPermission[],
  after: ExtraPermission[],
): AuditEventDraft | null {
  const left = new Set(before);
  if (left.size === new Set(after).size && after.every((p) => left.has(p))) {
    return null;
  }
  return auditDraftFromContext(ctx, {
    action: 'UPDATE',
    resourceType: 'STAFF_MEMBER',
    resourceId: userId,
    metadata: {
      reason: 'PERMISSIONS_CHANGED',
      staffAccess: {
        before: { extraPermissions: before },
        after: { extraPermissions: after },
      },
    },
  });
}
