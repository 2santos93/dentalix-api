import { ClinicRole } from '@prisma/client';
import type { AuditRequestContext } from '../../audit/domain/audit-request-context';
import { sanitizeAuditMetadata } from '../../audit/domain/audit-metadata';
import { locationUpdatedAuditEvent } from './location-audit';
import type { Location } from './ports/location-repository.port';

const CTX: AuditRequestContext = {
  tenantId: '00000000-0000-4000-8000-000000000001',
  locationId: null,
  actor: {
    userId: '00000000-0000-4000-8000-000000000002',
    role: ClinicRole.ADMIN,
  },
  requestId: null,
  ip: null,
  userAgent: null,
};
const SEDE = '00000000-0000-4000-8000-0000000000aa';

function location(over: Partial<Location> = {}): Location {
  return {
    id: SEDE,
    tenantId: CTX.tenantId,
    name: 'Sede Chacao',
    address: 'Av. Francisco de Miranda, Caracas',
    country: 'VE',
    healthRegistrationNumber: null,
    showHealthRegistrationNumber: false,
    phone: '+58 212 555 0100',
    defaultPhoneRegion: 'VE',
    docTypeNames: {
      NATIONAL_ID: null,
      PASSPORT: null,
      RESIDENCE_PERMIT: null,
      TAX_ID: null,
      OTHER: null,
    },
    isActive: true,
    currency: 'USD',
    timeZone: 'America/Caracas',
    locale: 'es-VE',
    hourCycle: 'h12',
    regionalSettingsReviewedAt: new Date('2026-11-01T12:00:00Z'),
    createdAt: new Date('2026-11-01T12:00:00Z'),
    updatedAt: new Date('2026-11-01T12:00:00Z'),
    ...over,
  };
}

describe('auditoría de la edición de una sede (DX-512)', () => {
  it('lleva solo lo que cambió, con antes y después, en la propia sede', () => {
    const event = locationUpdatedAuditEvent(
      CTX,
      location(),
      location({ name: 'Sede Altamira', isActive: false }),
      false,
    );
    expect(event).toMatchObject({
      action: 'UPDATE',
      resourceType: 'LOCATION',
      resourceId: SEDE,
      locationId: SEDE,
    });
    expect(event?.metadata).toEqual({
      reason: 'LOCATION_UPDATED',
      changedFields: ['isActive', 'name'],
      configChange: {
        before: { isActive: true, name: 'Sede Chacao' },
        after: { isActive: false, name: 'Sede Altamira' },
      },
    });
    expect(sanitizeAuditMetadata(event?.metadata)).toEqual(event?.metadata);
  });

  it('la dirección solo figura como cambiada, sin su texto', () => {
    const event = locationUpdatedAuditEvent(
      CTX,
      location(),
      location({ address: 'Calle 5, Los Palos Grandes' }),
      false,
    );
    expect(event?.metadata).toEqual({
      reason: 'LOCATION_UPDATED',
      changedFields: ['address'],
    });
  });

  it('el nº de registro sanitario va en healthRegistration (DX-319), no en configChange', () => {
    const event = locationUpdatedAuditEvent(
      CTX,
      location(),
      location({
        healthRegistrationNumber: 'NRS-7',
        showHealthRegistrationNumber: true,
      }),
      false,
    );
    expect(event?.metadata).toEqual({
      reason: 'LOCATION_UPDATED',
      changedFields: [
        'healthRegistrationNumber',
        'showHealthRegistrationNumber',
      ],
      healthRegistration: {
        before: { number: null, shown: false },
        after: { number: 'NRS-7', shown: true },
      },
    });
  });

  it('los valores regionales van en configChange y, si quedó revisada, en regionalSettings', () => {
    const before = location({ regionalSettingsReviewedAt: null });
    const after = location({
      currency: 'EUR',
      regionalSettingsReviewedAt: new Date('2026-12-01T12:00:00Z'),
    });
    const event = locationUpdatedAuditEvent(CTX, before, after, true);
    expect(event?.metadata).toEqual({
      reason: 'LOCATION_UPDATED',
      changedFields: ['currency', 'regionalSettingsReviewedAt'],
      configChange: { before: { currency: 'USD' }, after: { currency: 'EUR' } },
      regionalSettings: {
        before: {
          currency: 'USD',
          timeZone: 'America/Caracas',
          locale: 'es-VE',
          hourCycle: 'h12',
        },
        after: {
          currency: 'EUR',
          timeZone: 'America/Caracas',
          locale: 'es-VE',
          hourCycle: 'h12',
        },
        reviewed: true,
      },
    });
    expect(sanitizeAuditMetadata(event?.metadata)).toEqual(event?.metadata);
  });

  it('una zona reescrita solo en mayúsculas no es un cambio (M5): sin evento', () => {
    expect(
      locationUpdatedAuditEvent(
        CTX,
        location({ timeZone: 'america/caracas' }),
        location({ timeZone: 'America/Caracas' }),
        false,
      ),
    ).toBeNull();
  });

  it('los nombres de documento de la sede (DX-524) van por columna', () => {
    const event = locationUpdatedAuditEvent(
      CTX,
      location(),
      location({
        docTypeNames: { ...location().docTypeNames, NATIONAL_ID: 'Cédula' },
      }),
      false,
    );
    expect(event?.metadata).toEqual({
      reason: 'LOCATION_UPDATED',
      changedFields: ['docTypeNameNationalId'],
      configChange: {
        before: { docTypeNameNationalId: null },
        after: { docTypeNameNationalId: 'Cédula' },
      },
    });
  });

  it('sin cambios no hay evento', () => {
    expect(
      locationUpdatedAuditEvent(CTX, location(), location(), false),
    ).toBeNull();
  });
});
