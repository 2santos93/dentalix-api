import { BadRequestException, ForbiddenException } from '@nestjs/common';
import type { AllowedLocations } from '../../../../shared/tenancy/location-access';
import type { RedoSums } from '../../domain/redos';
import { GetRedosUseCase } from './get-redos.use-case';

const OCTOBER = { from: '2026-10-01', to: '2026-10-31' };
const LOCATIONS = [
  { id: 'a', name: 'Sede A', isActive: true },
  { id: 'b', name: 'Sede B', isActive: true },
];

function setup(sums: RedoSums[] = []) {
  const aggregate = jest.fn().mockResolvedValue(sums);
  const useCase = new GetRedosUseCase(
    { aggregate },
    {
      listLocations: (allowed: AllowedLocations) =>
        Promise.resolve(
          LOCATIONS.filter((l) => allowed === 'ALL' || allowed.includes(l.id)),
        ),
      locationInClinic: (id) =>
        Promise.resolve(LOCATIONS.some((l) => l.id === id)),
      listProfessionals: () =>
        Promise.resolve([{ userId: 'ana', fullName: 'Dra. Ana' }]),
    },
  );
  return { useCase, aggregate };
}

describe('GetRedosUseCase (DX-217)', () => {
  it('sin filtros: todas las sedes permitidas y todo el equipo', async () => {
    const { useCase, aggregate } = setup();
    const r = await useCase.execute({ ...OCTOBER, allowedLocationIds: 'ALL' });
    expect(aggregate).toHaveBeenCalledWith(OCTOBER, {
      locationIds: ['a', 'b'],
    });
    expect(r.filters).toEqual({
      locationId: null,
      locationName: null,
      professionalId: null,
      professionalName: null,
    });
    expect(r.total.done).toBe(0);
  });

  it('por sede y profesional, con sus nombres', async () => {
    const { useCase, aggregate } = setup();
    const r = await useCase.execute({
      ...OCTOBER,
      locationId: 'b',
      professionalId: 'ana',
      allowedLocationIds: 'ALL',
    });
    expect(aggregate).toHaveBeenCalledWith(OCTOBER, {
      locationIds: ['b'],
      professionalId: 'ana',
    });
    expect(r.filters).toMatchObject({
      locationName: 'Sede B',
      professionalName: 'Dra. Ana',
    });
  });

  it('sede ajena o no permitida: el mismo 403, sin consultar', async () => {
    const { useCase, aggregate } = setup();
    for (const [locationId, allowedLocationIds] of [
      ['x', 'ALL'],
      ['b', ['a']],
    ] as [string, AllowedLocations][]) {
      await expect(
        useCase.execute({ ...OCTOBER, locationId, allowedLocationIds }),
      ).rejects.toThrow(ForbiddenException);
    }
    expect(aggregate).not.toHaveBeenCalled();
  });

  it.each([
    ['días imposibles', '2026-02-30', '2026-03-01'],
    ['al revés', '2026-03-02', '2026-03-01'],
    ['más de 24 meses', '2024-01-01', '2026-10-31'],
  ])('período inválido (%s): 400', async (_label, from, to) => {
    await expect(
      setup().useCase.execute({ from, to, allowedLocationIds: 'ALL' }),
    ).rejects.toThrow(BadRequestException);
  });
});
