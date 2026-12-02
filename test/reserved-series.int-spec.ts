import { randomUUID } from 'node:crypto';
import { Prisma, PrismaClient } from '@prisma/client';
import { PrismaService } from '../src/shared/prisma/prisma.service';
import { TenantContextService } from '../src/shared/tenancy/tenant-context.service';
import { PrismaScheduleBlockRepository } from '../src/modules/schedule-blocks/infrastructure/repositories/prisma-schedule-block.repository';
import { AffectedAppointmentsRaceError } from '../src/modules/schedule-blocks/domain/schedule-block-rules';
import { purgeTenantsBySubdomain } from './support/tenant-purge';
import {
  REGIONAL_CARACAS_FIXTURE,
  locationData,
} from './support/location-fixtures';

// DX-471, capa DB: las filas de una serie de reservados (schedule_blocks con
// "seriesId") van por la MISMA ruta que la app (runWithTenant, dentalix_app,
// RLS FORCE): otra clínica no las ve ni las toca, se crean y se sustituyen en
// una transacción, y una cita debajo sin confirmar no deja nada a medias.
// `raw` (DIRECT_URL, owner) siembra e inspecciona.
const raw = new PrismaClient<Prisma.PrismaClientOptions>({
  datasources: { db: { url: process.env.DIRECT_URL } },
});
const tenantContext = new TenantContextService();
const prisma = new PrismaService(tenantContext);
const repo = new PrismaScheduleBlockRepository(prisma, tenantContext);

const SUBDOMAINS = ['dx471-a', 'dx471-b'];
const DOCTOR = randomUUID();
const STAFF = randomUUID();
const DAY_MS = 24 * 60 * 60 * 1000;
const day = (n: number) => new Date(Date.now() + n * DAY_MS);
const range = (n: number) => {
  const start = day(n);
  start.setUTCHours(19, 0, 0, 0);
  return { start, end: new Date(start.getTime() + 30 * 60 * 1000) };
};

interface Clinic {
  tenantId: string;
  locationId: string;
  typeId: string;
  patientId: string;
}

async function seedClinic(subdomain: string): Promise<Clinic> {
  const tenant = await raw.tenant.create({
    data: { name: subdomain, subdomain },
  });
  const location = await raw.location.create({
    data: locationData(REGIONAL_CARACAS_FIXTURE, {
      tenantId: tenant.id,
      name: 'Sede',
    }),
  });
  const type = await raw.appointmentType.create({
    data: {
      tenantId: tenant.id,
      name: 'Consulta de urgencia',
      durationMinutes: 30,
      color: '#DC2626',
      isUrgent: true,
    },
  });
  const patient = await raw.patient.create({
    data: { tenantId: tenant.id, firstName: 'Ana', lastName: subdomain },
  });
  return {
    tenantId: tenant.id,
    locationId: location.id,
    typeId: type.id,
    patientId: patient.id,
  };
}

describe('reservados recurrentes (int, DX-471)', () => {
  let a: Clinic;
  let b: Clinic;
  const inClinic = <T>(c: Clinic, fn: () => Promise<T>) =>
    tenantContext.run(c.tenantId, c.locationId, fn);

  beforeAll(async () => {
    await prisma.onModuleInit();
    await purgeTenantsBySubdomain(raw, SUBDOMAINS);
    a = await seedClinic(SUBDOMAINS[0]);
    b = await seedClinic(SUBDOMAINS[1]);
  });

  afterAll(async () => {
    await purgeTenantsBySubdomain(raw, SUBDOMAINS);
    await raw.$disconnect();
    await prisma.onModuleDestroy();
  });

  const fields = (c: Clinic) => ({
    providerId: DOCTOR,
    locationId: c.locationId,
    reservedForTypeIds: [c.typeId],
    releaseAtMinute: 11 * 60,
    note: 'Urgencias',
  });

  it('crea todas las filas con el mismo seriesId; otra clínica no las ve ni las toca', async () => {
    const rows = await inClinic(a, () =>
      repo.createSeries({
        ...fields(a),
        ranges: [range(10), range(17), range(24)],
        createdById: STAFF,
      }),
    );
    expect(rows).toHaveLength(3);
    const seriesId = rows[0].seriesId as string;
    expect(new Set(rows.map((r) => r.seriesId))).toEqual(new Set([seriesId]));
    const stored = await raw.scheduleBlock.findMany({ where: { seriesId } });
    expect(stored).toHaveLength(3);
    for (const r of stored) {
      expect(r).toMatchObject({
        tenantId: a.tenantId,
        kind: 'RESERVED',
        allowsBooking: false,
        reservedForTypeIds: [a.typeId],
        releaseAtMinute: 660,
        createdById: STAFF,
      });
    }

    // RLS FORCE: para B la serie no existe.
    await expect(inClinic(b, () => repo.listSeries(seriesId))).resolves.toEqual(
      [],
    );
    await expect(
      inClinic(b, () =>
        repo.replaceSeries(seriesId, {
          retireIds: rows.map((r) => r.id),
          ranges: [range(30)],
          reservedForTypeIds: [b.typeId],
          releaseAtMinute: null,
          note: null,
          updatedById: STAFF,
        }),
      ),
    ).resolves.toBeNull();
    await expect(
      inClinic(b, () =>
        repo.retireSeries(
          seriesId,
          rows.map((r) => r.id),
          STAFF,
        ),
      ),
    ).resolves.toBe(0);
    expect(
      await raw.scheduleBlock.count({ where: { seriesId, deletedAt: null } }),
    ).toBe(3);

    // A sustituye los dos últimos días por otro, en una transacción.
    const replaced = await inClinic(a, () =>
      repo.replaceSeries(seriesId, {
        retireIds: [rows[1].id, rows[2].id],
        ranges: [range(20)],
        reservedForTypeIds: [a.typeId],
        releaseAtMinute: null,
        note: null,
        updatedById: STAFF,
      }),
    );
    expect(replaced?.map((r) => r.start)).toEqual([
      range(10).start,
      range(20).start,
    ]);
    await expect(
      inClinic(a, () => repo.retireSeries(seriesId, [rows[0].id], STAFF)),
    ).resolves.toBe(1);
  });

  it('una cita debajo de algún día: la serie no se crea (ni a medias) sin confirmar', async () => {
    await raw.appointment.create({
      data: {
        tenantId: a.tenantId,
        locationId: a.locationId,
        patientId: a.patientId,
        providerId: DOCTOR,
        start: range(45).start,
        end: range(45).end,
      },
    });
    await expect(
      inClinic(a, () =>
        repo.countAffectedInRanges(
          { providerId: DOCTOR, locationId: a.locationId },
          [range(38), range(45)],
        ),
      ),
    ).resolves.toBe(1);
    const before = await raw.scheduleBlock.count({
      where: { tenantId: a.tenantId },
    });
    await expect(
      inClinic(a, () =>
        repo.createSeries({
          ...fields(a),
          ranges: [range(38), range(45)],
          createdById: STAFF,
          recheckAffected: true,
        }),
      ),
    ).rejects.toBeInstanceOf(AffectedAppointmentsRaceError);
    expect(
      await raw.scheduleBlock.count({ where: { tenantId: a.tenantId } }),
    ).toBe(before);
    // De otra clínica, la cita de A no cuenta.
    await expect(
      inClinic(b, () =>
        repo.countAffectedInRanges(
          { providerId: DOCTOR, locationId: b.locationId },
          [range(45)],
        ),
      ),
    ).resolves.toBe(0);
  });
});
