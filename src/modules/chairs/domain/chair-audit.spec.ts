import { ClinicRole } from '@prisma/client';
import type { AuditRequestContext } from '../../audit/domain/audit-request-context';
import { sanitizeAuditMetadata } from '../../audit/domain/audit-metadata';
import {
  chairCreatedAuditEvent,
  chairOrderAuditEvent,
  chairUpdatedAuditEvent,
} from './chair-audit';
import type { Chair } from './entities/chair.entity';

const CTX: AuditRequestContext = {
  tenantId: '00000000-0000-4000-8000-000000000001',
  locationId: '00000000-0000-4000-8000-0000000000aa',
  actor: {
    userId: '00000000-0000-4000-8000-000000000002',
    role: ClinicRole.ADMIN,
  },
  requestId: 'req-1',
  ip: '10.0.0.1',
  userAgent: 'jest',
};
const NORTE = '00000000-0000-4000-8000-0000000000bb';

function chair(over: Partial<Chair> = {}): Chair {
  return {
    id: '00000000-0000-4000-8000-000000000010',
    tenantId: CTX.tenantId,
    locationId: NORTE,
    name: 'Sillón 1',
    sortOrder: 0,
    defaultProviderId: null,
    active: true,
    createdAt: new Date('2026-11-01T12:00:00Z'),
    updatedAt: new Date('2026-11-01T12:00:00Z'),
    ...over,
  };
}

describe('auditoría de sillones (DX-512)', () => {
  it('el alta lleva el después y va en la sede del sillón, no en la de la petición', () => {
    const event = chairCreatedAuditEvent(CTX, chair());
    expect(event).toMatchObject({
      action: 'CREATE',
      resourceType: 'CHAIR',
      resourceId: chair().id,
      locationId: NORTE,
      actor: { kind: 'user', userId: CTX.actor.userId },
      metadata: {
        reason: 'CHAIR_CREATED',
        configChange: {
          after: {
            name: 'Sillón 1',
            sortOrder: 0,
            defaultProviderId: null,
            active: true,
          },
        },
      },
    });
    expect(sanitizeAuditMetadata(event.metadata)).toEqual(event.metadata);
  });

  it('una edición lleva solo los campos que cambiaron, con antes y después', () => {
    const provider = '00000000-0000-4000-8000-000000000003';
    const event = chairUpdatedAuditEvent(
      CTX,
      'CHAIR_UPDATED',
      chair(),
      chair({ name: 'Sillón A', defaultProviderId: provider }),
    );
    expect(event?.metadata).toEqual({
      reason: 'CHAIR_UPDATED',
      changedFields: ['defaultProviderId', 'name'],
      configChange: {
        before: { defaultProviderId: null, name: 'Sillón 1' },
        after: { defaultProviderId: provider, name: 'Sillón A' },
      },
    });
    expect(event?.locationId).toBe(NORTE);
    expect(sanitizeAuditMetadata(event?.metadata)).toEqual(event?.metadata);
  });

  it('desactivar y reactivar dejan su código con activo antes y después', () => {
    expect(
      chairUpdatedAuditEvent(
        CTX,
        'CHAIR_DEACTIVATED',
        chair(),
        chair({ active: false }),
      )?.metadata,
    ).toEqual({
      reason: 'CHAIR_DEACTIVATED',
      changedFields: ['active'],
      configChange: { before: { active: true }, after: { active: false } },
    });
    expect(
      chairUpdatedAuditEvent(
        CTX,
        'CHAIR_REACTIVATED',
        chair({ active: false }),
        chair(),
      )?.metadata,
    ).toMatchObject({ reason: 'CHAIR_REACTIVATED', changedFields: ['active'] });
  });

  it('sin cambios no hay evento (desactivar uno ya inactivo)', () => {
    const inactive = chair({ active: false });
    expect(
      chairUpdatedAuditEvent(CTX, 'CHAIR_DEACTIVATED', inactive, inactive),
    ).toBeNull();
  });

  it('el orden lleva los nombres antes y después, sin resourceId', () => {
    const a = chair({ name: 'A' });
    const b = chair({ id: '00000000-0000-4000-8000-000000000011', name: 'B' });
    const event = chairOrderAuditEvent(CTX, NORTE, [a, b], [b, a]);
    expect(event).toMatchObject({
      resourceId: null,
      locationId: NORTE,
      metadata: {
        reason: 'CHAIR_ORDER',
        changedFields: ['order'],
        configChange: {
          before: { order: ['A', 'B'] },
          after: { order: ['B', 'A'] },
        },
      },
    });
    expect(chairOrderAuditEvent(CTX, NORTE, [a, b], [a, b])).toBeNull();
  });
});
