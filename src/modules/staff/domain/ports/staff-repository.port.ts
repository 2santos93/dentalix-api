import { ClinicRole, ExtraPermission } from '@prisma/client';
import type { AuditRequestContext } from '../../../audit/domain/audit-request-context';
import { StaffMember } from '../entities/staff-member.entity';
import {
  StaffDirectoryPage,
  StaffDirectoryQuery,
} from '../entities/staff-directory-entry.entity';

export const STAFF_REPOSITORY = Symbol('STAFF_REPOSITORY');

/**
 * Cambios de `PATCH /staff/:userId`; `displayName` / `professionalLicense` /
 * `professionalSpecialty: null` lo borran. SEC-015: no hay `fullName`: el
 * nombre de la cuenta (`users.fullName`, global) solo lo cambia su dueño.
 */
export interface StaffPatch {
  /** SEC-015: nombre visible en ESTA clínica; `null` vuelve al de la cuenta. */
  displayName?: string | null;
  role?: ClinicRole;
  professionalLicense?: string | null;
  professionalSpecialty?: string | null;
}

/**
 * Resultado de una escritura que puede retirar un ADMIN. `NOT_FOUND`: no hay
 * membresía activa de ese usuario en la clínica. `LAST_ADMIN`: es el último
 * ADMIN activo y no se ha escrito nada.
 */
export type UpdateStaffOutcome =
  | { kind: 'UPDATED'; member: StaffMember }
  | { kind: 'NOT_FOUND' }
  | { kind: 'LAST_ADMIN' };

/**
 * DX-089: sedes permitidas de un miembro. `locationIds: null` = sin
 * restricción (todas las sedes); con filas, solo las sedes activas y no
 * borradas, así que puede quedar `[]` (ninguna) si todas se desactivaron.
 */
export type StaffLocationsLookup =
  { kind: 'FOUND'; locationIds: string[] | null } | { kind: 'NOT_FOUND' };

/**
 * DX-089: resultado de sustituir las sedes de un miembro. `NOT_FOUND`: no hay
 * membresía activa. `IS_ADMIN`: el ADMIN siempre tiene todas.
 * `UNKNOWN_LOCATION`: alguna sede no existe, está borrada o inactiva, o es de
 * otra clínica. En los tres casos no se ha escrito nada.
 */
export type ReplaceLocationsOutcome =
  | { kind: 'UPDATED'; locationIds: string[] }
  | { kind: 'NOT_FOUND' }
  | { kind: 'IS_ADMIN' }
  | { kind: 'UNKNOWN_LOCATION' };

/**
 * DX-090: resultado de sustituir los permisos extra de un miembro.
 * `NOT_FOUND`: no hay membresía activa en esta clínica. `IS_ADMIN`: el ADMIN
 * ya los tiene todos. En los dos casos no se ha escrito nada.
 */
export type ReplaceExtraPermissionsOutcome =
  | { kind: 'UPDATED'; role: ClinicRole; extraPermissions: ExtraPermission[] }
  | { kind: 'NOT_FOUND' }
  | { kind: 'IS_ADMIN' };

export type DeactivateStaffOutcome = 'DEACTIVATED' | 'NOT_FOUND' | 'LAST_ADMIN';

export interface StaffRepository {
  /**
   * Directorio paginado: miembros (activos y, si se piden, inactivos) más las
   * invitaciones vigentes, en una sola lista ordenada por nombre.
   * Tenant-scoped (via RLS / `runWithTenant`).
   */
  listDirectory(query: StaffDirectoryQuery): Promise<StaffDirectoryPage>;

  /**
   * Miembro por `userId` para la vista de perfil, **incluidos los
   * desactivados** — a diferencia de `findById`, que solo ve activos. El
   * perfil es justo donde se reactiva a alguien, así que tiene que poder
   * abrirse. Tenant-scoped (via RLS / `runWithTenant`).
   */
  findDetailById(
    userId: string,
  ): Promise<(StaffMember & { status: 'ACTIVE' | 'INACTIVE' }) | null>;

  /**
   * Reactiva la membresía desactivada de `userId` (limpia `deletedAt`).
   * Devuelve el miembro ya activo, o `null` si no había ninguna membresía
   * desactivada que reactivar. Tenant-scoped (via RLS / `runWithTenant`).
   *
   * DX-359: el evento de auditoría (STAFF_REACTIVATED, de `audit`) se escribe
   * en la MISMA transacción: sin cambio no hay evento y sin evento no hay
   * cambio.
   */
  reactivateById(
    userId: string,
    audit: AuditRequestContext,
  ): Promise<StaffMember | null>;

  /**
   * DX-213 (SEC-038): ¿`userId` tiene alguna membresía ACTIVA en otra clínica
   * distinta de la del contexto? Solo un booleano, nunca cuál ni cuántas: lo
   * responde la función SECURITY DEFINER de DX-143, porque la RLS de
   * `clinic_memberships` no deja verlas desde aquí.
   */
  hasOtherActiveMemberships(userId: string): Promise<boolean>;

  /**
   * DX-089: sedes permitidas del miembro `userId` de esta clínica (incluidos
   * los desactivados, que conservan sus filas). Tenant-scoped.
   */
  getLocations(userId: string): Promise<StaffLocationsLookup>;

  /**
   * DX-089: sustituye las sedes permitidas del miembro activo `userId`
   * (`[]` = todas). En UNA transacción: bloquea (FOR UPDATE) la membresía,
   * comprueba que no sea ADMIN y que todas las sedes sean activas de esta
   * clínica, y reemplaza las filas. Un ascenso concurrente a ADMIN se
   * serializa con este bloqueo. `actorUserId` queda en `createdById`.
   *
   * DX-381: escribe en la misma transacción el evento LOCATIONS_CHANGED con
   * las sedes antes y después (`null` = todas); mismo conjunto → sin evento.
   */
  replaceLocations(
    userId: string,
    locationIds: string[],
    actorUserId: string,
    audit: AuditRequestContext,
  ): Promise<ReplaceLocationsOutcome>;

  /**
   * DX-090: sustituye los permisos extra del miembro activo `userId`
   * (ya normalizados: sin duplicados, en el orden del catálogo). En UNA
   * transacción: bloquea (FOR UPDATE) la membresía, comprueba que no sea
   * ADMIN, escribe y deja el evento PERMISSIONS_CHANGED con el antes y el
   * después (mismo conjunto → sin evento).
   */
  replaceExtraPermissions(
    userId: string,
    permissions: ExtraPermission[],
    audit: AuditRequestContext,
  ): Promise<ReplaceExtraPermissionsOutcome>;

  /**
   * Active clinic staff — non-deleted `ClinicMembership` rows joined to their
   * `User`, tenant-scoped (via RLS / `runWithTenant`), ordered by full name.
   * DX-089: cada uno con `locationIds` (`null` = todas las sedes).
   */
  listActive(): Promise<StaffMember[]>;

  /**
   * Active staff member by `userId` for the current tenant, or `null` if no
   * matching non-deleted `ClinicMembership`/`User` exists. Tenant-scoped
   * (via RLS / `runWithTenant`). DX-121d: con `locationIds` (`null` = todas).
   */
  findById(userId: string): Promise<StaffMember | null>;

  /**
   * Partially updates the staff member's membership (`displayName`, `role`,
   * registro, especialidad) for the current tenant. Tenant-scoped (via RLS /
   * `runWithTenant`). SEC-015: nunca escribe `users` (global, sin RLS).
   *
   * Regla "siempre queda al menos un ADMIN" (DX-042, DB-012): si el cambio
   * degrada a un ADMIN, la comprobación y la escritura van en UNA transacción
   * que bloquea las membresías ADMIN vivas antes de contar. Dos degradaciones
   * concurrentes de los dos últimos ADMIN se serializan: la segunda ve un solo
   * ADMIN y devuelve `LAST_ADMIN` sin escribir nada.
   *
   * DX-089: ascender a ADMIN borra en la misma transacción sus sedes
   * permitidas (el ADMIN siempre tiene todas).
   *
   * DX-359: lee el antes (rol, sedes, registro profesional, especialidad y
   * nombre visible) en la transacción y escribe ahí el evento STAFF_UPDATED con lo
   * que cambió (ninguno si nada cambió).
   */
  updateById(
    userId: string,
    patch: StaffPatch,
    audit: AuditRequestContext,
  ): Promise<UpdateStaffOutcome>;

  /**
   * Soft-deletes (sets `deletedAt`) the active `ClinicMembership` for
   * `userId` in the current tenant. Tenant-scoped (via RLS /
   * `runWithTenant`). Misma garantía atómica que `updateById`: nunca deja la
   * clínica sin ADMIN activo (`LAST_ADMIN`).
   *
   * DX-359: con el evento STAFF_DEACTIVATED en la misma transacción.
   */
  deactivateById(
    userId: string,
    audit: AuditRequestContext,
  ): Promise<DeactivateStaffOutcome>;
}
