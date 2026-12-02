import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { ClinicRole } from '@prisma/client';
import { InMemoryChairRepository } from '../__fixtures__/in-memory-chairs';
import {
  CountChairUpcomingAppointmentsUseCase,
  CreateChairUseCase,
  ListChairsUseCase,
  ReorderChairsUseCase,
  SetChairActiveUseCase,
  UpdateChairUseCase,
} from './chairs.use-cases';
import type { LocationRepository } from '../../../locations/domain/ports/location-repository.port';
import type { StaffRepository } from '../../../staff/domain/ports/staff-repository.port';
import type { StaffMember } from '../../../staff/domain/entities/staff-member.entity';
import { TenantContextService } from '../../../../shared/tenancy/tenant-context.service';
import type { AuditRequestContext } from '../../../audit/domain/audit-request-context';

/** Quién escribe (DX-512: el repositorio deja el evento con este contexto). */
const ADMIN: AuditRequestContext = {
  tenantId: 't1',
  locationId: null,
  actor: { userId: 'admin', role: ClinicRole.ADMIN },
  requestId: null,
  ip: null,
  userAgent: null,
};

function makeLocations(known = ['norte', 'sur']): LocationRepository {
  return {
    findById: (id: string) =>
      Promise.resolve(
        known.includes(id) ? { id, timeZone: 'America/Caracas' } : null,
      ),
  } as unknown as LocationRepository;
}

const MEMBERS: Record<string, Partial<StaffMember>> = {
  dra: { role: ClinicRole.DENTIST, locationIds: null },
  // Restringida a la sede Sur (DX-089).
  drSur: { role: ClinicRole.DENTIST, locationIds: ['sur'] },
  rec: { role: ClinicRole.RECEPTION, locationIds: null },
};

function makeStaff(): StaffRepository {
  return {
    findById: (userId: string) =>
      Promise.resolve(MEMBERS[userId] ? { userId, ...MEMBERS[userId] } : null),
  } as unknown as StaffRepository;
}

/** Contexto con sedes permitidas (DX-089): `null` = todas. */
function context(allowed: string[] | null = null): TenantContextService {
  const ctx = new TenantContextService();
  jest
    .spyOn(ctx, 'assertLocationAllowed')
    .mockImplementation((locationId: string) => {
      if (allowed && !allowed.includes(locationId)) {
        throw new ForbiddenException('Sede no permitida');
      }
    });
  return ctx;
}

describe('sillones (DX-211)', () => {
  let repo: InMemoryChairRepository;
  let ctx: TenantContextService;
  let create: CreateChairUseCase;
  let update: UpdateChairUseCase;
  let setActive: SetChairActiveUseCase;
  let reorder: ReorderChairsUseCase;
  let list: ListChairsUseCase;

  function build(allowed: string[] | null = null): void {
    repo = new InMemoryChairRepository();
    ctx = context(allowed);
    const locations = makeLocations();
    const staff = makeStaff();
    create = new CreateChairUseCase(repo, locations, staff, ctx);
    update = new UpdateChairUseCase(repo, staff, ctx);
    setActive = new SetChairActiveUseCase(repo, ctx);
    reorder = new ReorderChairsUseCase(repo, locations, ctx);
    list = new ListChairsUseCase(repo, locations, ctx);
  }

  beforeEach(() => build());

  describe('citas futuras (DX-111)', () => {
    it('cuenta las del sillón y da 404 si no existe', async () => {
      const chair = await create.execute(
        { locationId: 'norte', name: 'Sillón 1' },
        ADMIN,
      );
      repo.upcoming.set(chair.id, 7);
      const count = new CountChairUpcomingAppointmentsUseCase(repo, ctx);
      await expect(count.execute(chair.id)).resolves.toEqual({ count: 7 });
      await expect(count.execute('no-existe')).rejects.toThrow(
        'Sillón no encontrado',
      );
    });

    it('un sillón de una sede no permitida → 403', async () => {
      const chair = await create.execute(
        { locationId: 'norte', name: 'Sillón 1' },
        ADMIN,
      );
      build(['sur']);
      const count = new CountChairUpcomingAppointmentsUseCase(repo, ctx);
      repo.rows.push(chair);
      await expect(count.execute(chair.id)).rejects.toMatchObject({
        status: 403,
      });
    });
  });

  describe('crear', () => {
    it('crea el sillón en la sede, recortado, al final del orden', async () => {
      await create.execute({ locationId: 'norte', name: 'Sillón 1' }, ADMIN);
      const second = await create.execute(
        { locationId: 'norte', name: '  Sillón 2 ' },
        ADMIN,
      );
      expect(second).toMatchObject({
        locationId: 'norte',
        name: 'Sillón 2',
        sortOrder: 1,
        active: true,
        defaultProviderId: null,
      });
    });

    it('los sillones de la sede Norte no salen en la Sur', async () => {
      await create.execute({ locationId: 'norte', name: 'Sillón 1' }, ADMIN);
      await expect(
        list.execute({ locationId: 'sur', includeInactive: true }),
      ).resolves.toEqual([]);
    });

    it('un nombre repetido en la misma sede (sin distinguir mayúsculas) es 409', async () => {
      await create.execute({ locationId: 'norte', name: 'Sillón 1' }, ADMIN);
      await expect(
        create.execute({ locationId: 'norte', name: 'sillón 1' }, ADMIN),
      ).rejects.toThrow(
        new ConflictException(
          'Ya existe un sillón con ese nombre en esta sede.',
        ),
      );
      // En otra sede, el mismo nombre vale.
      await expect(
        create.execute({ locationId: 'sur', name: 'Sillón 1' }, ADMIN),
      ).resolves.toMatchObject({ locationId: 'sur' });
    });

    it('el nombre de un sillón desactivado tampoco se repite (se reactiva)', async () => {
      const chair = await create.execute(
        { locationId: 'norte', name: 'Sillón 1' },
        ADMIN,
      );
      await setActive.execute(chair.id, false, ADMIN);
      await expect(
        create.execute({ locationId: 'norte', name: 'Sillón 1' }, ADMIN),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it('nombre vacío o de más de 40: 400', async () => {
      await expect(
        create.execute({ locationId: 'norte', name: ' ' }, ADMIN),
      ).rejects.toBeInstanceOf(BadRequestException);
      await expect(
        create.execute({ locationId: 'norte', name: 'x'.repeat(41) }, ADMIN),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('sede inexistente o de otra clínica: 404; no permitida al usuario: 403', async () => {
      await expect(
        create.execute({ locationId: 'ajena', name: 'Sillón 1' }, ADMIN),
      ).rejects.toThrow(new NotFoundException('Sede no encontrada'));
      build(['sur']);
      await expect(
        create.execute({ locationId: 'norte', name: 'Sillón 1' }, ADMIN),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('el profesional por defecto es un miembro que atiende en la sede', async () => {
      await expect(
        create.execute(
          { locationId: 'norte', name: 'Sillón 1', defaultProviderId: 'dra' },
          ADMIN,
        ),
      ).resolves.toMatchObject({ defaultProviderId: 'dra' });
      await expect(
        create.execute(
          { locationId: 'norte', name: 'Sillón 2', defaultProviderId: 'nadie' },
          ADMIN,
        ),
      ).rejects.toThrow(new NotFoundException('Profesional no encontrado'));
      await expect(
        create.execute(
          { locationId: 'norte', name: 'Sillón 3', defaultProviderId: 'rec' },
          ADMIN,
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
      await expect(
        create.execute(
          { locationId: 'norte', name: 'Sillón 4', defaultProviderId: 'drSur' },
          ADMIN,
        ),
      ).rejects.toThrow(
        new BadRequestException('Algún profesional no atiende en esta sede.'),
      );
    });
  });

  describe('editar', () => {
    it('renombra, cambia el orden y quita el profesional por defecto', async () => {
      const chair = await create.execute(
        { locationId: 'norte', name: 'Sillón 1', defaultProviderId: 'dra' },
        ADMIN,
      );
      await expect(
        update.execute(
          chair.id,
          { name: 'Gabinete A', sortOrder: 5, defaultProviderId: null },
          ADMIN,
        ),
      ).resolves.toMatchObject({
        name: 'Gabinete A',
        sortOrder: 5,
        defaultProviderId: null,
      });
    });

    it('reenviar el mismo profesional por defecto no lo vuelve a validar (aunque ya no esté disponible)', async () => {
      const chair = repo.seed({
        locationId: 'norte',
        defaultProviderId: 'nadie',
      });
      await expect(
        update.execute(
          chair.id,
          { name: 'Gabinete B', defaultProviderId: 'nadie' },
          ADMIN,
        ),
      ).resolves.toMatchObject({
        name: 'Gabinete B',
        defaultProviderId: 'nadie',
      });
    });

    it('renombrar al nombre de otro sillón de la sede es 409; a su propio nombre, no', async () => {
      const one = await create.execute(
        { locationId: 'norte', name: 'Sillón 1' },
        ADMIN,
      );
      await create.execute({ locationId: 'norte', name: 'Sillón 2' }, ADMIN);
      await expect(
        update.execute(one.id, { name: 'SILLÓN 2' }, ADMIN),
      ).rejects.toBeInstanceOf(ConflictException);
      await expect(
        update.execute(one.id, { name: 'sillón 1' }, ADMIN),
      ).resolves.toMatchObject({ name: 'sillón 1' });
    });

    it('un sillón de otra clínica es 404 y uno de una sede no permitida, 403', async () => {
      await expect(
        update.execute('no-existe', { name: 'X' }, ADMIN),
      ).rejects.toThrow(new NotFoundException('Sillón no encontrado'));
      const chair = repo.seed({ locationId: 'norte' });
      build(['sur']);
      repo.rows.push({ ...chair });
      await expect(
        update.execute(chair.id, { name: 'X' }, ADMIN),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });
  });

  describe('desactivar y reactivar', () => {
    it('desactivar no borra: sale de la lista de activos y sigue con includeInactive', async () => {
      const chair = await create.execute(
        { locationId: 'norte', name: 'Sillón 1' },
        ADMIN,
      );
      await expect(
        setActive.execute(chair.id, false, ADMIN),
      ).resolves.toMatchObject({ active: false });
      await expect(
        list.execute({ locationId: 'norte', includeInactive: false }),
      ).resolves.toEqual([]);
      await expect(
        list.execute({ locationId: 'norte', includeInactive: true }),
      ).resolves.toEqual([expect.objectContaining({ id: chair.id })]);
      await expect(
        setActive.execute(chair.id, true, ADMIN),
      ).resolves.toMatchObject({ active: true });
    });

    it('DX-512: cada escritura lleva su código de evento al repositorio', async () => {
      const chair = await create.execute(
        { locationId: 'norte', name: 'Sillón 1' },
        ADMIN,
      );
      await update.execute(chair.id, { name: 'Sillón A' }, ADMIN);
      await setActive.execute(chair.id, false, ADMIN);
      await setActive.execute(chair.id, true, ADMIN);
      expect(repo.updateReasons).toEqual([
        'CHAIR_UPDATED',
        'CHAIR_DEACTIVATED',
        'CHAIR_REACTIVATED',
      ]);
    });
  });

  describe('ordenar', () => {
    it('fija el orden con todos los sillones de la sede', async () => {
      const a = await create.execute({ locationId: 'norte', name: 'A' }, ADMIN);
      const b = await create.execute({ locationId: 'norte', name: 'B' }, ADMIN);
      const sorted = await reorder.execute(
        { locationId: 'norte', chairIds: [b.id, a.id] },
        ADMIN,
      );
      expect(sorted.map((c) => c.id)).toEqual([b.id, a.id]);
    });

    it('faltan, sobran, se repiten o son de otra sede: 400', async () => {
      const a = await create.execute({ locationId: 'norte', name: 'A' }, ADMIN);
      const b = await create.execute({ locationId: 'norte', name: 'B' }, ADMIN);
      const sur = await create.execute({ locationId: 'sur', name: 'S' }, ADMIN);
      for (const chairIds of [[a.id], [a.id, a.id], [a.id, b.id, sur.id]]) {
        await expect(
          reorder.execute({ locationId: 'norte', chairIds }, ADMIN),
        ).rejects.toThrow(
          new BadRequestException(
            'Envía todos los sillones de la sede, cada uno una vez',
          ),
        );
      }
    });
  });
});
