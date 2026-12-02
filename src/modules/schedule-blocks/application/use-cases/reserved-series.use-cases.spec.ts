import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { ClinicRole } from '@prisma/client';
import {
  CreateReservedSeriesUseCase,
  DeleteReservedSeriesUseCase,
  GetReservedSeriesUseCase,
  UpdateReservedSeriesUseCase,
} from './reserved-series.use-cases';
import type { ScheduleBlockActor } from './schedule-blocks.use-cases';
import { InMemoryScheduleBlockRepository } from '../__fixtures__/in-memory-schedule-blocks';
import type { LocationRepository } from '../../../locations/domain/ports/location-repository.port';
import type { StaffRepository } from '../../../staff/domain/ports/staff-repository.port';
import { TenantContextService } from '../../../../shared/tenancy/tenant-context.service';

// DX-471: reservados recurrentes (casos de uso, con el repositorio en memoria).
const ADMIN: ScheduleBlockActor = { userId: 'admin', role: ClinicRole.ADMIN };
const OTHER_DENTIST: ScheduleBlockActor = {
  userId: 'otro',
  role: ClinicRole.DENTIST,
};

const locations = {
  findById: (id: string) =>
    Promise.resolve(id === 'loc1' ? { id, timeZone: 'Europe/Madrid' } : null),
} as unknown as LocationRepository;
const staff = {
  findById: (userId: string) =>
    Promise.resolve(
      userId === 'doc' ? { userId, role: ClinicRole.DENTIST } : null,
    ),
} as unknown as StaffRepository;

const SERIES = {
  providerId: 'doc',
  locationId: 'loc1',
  fromDate: '2027-03-22',
  untilDate: '2027-04-05',
  weekdays: [1, 5],
  startMinute: 15 * 60,
  endMinute: 15 * 60 + 30,
  reservedForTypeIds: ['urg'],
  releaseAtMinute: 11 * 60,
  note: null,
};

describe('reservados recurrentes (DX-471)', () => {
  let repo: InMemoryScheduleBlockRepository;
  let now: Date;
  let create: CreateReservedSeriesUseCase;
  let get: GetReservedSeriesUseCase;
  let update: UpdateReservedSeriesUseCase;
  let remove: DeleteReservedSeriesUseCase;

  beforeEach(() => {
    repo = new InMemoryScheduleBlockRepository();
    repo.timeZone = 'Europe/Madrid';
    repo.types.push(
      {
        id: 'urg',
        name: 'Consulta de urgencia',
        color: '#DC2626',
        isUrgent: true,
        active: true,
      },
      {
        id: 'off',
        name: 'Antiguo',
        color: '#000000',
        isUrgent: false,
        active: false,
      },
    );
    now = new Date('2027-03-01T08:00:00.000Z');
    const ctx = new TenantContextService();
    const clock = () => now;
    create = new CreateReservedSeriesUseCase(
      repo,
      locations,
      staff,
      ctx,
      clock,
    );
    get = new GetReservedSeriesUseCase(repo, ctx, clock);
    update = new UpdateReservedSeriesUseCase(repo, ctx, clock);
    remove = new DeleteReservedSeriesUseCase(repo, ctx, clock);
  });

  const starts = () =>
    repo.rows
      .filter((r) => r.deletedAt === null)
      .sort((a, b) => a.start.getTime() - b.start.getTime())
      .map((r) => r.start.toISOString());

  it('crea un reservado por día, en la hora de pared de Madrid (cambio de hora incluido)', async () => {
    const view = await create.execute(SERIES, ADMIN);
    expect(starts()).toEqual([
      '2027-03-22T14:00:00.000Z',
      '2027-03-26T14:00:00.000Z',
      '2027-03-29T13:00:00.000Z',
      '2027-04-02T13:00:00.000Z',
      '2027-04-05T13:00:00.000Z',
    ]);
    expect(new Set(repo.rows.map((r) => r.seriesId)).size).toBe(1);
    expect(repo.rows[0]).toMatchObject({
      kind: 'RESERVED',
      allowsBooking: false,
      reservedForTypeIds: ['urg'],
      releaseAtMinute: 660,
      locationId: 'loc1',
      providerId: 'doc',
    });
    expect(view).toMatchObject({
      seriesId: repo.rows[0].seriesId,
      id: repo.rows[0].seriesId,
      timeZone: 'Europe/Madrid',
      fromDate: '2027-03-22',
      untilDate: '2027-04-05',
      weekdays: [1, 5],
      startMinute: 900,
      endMinute: 930,
      upcoming: 5,
    });
  });

  it('no crea los días ya empezados', async () => {
    now = new Date('2027-03-26T14:10:00.000Z');
    await create.execute(SERIES, ADMIN);
    expect(starts()).toEqual([
      '2027-03-29T13:00:00.000Z',
      '2027-04-02T13:00:00.000Z',
      '2027-04-05T13:00:00.000Z',
    ]);
  });

  it('sin ningún día por delante, 400', async () => {
    now = new Date('2027-05-01T00:00:00.000Z');
    await expect(create.execute(SERIES, ADMIN)).rejects.toThrow(
      /ningún día por delante/,
    );
    await expect(
      create.execute(
        { ...SERIES, weekdays: [3], untilDate: '2027-03-23' },
        ADMIN,
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('valida como un reservado suelto: tipos, liberación, sede y permisos', async () => {
    await expect(
      create.execute({ ...SERIES, reservedForTypeIds: [] }, ADMIN),
    ).rejects.toThrow(/al menos un tipo/);
    await expect(
      create.execute({ ...SERIES, reservedForTypeIds: ['off'] }, ADMIN),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      create.execute({ ...SERIES, reservedForTypeIds: ['ajeno'] }, ADMIN),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      create.execute({ ...SERIES, releaseAtMinute: 16 * 60 }, ADMIN),
    ).rejects.toThrow(/antes del inicio/);
    await expect(
      create.execute({ ...SERIES, locationId: 'loc-ajena' }, ADMIN),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(create.execute(SERIES, OTHER_DENTIST)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(repo.rows).toHaveLength(0);
  });

  it('citas debajo de algún día: 409 hasta confirmar (no se tocan)', async () => {
    repo.appointments.push({
      id: 'a1',
      locationId: 'loc1',
      providerId: 'doc',
      start: new Date('2027-04-02T13:00:00.000Z'),
      end: new Date('2027-04-02T13:45:00.000Z'),
      status: 'CONFIRMED',
      patientFirstName: 'Ana',
      patientLastName: 'Pérez',
    });
    await expect(create.execute(SERIES, ADMIN)).rejects.toThrow(
      ConflictException,
    );
    expect(repo.rows).toHaveLength(0);
    await create.execute({ ...SERIES, confirmAffected: true }, ADMIN);
    expect(starts()).toHaveLength(5);
  });

  it('editar «desde este día» sustituye los siguientes y deja los anteriores', async () => {
    const { seriesId } = await create.execute(SERIES, ADMIN);
    now = new Date('2027-03-23T08:00:00.000Z');
    const view = await update.execute(
      seriesId,
      {
        ...SERIES,
        fromDate: '2027-03-29',
        untilDate: '2027-04-07',
        weekdays: [3],
        startMinute: 9 * 60,
        endMinute: 9 * 60 + 30,
        releaseAtMinute: null,
      },
      ADMIN,
    );
    expect(starts()).toEqual([
      '2027-03-22T14:00:00.000Z',
      '2027-03-26T14:00:00.000Z',
      // Miércoles 31/03 y 07/04 a las 09:00 de Madrid (CEST).
      '2027-03-31T07:00:00.000Z',
      '2027-04-07T07:00:00.000Z',
    ]);
    expect(view).toMatchObject({
      fromDate: '2027-03-26',
      weekdays: [3, 5],
      upcoming: 3,
    });
    await expect(get.execute(seriesId)).resolves.toMatchObject({ seriesId });
  });

  it('quitar desde un día retira solo los que no han empezado', async () => {
    const { seriesId } = await create.execute(SERIES, ADMIN);
    now = new Date('2027-03-26T14:10:00.000Z'); // en curso el del 26/03
    await expect(
      remove.execute(seriesId, '2027-03-26', ADMIN),
    ).resolves.toEqual({ retired: 3 });
    expect(starts()).toEqual([
      '2027-03-22T14:00:00.000Z',
      '2027-03-26T14:00:00.000Z',
    ]);
    await expect(
      remove.execute(seriesId, undefined, OTHER_DENTIST),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('una serie que no existe (o de otra clínica): 404', async () => {
    await expect(get.execute('nope')).rejects.toBeInstanceOf(NotFoundException);
    await expect(update.execute('nope', SERIES, ADMIN)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    await expect(
      remove.execute('nope', undefined, ADMIN),
    ).rejects.toBeInstanceOf(NotFoundException);
  });
});
