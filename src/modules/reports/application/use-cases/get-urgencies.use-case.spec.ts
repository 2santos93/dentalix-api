import { BadRequestException, ForbiddenException } from '@nestjs/common';
import {
  GetUrgenciesUseCase,
  URGENCIES_INVALID_PERIOD_MESSAGE,
  URGENCIES_PERIOD_TOO_LONG_MESSAGE,
} from './get-urgencies.use-case';
import type { UrgenciesRepository } from '../../domain/ports/urgencies-repository.port';
import { PERIOD_DAY_OUT_OF_RANGE_MESSAGE } from '../../../../shared/time/civil-day';
import {
  LOCATION_NOT_ALLOWED_MESSAGE,
  type AllowedLocations,
} from '../../../../shared/tenancy/location-access';

const MAIN = '11111111-1111-4111-8111-111111111111';
const NORTE = '22222222-2222-4222-8222-222222222222';
const FOREIGN = '33333333-3333-4333-8333-333333333333';
const NOW = new Date('2026-11-10T04:00:00Z');
const OCTOBER = { from: '2026-10-01', to: '2026-10-31' };

function setup() {
  const locations = [
    { id: NORTE, name: 'Norte' },
    { id: MAIN, name: 'Principal' },
  ];
  const load = jest.fn<
    ReturnType<UrgenciesRepository['load']>,
    Parameters<UrgenciesRepository['load']>
  >((_period, ids) =>
    Promise.resolve({
      urgencies: ids.map((locationId, i) => ({
        locationId,
        walkIn: true,
        hasSignals: true,
        windowClosed: true,
        planPresented: i === 0,
        count: 2,
      })),
      signals: [{ signal: 'PAIN', count: 2 }],
      slots: [],
    }),
  );
  const repo: UrgenciesRepository = {
    listLocations: (allowed: AllowedLocations) =>
      Promise.resolve(
        locations.filter((l) => allowed === 'ALL' || allowed.includes(l.id)),
      ),
    load,
  };
  return { useCase: new GetUrgenciesUseCase(repo, () => NOW), load };
}

describe('GetUrgenciesUseCase (DX-471-bis)', () => {
  it('suma las sedes y da una fila por sede, con el reloj inyectado', async () => {
    const { useCase, load } = setup();
    const r = await useCase.execute({ ...OCTOBER, allowedLocationIds: 'ALL' });
    expect(load).toHaveBeenCalledWith(OCTOBER, [NORTE, MAIN], NOW);
    expect(r).toMatchObject({
      ...OCTOBER,
      locationId: null,
      restrictedToLocations: false,
      totals: { attended: 4, plan: { closed: 4, presented: 2, rate: 0.5 } },
      signals: [{ signal: 'PAIN', count: 2, rate: 0.5 }],
    });
    expect(
      r.byLocation.map((l) => [l.locationName, l.attended, l.plan.rate]),
    ).toEqual([
      ['Norte', 2, 1],
      ['Principal', 2, 0],
    ]);
  });

  it('un miembro restringido solo lee sus sedes', async () => {
    const { useCase, load } = setup();
    const r = await useCase.execute({
      ...OCTOBER,
      allowedLocationIds: [MAIN],
    });
    expect(load).toHaveBeenCalledWith(OCTOBER, [MAIN], NOW);
    expect(r.restrictedToLocations).toBe(true);
  });

  it.each([
    ['no permitida', NORTE, [MAIN]],
    ['de otra clínica', FOREIGN, 'ALL'],
  ] as const)('sede %s: el mismo 403', async (_name, locationId, allowed) => {
    const { useCase, load } = setup();
    const error: unknown = await useCase
      .execute({ ...OCTOBER, locationId, allowedLocationIds: allowed })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ForbiddenException);
    expect((error as Error).message).toBe(LOCATION_NOT_ALLOWED_MESSAGE);
    expect(load).not.toHaveBeenCalled();
  });

  it('sin sedes visibles, un informe vacío sin leer', async () => {
    const { useCase, load } = setup();
    const r = await useCase.execute({ ...OCTOBER, allowedLocationIds: [] });
    expect(r).toMatchObject({ totals: { attended: 0 }, byLocation: [] });
    expect(load).not.toHaveBeenCalled();
  });

  it.each([
    ['2026-10-31', '2026-10-01', URGENCIES_INVALID_PERIOD_MESSAGE],
    ['2026-02-30', '2026-03-01', URGENCIES_INVALID_PERIOD_MESSAGE],
    ['1999-12-31', '2000-01-02', PERIOD_DAY_OUT_OF_RANGE_MESSAGE],
    ['2025-01-01', '2026-01-02', URGENCIES_PERIOD_TOO_LONG_MESSAGE],
  ])('período %s – %s: 400', async (from, to, message) => {
    const { useCase } = setup();
    const error: unknown = await useCase
      .execute({ from, to, allowedLocationIds: 'ALL' })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BadRequestException);
    expect((error as Error).message).toBe(message);
  });
});
