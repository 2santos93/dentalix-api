import { locationOf } from './prisma-registration.repository';

const ROW = {
  id: 'p-1',
  email: 'owner@clinic.test',
  clinicName: 'Clínica',
  subdomain: 'clinica',
  fullName: 'Dra. Dueña',
  passwordHash: '$argon2id$v=19$fake',
  expiresAt: new Date('2026-10-28'),
};

describe('locationOf (G1, fase 2: DX-351)', () => {
  it('devuelve los cinco valores de la primera sede', () => {
    expect(
      locationOf({
        ...ROW,
        locationCountry: 'VE',
        locationCurrency: 'USD',
        locationTimeZone: 'America/Caracas',
        locationLocale: 'es-VE',
        locationHourCycle: 'h12',
      }),
    ).toEqual({
      country: 'VE',
      currency: 'USD',
      timeZone: 'America/Caracas',
      locale: 'es-VE',
      hourCycle: 'h12',
    });
  });

  it('un reloj fuera del CHECK de la columna es un error, nunca otro reloj', () => {
    expect(() =>
      locationOf({
        ...ROW,
        locationCountry: 'VE',
        locationCurrency: 'USD',
        locationTimeZone: 'America/Caracas',
        locationLocale: 'es-VE',
        locationHourCycle: 'h11',
      }),
    ).toThrow('locationHourCycle');
  });
});
