import { UpdateStaffUseCase } from './update-staff.use-case';
import { ClinicRole } from '@prisma/client';
import {
  BadRequestException,
  NotFoundException,
  ConflictException,
} from '@nestjs/common';
import type { StaffRepository } from '../../domain/ports/staff-repository.port';
import type { AuditRequestContext } from '../../../audit/domain/audit-request-context';

// DX-359: quién cambia el miembro; el repositorio escribe el evento en la
// misma transacción que el cambio.
const CTX: AuditRequestContext = {
  tenantId: 't1',
  locationId: null,
  actor: { userId: 'admin', role: ClinicRole.ADMIN },
  requestId: 'req-1',
  ip: null,
  userAgent: null,
};

const member = (role: ClinicRole) => ({
  userId: 'u1',
  fullName: 'Ana',
  email: 'a@a.com',
  role,
});

// La regla "siempre queda al menos un ADMIN" la garantiza el repositorio de
// forma ATÓMICA (DX-042, DB-012); el caso de uso solo traduce el resultado.
const asRepo = (repo: ReturnType<typeof makeRepo>): StaffRepository =>
  repo as unknown as StaffRepository;

const makeRepo = (over: Partial<Record<'updateById', jest.Mock>> = {}) => ({
  updateById: jest
    .fn()
    .mockImplementation(
      (_id: string, p: { displayName?: string | null; role?: ClinicRole }) =>
        Promise.resolve({
          kind: 'UPDATED',
          member: {
            ...member(p.role ?? ClinicRole.DENTIST),
            fullName: p.displayName ?? 'Ana',
            displayName: p.displayName ?? null,
            accountName: 'Ana',
          },
        }),
    ),
  ...over,
});

it('actualiza rol y nombre visible', async () => {
  const repo = makeRepo();
  const uc = new UpdateStaffUseCase(asRepo(repo));
  const r = await uc.execute(
    {
      userId: 'u1',
      role: ClinicRole.ADMIN,
      displayName: 'Ana R',
    },
    CTX,
  );
  expect(repo.updateById).toHaveBeenCalledWith(
    'u1',
    {
      role: ClinicRole.ADMIN,
      displayName: 'Ana R',
    },
    CTX,
  );
  expect(r.role).toBe(ClinicRole.ADMIN);
  expect(r.displayName).toBe('Ana R');
});

it('404 si no es miembro', async () => {
  const repo = makeRepo({
    updateById: jest.fn().mockResolvedValue({ kind: 'NOT_FOUND' }),
  });
  const uc = new UpdateStaffUseCase(asRepo(repo));
  await expect(
    uc.execute({ userId: 'x', role: ClinicRole.ADMIN }, CTX),
  ).rejects.toBeInstanceOf(NotFoundException);
});

it('409 al degradar al último ADMIN', async () => {
  const repo = makeRepo({
    updateById: jest.fn().mockResolvedValue({ kind: 'LAST_ADMIN' }),
  });
  const uc = new UpdateStaffUseCase(asRepo(repo));
  await expect(
    uc.execute({ userId: 'u1', role: ClinicRole.DENTIST }, CTX),
  ).rejects.toThrow(
    new ConflictException(
      'No puedes quitar el rol de administrador al último administrador de la clínica.',
    ),
  );
});

describe('nombre visible en la clínica (SEC-015)', () => {
  it('recorta el nombre antes de guardarlo', async () => {
    const repo = makeRepo();
    await new UpdateStaffUseCase(asRepo(repo)).execute(
      { userId: 'u1', displayName: '  Ana R  ' },
      CTX,
    );
    expect(repo.updateById).toHaveBeenCalledWith(
      'u1',
      { displayName: 'Ana R' },
      CTX,
    );
  });

  it('fullName (alias obsoleto) fija el nombre visible, nunca el de la cuenta', async () => {
    const repo = makeRepo();
    await new UpdateStaffUseCase(asRepo(repo)).execute(
      { userId: 'u1', fullName: '  NO CONTRATAR  ' },
      CTX,
    );
    // El parche del repositorio no tiene `fullName`: no puede tocar `users`.
    expect(repo.updateById).toHaveBeenCalledWith(
      'u1',
      { displayName: 'NO CONTRATAR' },
      CTX,
    );
  });

  it('null, vacío o solo espacios lo borran (vuelve al de la cuenta)', async () => {
    const repo = makeRepo();
    const uc = new UpdateStaffUseCase(asRepo(repo));
    for (const displayName of [null, '', '   ']) {
      await uc.execute({ userId: 'u1', displayName }, CTX);
      expect(repo.updateById).toHaveBeenLastCalledWith(
        'u1',
        { displayName: null },
        CTX,
      );
    }
  });

  it('sin nombre en la petición no lo toca', async () => {
    const repo = makeRepo();
    await new UpdateStaffUseCase(asRepo(repo)).execute(
      { userId: 'u1', role: ClinicRole.ASSISTANT },
      CTX,
    );
    expect(repo.updateById).toHaveBeenCalledWith(
      'u1',
      { role: ClinicRole.ASSISTANT },
      CTX,
    );
  });

  it('400 con displayName y fullName a la vez, o con 1 carácter tras recortar', async () => {
    const repo = makeRepo();
    const uc = new UpdateStaffUseCase(asRepo(repo));
    await expect(
      uc.execute({ userId: 'u1', displayName: 'Ana', fullName: 'Ana' }, CTX),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      uc.execute({ userId: 'u1', displayName: ' A ' }, CTX),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(repo.updateById).not.toHaveBeenCalled();
  });
});

describe('registro profesional (DX-013)', () => {
  it('lo recorta y lo guarda; vacío lo borra (null)', async () => {
    const repo = makeRepo();
    const uc = new UpdateStaffUseCase(asRepo(repo));
    await uc.execute({ userId: 'u1', professionalLicense: '  RM-123  ' }, CTX);
    expect(repo.updateById).toHaveBeenLastCalledWith(
      'u1',
      {
        professionalLicense: 'RM-123',
      },
      CTX,
    );
    await uc.execute({ userId: 'u1', professionalLicense: '   ' }, CTX);
    expect(repo.updateById).toHaveBeenLastCalledWith(
      'u1',
      {
        professionalLicense: null,
      },
      CTX,
    );
  });
});

describe('especialidad del miembro (DX-324)', () => {
  it('trims the specialty and clears it with blanks', async () => {
    const repo = makeRepo();
    const uc = new UpdateStaffUseCase(asRepo(repo));
    await uc.execute(
      { userId: 'u1', professionalSpecialty: '  Ortodoncia  ' },
      CTX,
    );
    expect(repo.updateById).toHaveBeenLastCalledWith(
      'u1',
      {
        professionalSpecialty: 'Ortodoncia',
      },
      CTX,
    );
    await uc.execute({ userId: 'u1', professionalSpecialty: '   ' }, CTX);
    expect(repo.updateById).toHaveBeenLastCalledWith(
      'u1',
      {
        professionalSpecialty: null,
      },
      CTX,
    );
  });
});
