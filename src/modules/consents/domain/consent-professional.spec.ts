import { ClinicRole } from '@prisma/client';
import { CONSENT_PROFESSIONAL_ROLES } from '../../auth/presentation/guards/clinic-role-sets';
import { isConsentProfessional } from './consent-professional';

describe('isConsentProfessional (DX-421)', () => {
  it('odontólogo y ADMIN figuran como profesional del consentimiento', () => {
    expect(isConsentProfessional(ClinicRole.DENTIST)).toBe(true);
    expect(isConsentProfessional(ClinicRole.ADMIN)).toBe(true);
  });

  it('asistente, recepción o sin membresía viva, no', () => {
    expect(isConsentProfessional(ClinicRole.ASSISTANT)).toBe(false);
    expect(isConsentProfessional(ClinicRole.RECEPTION)).toBe(false);
    expect(isConsentProfessional(null)).toBe(false);
    expect(isConsentProfessional(undefined)).toBe(false);
  });

  it('la regla es exactamente CONSENT_PROFESSIONAL_ROLES (la misma que recetar y decidir el plan)', () => {
    expect([...CONSENT_PROFESSIONAL_ROLES].sort()).toEqual(
      [ClinicRole.ADMIN, ClinicRole.DENTIST].sort(),
    );
  });
});
