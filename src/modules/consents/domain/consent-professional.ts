import type { ClinicRole } from '@prisma/client';
import { CONSENT_PROFESSIONAL_ROLES } from '../../auth/presentation/guards/clinic-role-sets';

/**
 * DX-421: quién puede figurar como profesional de un consentimiento (el texto
 * dice «autorizo a <profesional> a realizar el tratamiento…»). Una sola regla
 * para la firma en la clínica (quien firma en la pantalla) y para la firma a
 * distancia (el profesional elegido al enviar): odontólogo o ADMIN con
 * membresía viva en la clínica. Solo rige para lo nuevo: lo ya firmado o
 * enviado no se toca (la contrafirma de un envío anterior sigue valiendo).
 */
export function isConsentProfessional(
  role: ClinicRole | null | undefined,
): boolean {
  return !!role && CONSENT_PROFESSIONAL_ROLES.includes(role);
}

/** Código estable del 400 para que la web no dependa del texto. */
export const CONSENT_PROFESSIONAL_NOT_ELIGIBLE_CODE =
  'CONSENT_PROFESSIONAL_NOT_ELIGIBLE';

export const CONSENT_PROFESSIONAL_NOT_ELIGIBLE_MESSAGE =
  'Solo un odontólogo o un administrador activo de la clínica puede figurar como profesional del consentimiento.';
