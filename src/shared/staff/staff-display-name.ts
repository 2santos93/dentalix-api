import { Prisma } from '@prisma/client';

/**
 * SEC-015-bis: nombre con el que se ve a un miembro EN UNA CLÍNICA.
 *
 * `users.fullName` es el nombre de la CUENTA (global, lo fija la persona).
 * `clinic_memberships.displayName` es el nombre visible que fija el ADMIN de
 * cada clínica (SEC-015). En pantalla y en los documentos que se emiten se
 * muestra siempre el efectivo: `displayName ?? fullName`.
 *
 * Todo va en la MISMA consulta (select anidado o subconsulta escalar por la
 * clave única `(tenantId, userId)`): nunca una consulta por fila.
 */

/** `select` de Prisma para una relación `User` que trae lo necesario. */
export function staffNameSelect(tenantId: string) {
  return {
    fullName: true,
    memberships: {
      where: { tenantId },
      select: { displayName: true },
      // La viva primero; si ya no lo es, la baja más reciente (quien firmó y
      // se fue sigue viéndose con el nombre que tuvo en la clínica).
      orderBy: { deletedAt: { sort: 'desc', nulls: 'first' } },
      take: 1,
    },
  } satisfies Prisma.UserSelect;
}

/** Forma que devuelve `staffNameSelect`. */
export interface StaffNameRow {
  fullName: string;
  memberships: ReadonlyArray<{ displayName: string | null }>;
}

/** Nombre efectivo de un usuario leído con `staffNameSelect`. */
export function staffDisplayName(user: StaffNameRow): string;
export function staffDisplayName(
  user: StaffNameRow | null | undefined,
): string | null;
export function staffDisplayName(
  user: StaffNameRow | null | undefined,
): string | null {
  if (!user) return null;
  return user.memberships[0]?.displayName ?? user.fullName;
}

/**
 * Para relaciones que apuntan a la MEMBRESÍA (no al usuario): la membresía ya
 * es de la clínica, basta `displayName` + `user.fullName`.
 */
export const membershipNameSelect = {
  displayName: true,
  user: { select: { fullName: true } },
} satisfies Prisma.ClinicMembershipSelect;

export interface MembershipNameRow {
  displayName: string | null;
  user: { fullName: string };
}

/** Nombre efectivo de una membresía leída con `membershipNameSelect`. */
export function membershipDisplayName(m: MembershipNameRow): string;
export function membershipDisplayName(
  m: MembershipNameRow | null | undefined,
): string | null;
export function membershipDisplayName(
  m: MembershipNameRow | null | undefined,
): string | null {
  if (!m) return null;
  return m.displayName ?? m.user.fullName;
}

/**
 * SQL crudo: expresión con el nombre efectivo del usuario `userRef` (p. ej.
 * `u."id"`) en la clínica `tenantId`. Subconsulta escalar por la clave única
 * `(tenantId, userId)` de `clinic_memberships`, dentro de la misma consulta.
 * `fullNameRef` es la columna del nombre de cuenta (p. ej. `u."fullName"`).
 * `tenant` es el id de la clínica (parámetro) o una columna de la fila
 * (p. ej. `a."tenantId"`), para fragmentos SQL constantes.
 *
 * Mismo orden que `staffNameSelect`: la membresía viva y, si no, la baja más
 * reciente.
 */
export function staffDisplayNameSql(
  userIdRef: Prisma.Sql,
  fullNameRef: Prisma.Sql,
  tenant: string | Prisma.Sql,
): Prisma.Sql {
  const tenantRef =
    typeof tenant === 'string' ? Prisma.sql`${tenant}::uuid` : tenant;
  return Prisma.sql`COALESCE((
    SELECT cm."displayName" FROM clinic_memberships cm
     WHERE cm."tenantId" = ${tenantRef} AND cm."userId" = ${userIdRef}
     ORDER BY cm."deletedAt" DESC NULLS FIRST
     LIMIT 1
  ), ${fullNameRef})`;
}
