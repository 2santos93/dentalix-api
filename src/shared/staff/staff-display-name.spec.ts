import { Prisma } from '@prisma/client';
import {
  membershipDisplayName,
  staffDisplayName,
  staffDisplayNameSql,
  staffNameSelect,
} from './staff-display-name';

const TENANT = '11111111-1111-4111-8111-111111111111';

describe('SEC-015-bis · nombre visible del miembro en la clínica', () => {
  it('staffNameSelect filtra la membresía por la clínica, la viva primero, y trae una sola', () => {
    expect(staffNameSelect(TENANT)).toEqual({
      fullName: true,
      memberships: {
        where: { tenantId: TENANT },
        select: { displayName: true },
        orderBy: { deletedAt: { sort: 'desc', nulls: 'first' } },
        take: 1,
      },
    });
  });

  it('staffDisplayName usa el displayName de la clínica si existe', () => {
    expect(
      staffDisplayName({
        fullName: 'María Rondón',
        memberships: [{ displayName: 'Dra. María Rondón' }],
      }),
    ).toBe('Dra. María Rondón');
  });

  it('staffDisplayName cae al nombre de cuenta sin displayName o sin membresía', () => {
    expect(
      staffDisplayName({
        fullName: 'María Rondón',
        memberships: [{ displayName: null }],
      }),
    ).toBe('María Rondón');
    expect(
      staffDisplayName({ fullName: 'María Rondón', memberships: [] }),
    ).toBe('María Rondón');
  });

  it('staffDisplayName devuelve null sin usuario (relación opcional)', () => {
    expect(staffDisplayName(null)).toBeNull();
    expect(staffDisplayName(undefined)).toBeNull();
  });

  it('membershipDisplayName: displayName de la membresía o nombre de cuenta', () => {
    expect(
      membershipDisplayName({
        displayName: 'Dr. Luis Pérez',
        user: { fullName: 'Luis Pérez' },
      }),
    ).toBe('Dr. Luis Pérez');
    expect(
      membershipDisplayName({
        displayName: null,
        user: { fullName: 'Luis Pérez' },
      }),
    ).toBe('Luis Pérez');
    expect(membershipDisplayName(null)).toBeNull();
  });

  it('staffDisplayNameSql es una subconsulta escalar por (tenantId, userId) con el tenant como parámetro', () => {
    const sql = staffDisplayNameSql(
      Prisma.sql`u."id"`,
      Prisma.sql`u."fullName"`,
      TENANT,
    );
    expect(sql.sql).toContain('COALESCE((');
    expect(sql.sql).toContain('FROM clinic_memberships cm');
    expect(sql.sql).toContain('cm."userId" = u."id"');
    expect(sql.sql).toContain('LIMIT 1');
    expect(sql.sql).toContain('u."fullName")');
    expect(sql.values).toEqual([TENANT]);
  });

  it('staffDisplayNameSql acepta la columna tenantId de la fila para fragmentos constantes', () => {
    const sql = staffDisplayNameSql(
      Prisma.sql`u."id"`,
      Prisma.sql`u."fullName"`,
      Prisma.sql`a."tenantId"`,
    );
    expect(sql.sql).toContain('cm."tenantId" = a."tenantId"');
    expect(sql.values).toEqual([]);
  });
});
