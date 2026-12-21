import { randomUUID } from 'node:crypto';
import {
  AppointmentStatus,
  ClinicRole,
  Prisma,
  PrismaClient,
} from '@prisma/client';
import { PrismaService } from '../src/shared/prisma/prisma.service';
import { TenantContextService } from '../src/shared/tenancy/tenant-context.service';
import { PrismaFamilyBlockRepository } from '../src/modules/appointments/infrastructure/repositories/prisma-family-block.repository';
import {
  FamilyBlockFullError,
  FamilyBlockStaleError,
  type CreateFamilyBlockInput,
  type FamilyBlockSlotInput,
} from '../src/modules/appointments/domain/ports/family-block-repository.port';
import { SeriesSlotWriteError } from '../src/modules/appointments/domain/ports/appointment-series-repository.port';
import { overlapExclusionScope } from '../src/modules/appointments/application/appointment-overlap-error';
import {
  REGIONAL_CARACAS_FIXTURE,
  locationData,
} from './support/location-fixtures';
import { purgeTenantsBySubdomain } from './support/tenant-purge';

// DX-563, capa BD del bloque familiar por la MISMA ruta que la app
// (runWithTenant, rol dentalix_app, RLS FORCE): el grupo familiar, su próxima
// cita y su recall vencido; todas las citas o ninguna; el anti-solape como
// árbitro entre dos altas a la vez; y la cita de partida.

const raw = new PrismaClient<Prisma.PrismaClientOptions>({
  datasources: { db: { url: process.env.DIRECT_URL } },
});

const SUBDOMAINS = ['dx563-int-a', 'dx563-int-b'];
const DAY_MS = 86_400_000;
// Las 10:00 de Caracas dentro de unas 9 semanas; cada caso usa su propio día.
const base = (() => {
  const d = new Date(Date.now() + 60 * DAY_MS);
  d.setUTCHours(14, 0, 0, 0);
  return d.getTime();
})();
const at = (day: number, minutes = 0) =>
  new Date(base + day * DAY_MS + minutes * 60_000);

interface Clinic {
  tenantId: string;
  locationId: string;
  otherLocationId: string;
  mother: string;
  son: string;
  daughter: string;
  stranger: string;
  userId: string;
  secondProviderId: string;
  chairId: string;
  typeId: string;
}

describe('DX-563 · bloque familiar en la BD (int)', () => {
  const tenantContext = new TenantContextService();
  const prisma = new PrismaService(tenantContext);
  const repo = new PrismaFamilyBlockRepository(prisma, tenantContext);
  let a: Clinic;
  let b: Clinic;

  async function seedClinic(subdomain: string): Promise<Clinic> {
    const { id: tenantId } = await raw.tenant.create({
      data: { name: subdomain, subdomain },
    });
    const location = (name: string) =>
      raw.location.create({
        data: locationData(REGIONAL_CARACAS_FIXTURE, { tenantId, name }),
      });
    const main = await location('Chacao');
    const second = await location('Altamira');
    const patient = async (firstName: string) =>
      (
        await raw.patient.create({
          data: {
            tenantId,
            firstName,
            lastName: 'Rojas',
            docNumber: `${subdomain}-${firstName}`,
          },
        })
      ).id;
    const user = async (role: ClinicRole, fullName: string) => {
      const created = await raw.user.create({
        data: {
          email: `${subdomain}-${randomUUID()}@example.com`,
          passwordHash: 'x',
          fullName,
        },
      });
      await raw.clinicMembership.create({
        data: { tenantId, userId: created.id, role },
      });
      return created.id;
    };
    const mother = await patient('Marta');
    const son = await patient('Diego');
    const daughter = await patient('Elena');
    const stranger = await patient('Pedro');
    await raw.patientResponsibleParty.createMany({
      data: [son, daughter].map((patientId) => ({
        tenantId,
        patientId,
        responsiblePatientId: mother,
        relationship: 'MOTHER' as const,
      })),
    });
    const type = await raw.appointmentType.create({
      data: {
        tenantId,
        name: 'Control',
        durationMinutes: 30,
        color: '#0F766E',
      },
    });
    const chair = await raw.chair.create({
      data: { tenantId, locationId: main.id, name: 'Sillón 1' },
    });
    return {
      tenantId,
      locationId: main.id,
      otherLocationId: second.id,
      mother,
      son,
      daughter,
      stranger,
      userId: await user(ClinicRole.ADMIN, 'Dra. Rosa Pérez'),
      secondProviderId: await user(ClinicRole.DENTIST, 'Dr. Jesús Rivas'),
      chairId: chair.id,
      typeId: type.id,
    };
  }

  const asClinic = <T>(c: Clinic, fn: () => Promise<T>) =>
    tenantContext.run(c.tenantId, c.locationId, fn);

  const slot = (
    c: Clinic,
    patientId: string,
    start: Date,
    over: Partial<FamilyBlockSlotInput> = {},
  ): FamilyBlockSlotInput => ({
    patientId,
    providerId: c.userId,
    chairId: null,
    appointmentTypeId: c.typeId,
    reason: null,
    start,
    end: new Date(start.getTime() + 30 * 60_000),
    ...over,
  });

  const input = (
    c: Clinic,
    slots: FamilyBlockSlotInput[],
    anchor: CreateFamilyBlockInput['anchor'] = null,
  ): CreateFamilyBlockInput => ({
    locationId: c.locationId,
    slots,
    anchor,
    createdById: c.userId,
    actorRole: ClinicRole.ADMIN,
    audit: {
      tenantId: c.tenantId,
      locationId: c.locationId,
      actor: { userId: c.userId, role: ClinicRole.ADMIN },
      requestId: 'req-dx563',
      ip: null,
      userAgent: null,
    },
  });

  const create = (c: Clinic, i: CreateFamilyBlockInput) =>
    asClinic(c, () => repo.create(i));

  const single = (
    c: Clinic,
    patientId: string,
    start: Date,
    over: Partial<Prisma.AppointmentUncheckedCreateInput> = {},
  ) =>
    raw.appointment.create({
      data: {
        tenantId: c.tenantId,
        locationId: c.locationId,
        patientId,
        providerId: c.userId,
        start,
        end: new Date(start.getTime() + 30 * 60_000),
        createdById: c.userId,
        ...over,
      },
    });

  const liveOn = (c: Clinic, day: number) =>
    raw.appointment.count({
      where: {
        tenantId: c.tenantId,
        start: { gte: at(day, -600), lt: at(day, 600) },
      },
    });

  beforeAll(async () => {
    await prisma.onModuleInit();
    await purgeTenantsBySubdomain(raw, SUBDOMAINS);
    a = await seedClinic(SUBDOMAINS[0]);
    b = await seedClinic(SUBDOMAINS[1]);
  });

  afterAll(async () => {
    await purgeTenantsBySubdomain(raw, SUBDOMAINS);
    await prisma.$disconnect();
    await raw.$disconnect();
  });

  describe('grupo familiar', () => {
    const names = async (c: Clinic, id: string) =>
      (await asClinic(c, () => repo.members(id, new Date()))).map(
        (m) => m.firstName,
      );

    it('la madre ve a sus hijos; un hijo, a la madre y a su hermana; nadie a un ajeno', async () => {
      expect(await names(a, a.mother)).toEqual(['Diego', 'Elena']);
      expect(await names(a, a.son)).toEqual(['Elena', 'Marta']);
      expect(await names(a, a.stranger)).toEqual([]);
      const among = await asClinic(a, () =>
        repo.relativesAmong(a.son, [a.mother, a.stranger, b.mother]),
      );
      expect([...among]).toEqual([a.mother]);
    });

    it('otra clínica no ve el grupo, y un enlace retirado o un archivado no cuentan', async () => {
      expect(await names(b, a.mother)).toEqual([]);
      await raw.patientResponsibleParty.updateMany({
        where: { patientId: b.son },
        data: { deletedAt: new Date() },
      });
      expect(await names(b, b.mother)).toEqual(['Elena']);
      await raw.patient.update({
        where: { id: b.daughter },
        data: { deletedAt: new Date() },
      });
      expect(await names(b, b.mother)).toEqual([]);
      await raw.patientResponsibleParty.updateMany({
        where: { patientId: b.son },
        data: { deletedAt: null },
      });
      await raw.patient.update({
        where: { id: b.daughter },
        data: { deletedAt: null },
      });
    });

    it('próxima cita, o recall vencido solo si no tiene cita futura', async () => {
      const type = await raw.recallType.create({
        data: {
          tenantId: a.tenantId,
          name: 'Limpieza',
          defaultIntervalMonths: 6,
          appointmentTypeId: a.typeId,
        },
      });
      for (const patientId of [a.son, a.daughter]) {
        await raw.patientRecall.create({
          data: {
            tenantId: a.tenantId,
            patientId,
            recallTypeId: type.id,
            intervalMonths: 6,
            lastDoneAt: new Date('2025-01-15'),
            locationId: a.locationId,
            createdById: a.userId,
            updatedById: a.userId,
          },
        });
      }
      const visit = await single(a, a.son, at(0));
      const [son, daughter] = await asClinic(a, () =>
        repo.members(a.mother, new Date()),
      );
      expect(son).toMatchObject({
        patientId: a.son,
        nextAppointment: {
          appointmentId: visit.id,
          start: at(0),
          locationName: 'Chacao',
          timeZone: 'America/Caracas',
          familyBlockId: null,
        },
        overdueRecall: null,
      });
      expect(daughter).toMatchObject({
        nextAppointment: null,
        overdueRecall: {
          recallTypeName: 'Limpieza',
          dueAt: '2025-07-15',
          appointmentTypeId: a.typeId,
        },
      });
      // DX-089: la cita de una sede que el usuario no ve no sale, pero tampoco
      // se propone un control que ya está agendado.
      const [hidden] = await tenantContext.run(
        a.tenantId,
        a.otherLocationId,
        () => repo.members(a.mother, new Date()),
        [a.otherLocationId],
      );
      expect(hidden).toMatchObject({
        patientId: a.son,
        nextAppointment: null,
        overdueRecall: null,
      });
    });
  });

  describe('alta', () => {
    it('crea las citas con el mismo familyBlockId, en orden, y un evento por cita', async () => {
      const result = await create(
        a,
        input(a, [
          slot(a, a.mother, at(1), { chairId: a.chairId }),
          slot(a, a.son, at(1, 30), { chairId: a.chairId }),
        ]),
      );
      expect(result.appointments.map((x) => x.patientId)).toEqual([
        a.mother,
        a.son,
      ]);
      expect(result.appointments.map((x) => x.familyBlockId)).toEqual([
        result.familyBlockId,
        result.familyBlockId,
      ]);
      const events = await raw.auditEvent.findMany({
        where: {
          tenantId: a.tenantId,
          resourceId: { in: result.appointments.map((x) => x.id) },
        },
      });
      expect(events).toHaveLength(2);
      expect(events.map((e) => e.patientId).sort()).toEqual(
        [a.mother, a.son].sort(),
      );
      for (const event of events) {
        expect(event.metadata).toEqual({
          reason: 'APPOINTMENT_FAMILY_BLOCK_CREATED',
          familyBlock: { familyBlockId: result.familyBlockId, appointments: 2 },
        });
      }
    });

    it('si la segunda choca, no queda ninguna', async () => {
      await single(a, a.stranger, at(2, 30));
      const events = await raw.auditEvent.count({
        where: { tenantId: a.tenantId },
      });
      const error: unknown = await create(
        a,
        input(a, [slot(a, a.mother, at(2)), slot(a, a.son, at(2, 30))]),
      ).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(SeriesSlotWriteError);
      expect((error as SeriesSlotWriteError).at).toEqual({ position: 1 });
      expect(overlapExclusionScope((error as SeriesSlotWriteError).cause)).toBe(
        'provider',
      );
      expect(await liveOn(a, 2)).toBe(1);
      expect(
        await raw.auditEvent.count({ where: { tenantId: a.tenantId } }),
      ).toBe(events);
    });

    it('dos citas del bloque que se pisan entre sí: la BD tampoco las deja', async () => {
      await expect(
        create(
          a,
          input(a, [slot(a, a.mother, at(3)), slot(a, a.son, at(3, 15))]),
        ),
      ).rejects.toBeInstanceOf(SeriesSlotWriteError);
      expect(await liveOn(a, 3)).toBe(0);
    });

    it('dos altas a la vez sobre el mismo hueco, con los profesionales cruzados: una entera y la otra nada', async () => {
      const both = (first: string, second: string) =>
        input(a, [
          slot(a, a.mother, at(4), { providerId: first }),
          slot(a, a.son, at(4), { providerId: second }),
        ]);
      const settled = await Promise.allSettled([
        create(a, both(a.userId, a.secondProviderId)),
        create(a, both(a.secondProviderId, a.userId)),
      ]);
      expect(settled.map((s) => s.status).sort()).toEqual([
        'fulfilled',
        'rejected',
      ]);
      expect(await liveOn(a, 4)).toBe(2);
    });
  });

  describe('cita de partida', () => {
    const anchorOf = (x: {
      id: string;
      start: Date;
      status: AppointmentStatus;
    }) => ({ id: x.id, start: x.start, status: x.status });

    it('entra en el bloque; la siguiente ampliación reutiliza su familyBlockId', async () => {
      const visit = await single(a, a.mother, at(5));
      const first = await create(
        a,
        input(a, [slot(a, a.son, at(5, 30))], anchorOf(visit)),
      );
      const second = await create(
        a,
        input(a, [slot(a, a.daughter, at(5, 60))], anchorOf(visit)),
      );
      expect(second.familyBlockId).toBe(first.familyBlockId);
      expect(
        await raw.appointment.count({
          where: { familyBlockId: first.familyBlockId },
        }),
      ).toBe(3);
      const joined = await raw.auditEvent.findMany({
        where: {
          resourceId: visit.id,
          metadata: {
            path: ['reason'],
            equals: 'APPOINTMENT_FAMILY_BLOCK_JOINED',
          },
        },
      });
      expect(joined).toHaveLength(1);
    });

    it('si cambió desde que se leyó, no se escribe nada', async () => {
      const visit = await single(a, a.mother, at(6));
      await raw.appointment.update({
        where: { id: visit.id },
        data: { status: AppointmentStatus.CANCELLED },
      });
      await expect(
        create(a, input(a, [slot(a, a.son, at(6, 30))], anchorOf(visit))),
      ).rejects.toBeInstanceOf(FamilyBlockStaleError);
      expect(await liveOn(a, 6)).toBe(1);
    });

    it('no pasa de 6 citas vivas; una cancelada deja sitio', async () => {
      const familyBlockId = randomUUID();
      const visit = await single(a, a.mother, at(7), { familyBlockId });
      const rest = [];
      for (let i = 1; i < 6; i++) {
        rest.push(
          await single(a, a.stranger, at(7, i * 30), { familyBlockId }),
        );
      }
      const more = input(a, [slot(a, a.son, at(7, 240))], anchorOf(visit));
      await expect(create(a, more)).rejects.toBeInstanceOf(
        FamilyBlockFullError,
      );
      await raw.appointment.update({
        where: { id: rest[0].id },
        data: { status: AppointmentStatus.CANCELLED },
      });
      expect((await create(a, more)).familyBlockId).toBe(familyBlockId);
    });
  });
});
