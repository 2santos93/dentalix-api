import { ClinicRole, ExtraPermission } from '@prisma/client';

/**
 * API-facing shape of an active clinic staff member (for the appointments
 * provider selector). Deliberately NOT the raw Prisma `ClinicMembership`/
 * `User` join — repositories must `mapToEntity` before returning across the
 * port boundary (same convention as Patient/Appointment).
 */
export interface StaffMember {
  userId: string;
  /**
   * Nombre EFECTIVO en esta clínica (SEC-015): `displayName` si el ADMIN fijó
   * uno, si no `users.fullName`. Es el que muestra toda la pantalla de Personal.
   */
  fullName: string;
  /**
   * SEC-015: nombre visible fijado por el ADMIN de ESTA clínica (`null` = usa
   * el de la cuenta). Solo lo traen el perfil (`findDetailById`) y el PATCH.
   */
  displayName?: string | null;
  /**
   * SEC-015: nombre de la cuenta (`users.fullName`), que solo cambia su dueño
   * desde /me. Mismo alcance que `displayName`: el formulario lo enseña como
   * el nombre al que se vuelve si se borra el visible.
   */
  accountName?: string;
  email: string;
  role: ClinicRole;
  /**
   * Nº de registro profesional del miembro en esta clínica (DX-013).
   * Solo lo traen el perfil (`findDetailById`) y la respuesta del PATCH.
   */
  professionalLicense?: string | null;
  /** Especialidad del miembro en esta clínica (DX-324). Mismo alcance que `professionalLicense`. */
  professionalSpecialty?: string | null;
  /**
   * DX-089: sedes permitidas, solo activas. `null` = todas (sin restricción,
   * siempre en un ADMIN). Lo traen el listado (`listActive`), `findById` y
   * el perfil.
   */
  locationIds?: string[] | null;
  /** DX-090: permisos extra concedidos. Solo lo trae el perfil (`findDetailById`). */
  extraPermissions?: ExtraPermission[];
}
