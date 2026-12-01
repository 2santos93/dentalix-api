import { ClinicRole, ExtraPermission } from '@prisma/client';
import type { AuditRequestContext } from '../../audit/domain/audit-request-context';
import { sanitizeAuditMetadata } from '../../audit/domain/audit-metadata';
import {
  staffLocationsAuditEvent,
  staffPermissionsAuditEvent,
  staffStatusAuditEvent,
  staffUpdateAuditEvent,
  type StaffAccessSnapshot,
} from './staff-audit';

const TENANT = '0192f0a0-0000-7000-8000-000000000001';
const ADMIN = '0192f0a0-0000-7000-8000-000000000002';
const MEMBER = '0192f0a0-0000-7000-8000-000000000003';
const LOC_A = '0192f0a0-0000-7000-8000-0000000000aa';

const ctx: AuditRequestContext = {
  tenantId: TENANT,
  locationId: LOC_A,
  actor: { userId: ADMIN, role: ClinicRole.ADMIN },
  requestId: 'req-1',
  ip: '10.0.0.1',
  userAgent: 'jest',
};

const before: StaffAccessSnapshot = {
  displayName: null,
  role: ClinicRole.DENTIST,
  locationIds: [LOC_A],
  professionalLicense: 'RP-1',
  professionalSpecialty: null,
};

describe('staffUpdateAuditEvent (DX-359)', () => {
  it('quién, qué y antes/después de los campos de acceso que cambiaron', () => {
    const event = staffUpdateAuditEvent(ctx, MEMBER, before, {
      ...before,
      role: ClinicRole.ADMIN,
      locationIds: null,
      professionalSpecialty: 'Ortodoncia',
    });
    expect(event).toEqual({
      tenantId: TENANT,
      locationId: LOC_A,
      actor: { kind: 'user', userId: ADMIN, role: ClinicRole.ADMIN },
      patient: null,
      requestId: 'req-1',
      ip: '10.0.0.1',
      userAgent: 'jest',
      action: 'UPDATE',
      resourceType: 'STAFF_MEMBER',
      resourceId: MEMBER,
      metadata: {
        reason: 'STAFF_UPDATED',
        changedFields: ['locationIds', 'professionalSpecialty', 'role'],
        staffAccess: {
          before: {
            role: ClinicRole.DENTIST,
            locationIds: [LOC_A],
            professionalSpecialty: null,
          },
          after: {
            role: ClinicRole.ADMIN,
            locationIds: null,
            professionalSpecialty: 'Ortodoncia',
          },
        },
      },
    });
    // La metadata ya cumple la lista cerrada: el saneado no quita nada.
    expect(sanitizeAuditMetadata(event?.metadata)).toEqual(event?.metadata);
  });

  it('el nombre visible (SEC-015) cuenta como campo cambiado, pero sin su valor', () => {
    const event = staffUpdateAuditEvent(ctx, MEMBER, before, {
      ...before,
      displayName: 'Ana P. Gómez',
    });
    expect(event?.metadata).toEqual({
      reason: 'STAFF_UPDATED',
      changedFields: ['displayName'],
    });
    expect(JSON.stringify(event)).not.toContain('Ana');
    // Borrarlo (vuelve al de la cuenta) también es un cambio.
    expect(
      staffUpdateAuditEvent(
        ctx,
        MEMBER,
        { ...before, displayName: 'Ana P. Gómez' },
        before,
      )?.metadata,
    ).toEqual({ reason: 'STAFF_UPDATED', changedFields: ['displayName'] });
  });

  it('sin cambios no hay evento', () => {
    expect(
      staffUpdateAuditEvent(ctx, MEMBER, before, { ...before }),
    ).toBeNull();
  });
});

describe('staffStatusAuditEvent (DX-359)', () => {
  it('desactivar: ACTIVE → INACTIVE', () => {
    expect(staffStatusAuditEvent(ctx, MEMBER, 'DEACTIVATED')).toMatchObject({
      action: 'UPDATE',
      resourceType: 'STAFF_MEMBER',
      resourceId: MEMBER,
      actor: { kind: 'user', userId: ADMIN, role: ClinicRole.ADMIN },
      metadata: {
        reason: 'STAFF_DEACTIVATED',
        statusChange: { from: 'ACTIVE', to: 'INACTIVE' },
      },
    });
  });

  it('reactivar: INACTIVE → ACTIVE', () => {
    expect(staffStatusAuditEvent(ctx, MEMBER, 'REACTIVATED').metadata).toEqual({
      reason: 'STAFF_REACTIVATED',
      statusChange: { from: 'INACTIVE', to: 'ACTIVE' },
    });
  });
});

describe('staffLocationsAuditEvent (DX-381)', () => {
  const LOC_B = '0192f0a0-0000-7000-8000-0000000000bb';

  it('las sedes antes y después, solo ids, con el motivo LOCATIONS_CHANGED', () => {
    const event = staffLocationsAuditEvent(
      ctx,
      MEMBER,
      [LOC_A],
      [LOC_A, LOC_B],
    );
    expect(event).toMatchObject({
      action: 'UPDATE',
      resourceType: 'STAFF_MEMBER',
      resourceId: MEMBER,
      actor: { kind: 'user', userId: ADMIN },
      metadata: {
        reason: 'LOCATIONS_CHANGED',
        staffAccess: {
          before: { locationIds: [LOC_A] },
          after: { locationIds: [LOC_A, LOC_B] },
        },
      },
    });
    expect(sanitizeAuditMetadata(event!.metadata)).toEqual(event!.metadata);
  });

  it('null = todas las sedes en cualquiera de los dos lados', () => {
    const event = staffLocationsAuditEvent(ctx, MEMBER, null, [LOC_B]);
    expect(event?.metadata).toMatchObject({
      staffAccess: {
        before: { locationIds: null },
        after: { locationIds: [LOC_B] },
      },
    });
    expect(
      staffLocationsAuditEvent(ctx, MEMBER, [LOC_A], null)?.metadata,
    ).toMatchObject({ staffAccess: { after: { locationIds: null } } });
    expect(sanitizeAuditMetadata(event!.metadata)).toEqual(event!.metadata);
  });

  it('mismo conjunto, en cualquier orden, no deja evento', () => {
    expect(
      staffLocationsAuditEvent(ctx, MEMBER, [LOC_A, LOC_B], [LOC_B, LOC_A]),
    ).toBeNull();
    expect(staffLocationsAuditEvent(ctx, MEMBER, null, null)).toBeNull();
    expect(staffLocationsAuditEvent(ctx, MEMBER, [], [])).toBeNull();
  });
});

describe('staffPermissionsAuditEvent (DX-090)', () => {
  it('PERMISSIONS_CHANGED con el antes y el después, y sobrevive al saneado', () => {
    const event = staffPermissionsAuditEvent(
      ctx,
      MEMBER,
      [],
      [ExtraPermission.PAYMENT_REGISTER],
    );
    expect(event).toMatchObject({
      action: 'UPDATE',
      resourceType: 'STAFF_MEMBER',
      resourceId: MEMBER,
      metadata: {
        reason: 'PERMISSIONS_CHANGED',
        staffAccess: {
          before: { extraPermissions: [] },
          after: { extraPermissions: [ExtraPermission.PAYMENT_REGISTER] },
        },
      },
    });
    expect(sanitizeAuditMetadata(event!.metadata)).toMatchObject({
      staffAccess: {
        before: { extraPermissions: [] },
        after: { extraPermissions: [ExtraPermission.PAYMENT_REGISTER] },
      },
    });
  });

  it('mismo conjunto en otro orden → sin evento', () => {
    expect(
      staffPermissionsAuditEvent(
        ctx,
        MEMBER,
        [
          ExtraPermission.FINANCIAL_REPORTS_VIEW,
          ExtraPermission.PAYMENT_REGISTER,
        ],
        [
          ExtraPermission.PAYMENT_REGISTER,
          ExtraPermission.FINANCIAL_REPORTS_VIEW,
        ],
      ),
    ).toBeNull();
  });

  it('el saneado descarta un permiso fuera del catálogo', () => {
    expect(
      sanitizeAuditMetadata({
        reason: 'PERMISSIONS_CHANGED',
        staffAccess: { after: { extraPermissions: ['PAYMENT_VOID'] } },
      }),
    ).not.toHaveProperty('staffAccess');
  });
});
