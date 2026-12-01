import { ClinicRole } from '@prisma/client';
import type { AuditableRequest } from '../../audit/presentation/audit-request-context';
import { costFor, withoutCost } from './cost-visibility';

const req = (role: ClinicRole): AuditableRequest => ({
  user: { sub: 'u', tenantId: 't', role },
  headers: {},
});

describe('coste solo para el ADMIN (DX-078)', () => {
  const report = {
    groups: [
      {
        supplierName: 'Alfa',
        estimatedTotals: [{ currency: 'USD', amount: 10 }],
        items: [{ name: 'Guantes', unitCost: 5, estimatedCost: 10, stock: 1 }],
      },
    ],
    at: new Date('2026-12-01T00:00:00Z'),
  };

  it('el ADMIN lo recibe tal cual', () => {
    expect(costFor(req(ClinicRole.ADMIN), report)).toBe(report);
  });

  it.each([ClinicRole.ASSISTANT, ClinicRole.RECEPTION, ClinicRole.DENTIST])(
    '%s lo recibe sin ninguna clave de coste (anidadas incluidas)',
    (role) => {
      const out = costFor(req(role), report);
      expect(JSON.stringify(out)).not.toMatch(
        /unitCost|estimatedCost|estimatedTotals/,
      );
      expect(out.groups[0].items[0]).toEqual({ name: 'Guantes', stock: 1 });
      expect(out.at).toBeInstanceOf(Date);
    },
  );

  it('withoutCost no toca valores primitivos ni null', () => {
    expect(withoutCost(null)).toBeNull();
    expect(withoutCost(3)).toBe(3);
  });
});
