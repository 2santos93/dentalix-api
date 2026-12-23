import { INestApplication } from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { App } from 'supertest/types';
import { ONLINE_BOOKING_CLOCK } from '../src/modules/online-booking/application/use-cases/public-booking.use-cases';
import {
  generateSessionToken,
  hashSessionToken,
} from '../src/modules/online-booking/domain/booking-security';
import { PrismaService } from '../src/shared/prisma/prisma.service';
import { createE2eApp } from './support/create-e2e-app';
import {
  type Clinic,
  registerClinic,
  resetDatabase,
} from './support/e2e-fixtures';
import {
  seedDefaultRecallTypes,
  type DefaultRecallTypes,
} from './support/recall-types';
import { purgeTenantsAndMembersBySubdomain } from './support/tenant-purge';

// DX-391 (B) · el enlace de autorreserva del aviso de recall, contra Postgres
// real y por HTTP: abre la reserva sin código, solo para su sede y su tipo de
// cita, se gasta al reservar (una vez, también con dos a la vez) y cierra el
// ciclo del recall. Todo lo que no vale responde lo mismo.
process.env.RATE_LIMIT_ONLINE_BOOKING_WRITE_LIMIT = '10000';
process.env.RATE_LIMIT_ONLINE_BOOKING_LIMIT = '10000';

const raw = new PrismaClient<Prisma.PrismaClientOptions>({
  datasources: { db: { url: process.env.DIRECT_URL } },
});

const DAY_MS = 24 * 60 * 60 * 1000;
function tuesday(): string {
  const d = new Date(Date.now() + 10 * DAY_MS);
  while (d.getUTCDay() !== 2) d.setTime(d.getTime() + DAY_MS);
  return d.toISOString().slice(0, 10);
}
const DAY = tuesday();

interface Opened {
  sessionToken: string;
  locationId: string;
  appointmentTypeId: string;
}
interface Seeded {
  token: string;
  linkId: string;
  patientId: string;
  recallId: string;
}

describe('DX-391 · enlace de autorreserva del recall (int)', () => {
  let app: INestApplication<App>;
  let a: Clinic;
  let b: Clinic;
  let location: string;
  let cleaning: string;
  let other: string;
  let types: DefaultRecallTypes;
  let skewMs = 0;
  let n = 0;

  const post = (path: string, host = a.host) =>
    request(app.getHttpServer())
      .post(`/api/v1/public/booking${path}`)
      .set('X-Tenant-Host', host);
  const open = (token: string, host = a.host) =>
    post('/recall-link', host).send({ token });
  const opened = async (token: string) =>
    (await open(token).expect(200)).body as Opened;

  async function formToken(): Promise<string> {
    const res = await request(app.getHttpServer())
      .get('/api/v1/public/booking')
      .set('X-Tenant-Host', a.host)
      .expect(200);
    skewMs += 5000;
    return (res.body as { formToken: string }).formToken;
  }

  const slotsFor = (session: string, typeId = cleaning) =>
    request(app.getHttpServer())
      .get('/api/v1/public/booking/slots')
      .query({
        locationId: location,
        appointmentTypeId: typeId,
        patientKind: 'EXISTING',
        from: DAY,
        days: '1',
      })
      .set('X-Tenant-Host', a.host)
      .set('X-Booking-Session', session);
  const starts = async (session: string) =>
    (
      (await slotsFor(session).expect(200)).body as {
        slots: { start: string }[];
      }
    ).slots.map((s) => s.start);

  const book = (
    session: string,
    start: string,
    form: string,
    typeId = cleaning,
  ) =>
    post('').set('X-Booking-Session', session).send({
      locationId: location,
      appointmentTypeId: typeId,
      start,
      formToken: form,
    });

  async function onlineType(name: string): Promise<string> {
    const { id } = await raw.appointmentType.create({
      data: {
        tenantId: a.tenantId,
        name,
        durationMinutes: 30,
        color: '#0E7490',
      },
    });
    await raw.appointmentTypeOnlineSettings.create({
      data: {
        tenantId: a.tenantId,
        appointmentTypeId: id,
        visibleOnline: true,
      },
    });
    return id;
  }

  async function link(
    over: Partial<Prisma.RecallBookingLinkUncheckedCreateInput> = {},
  ): Promise<Seeded> {
    n += 1;
    const patient = await raw.patient.create({
      data: {
        tenantId: a.tenantId,
        firstName: 'Carmen',
        lastName: `Enlace-${n}`,
        email: `enlace-${n}@example.com`,
        birthDate: new Date('1988-03-15T00:00:00Z'),
      },
    });
    const recall = await raw.patientRecall.create({
      data: {
        tenantId: a.tenantId,
        patientId: patient.id,
        recallTypeId: types.HYGIENE,
        intervalMonths: 6,
        lastDoneAt: new Date(
          new Date(Date.now() - 200 * DAY_MS).toISOString().slice(0, 10),
        ),
        locationId: location,
        createdById: a.adminUserId,
        updatedById: a.adminUserId,
      },
    });
    await raw.patientRecall.update({
      where: { id: recall.id },
      data: {
        cycleDueAt: recall.dueAt,
        attemptCount: 1,
        lastAttemptAt: new Date(Date.now() - DAY_MS),
      },
    });
    const token = generateSessionToken();
    const row = await raw.recallBookingLink.create({
      data: {
        id: randomUUID(),
        tenantId: a.tenantId,
        patientId: patient.id,
        recallId: recall.id,
        locationId: location,
        appointmentTypeId: cleaning,
        tokenHash: hashSessionToken(token),
        createdAt: new Date(Date.now() - DAY_MS),
        expiresAt: new Date(Date.now() + 13 * DAY_MS),
        ...over,
      },
    });
    return {
      token,
      linkId: row.id,
      patientId: patient.id,
      recallId: recall.id,
    };
  }

  beforeAll(async () => {
    await resetDatabase(raw);
    app = await createE2eApp({
      override: (builder) => {
        builder
          .overrideProvider(ONLINE_BOOKING_CLOCK)
          .useValue(() => new Date(Date.now() + skewMs));
      },
    });
    a = await registerClinic(app, 'dx391-enlace');
    b = await registerClinic(app, 'dx391-vecina');
    location = (
      await raw.location.findFirstOrThrow({ where: { tenantId: a.tenantId } })
    ).id;
    await raw.location.update({
      where: { id: location },
      data: { phone: '+58 412 555 0101' },
    });
    types = await seedDefaultRecallTypes(raw, a.tenantId);
    cleaning = await onlineType('Limpieza');
    other = await onlineType('Valoración');
    await raw.recallType.update({
      where: { id: types.HYGIENE },
      data: { appointmentTypeId: cleaning },
    });
    await raw.onlineBookingSettings.create({
      data: {
        tenantId: a.tenantId,
        enabled: true,
        newPatientMode: 'REQUEST',
        existingPatientMode: 'DIRECT',
        minLeadMinutesNew: 0,
        minLeadMinutesExisting: 0,
        slotStepMinutes: 30,
      },
    });
  });

  afterAll(async () => {
    await app?.close();
    await purgeTenantsAndMembersBySubdomain(raw, [
      'dx391-enlace',
      'dx391-vecina',
    ]);
    await raw.$disconnect();
  }, 60_000);

  it('abre la reserva sin código, reserva y cierra el ciclo; después ya no vale', async () => {
    const l = await link();
    // Abrirlo no lo gasta: el antivirus del correo también lo abre.
    await opened(l.token);
    const session = await opened(l.token);
    expect(session).toMatchObject({
      locationId: location,
      appointmentTypeId: cleaning,
    });
    // Nada del paciente ni del recall en la respuesta.
    expect(Object.keys(session).sort()).toEqual([
      'appointmentTypeId',
      'expiresAt',
      'locationId',
      'sessionToken',
    ]);
    // Cada apertura queda auditada: solo ids, el motivo y la sede.
    expect(
      await raw.auditEvent.findMany({
        where: { patientId: l.patientId },
        select: {
          action: true,
          resourceType: true,
          actorUserId: true,
          locationId: true,
          metadata: true,
        },
      }),
    ).toEqual(
      Array(2).fill({
        action: 'UPDATE',
        resourceType: 'ONLINE_BOOKING',
        actorUserId: null,
        locationId: location,
        metadata: {
          origin: 'ONLINE_BOOKING',
          reason: 'ONLINE_BOOKING_RECALL_LINK_OPENED',
        },
      }),
    );
    const [start] = await starts(session.sessionToken);
    const res = await book(session.sessionToken, start, await formToken());
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ status: 'BOOKED', start });
    expect(
      await raw.appointment.findMany({
        where: { patientId: l.patientId },
        select: { appointmentTypeId: true, origin: true },
      }),
    ).toEqual([{ appointmentTypeId: cleaning, origin: 'ONLINE' }]);
    expect(
      await raw.patientRecall.findUniqueOrThrow({ where: { id: l.recallId } }),
    ).toMatchObject({ attemptCount: 0, lastAttemptAt: null });
    expect(
      (
        await raw.recallBookingLink.findUniqueOrThrow({
          where: { id: l.linkId },
        })
      ).usedAt,
    ).not.toBeNull();
    await open(l.token).expect(404);
  });

  it('dos reservas a la vez con dos sesiones del mismo enlace: una sola cita', async () => {
    const l = await link();
    const s1 = await opened(l.token);
    const s2 = await opened(l.token);
    const free = await starts(s1.sessionToken);
    const form = await formToken();
    const results = await Promise.all([
      book(s1.sessionToken, free[0], form),
      book(s2.sessionToken, free[2], form),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 404]);
    expect(
      await raw.appointment.count({ where: { patientId: l.patientId } }),
    ).toBe(1);
  });

  it('la sesión solo vale para su tipo de cita, en los huecos y al reservar', async () => {
    const l = await link();
    const { sessionToken } = await opened(l.token);
    const [start] = await starts(sessionToken);
    await slotsFor(sessionToken, other).expect(404);
    await book(sessionToken, start, await formToken(), other).expect(404);
    expect(
      await raw.appointment.count({ where: { patientId: l.patientId } }),
    ).toBe(0);
  });

  it('lo que no vale responde lo mismo, con el contacto de la sede si se conoce', async () => {
    const invalid = async (token: string, known: boolean, host = a.host) => {
      const res = await open(token, host).expect(404);
      expect(res.body).toMatchObject({
        code: 'RECALL_LINK_INVALID',
        message:
          'Este enlace ya no sirve para reservar. Ponte en contacto con la clínica para pedir tu cita.',
        phone: known ? '+58 412 555 0101' : null,
        whatsappUrl: known ? 'https://wa.me/584125550101' : null,
      });
    };
    await invalid('corto', false);
    await invalid(generateSessionToken(), false);
    // Caducado y usado.
    await invalid(
      (await link({ expiresAt: new Date(Date.now() - 1000) })).token,
      true,
    );
    await invalid((await link({ usedAt: new Date() })).token, true);
    // Recall desactivado, paciente archivado y cita ya pedida por otra vía.
    const off = await link();
    await raw.patientRecall.update({
      where: { id: off.recallId },
      data: { active: false },
    });
    await invalid(off.token, true);
    const archived = await link();
    await raw.patient.update({
      where: { id: archived.patientId },
      data: { deletedAt: new Date() },
    });
    await invalid(archived.token, true);
    const booked = await link();
    const start = new Date(Date.now() + 40 * DAY_MS);
    await raw.appointment.create({
      data: {
        tenantId: a.tenantId,
        locationId: location,
        patientId: booked.patientId,
        providerId: randomUUID(),
        appointmentTypeId: cleaning,
        start,
        end: new Date(start.getTime() + 30 * 60_000),
      },
    });
    await invalid(booked.token, true);
    // Desde el host de otra clínica no existe.
    const mine = await link();
    await invalid(mine.token, false, b.host);
    // Con la reserva online apagada.
    await raw.onlineBookingSettings.updateMany({
      where: { tenantId: a.tenantId },
      data: { enabled: false },
    });
    try {
      await invalid(mine.token, true);
    } finally {
      await raw.onlineBookingSettings.updateMany({
        where: { tenantId: a.tenantId },
        data: { enabled: true },
      });
    }
    await opened(mine.token);
  });

  it('con la sesión ya abierta, reservar vuelve a comprobar el recall', async () => {
    const denied = async (l: Seeded, change: () => Promise<unknown>) => {
      const { sessionToken } = await opened(l.token);
      const [start] = await starts(sessionToken);
      await change();
      const before = await raw.appointment.count({
        where: { patientId: l.patientId },
      });
      const res = await book(sessionToken, start, await formToken());
      expect(res.status).toBe(404);
      expect(res.body).toMatchObject({ code: 'RECALL_LINK_INVALID' });
      // Ni cita, ni enlace gastado.
      expect(
        await raw.appointment.count({ where: { patientId: l.patientId } }),
      ).toBe(before);
      expect(
        await raw.recallBookingLink.findUniqueOrThrow({
          where: { id: l.linkId },
        }),
      ).toMatchObject({ usedAt: null });
    };
    const off = await link();
    await denied(off, () =>
      raw.patientRecall.update({
        where: { id: off.recallId },
        data: { active: false },
      }),
    );
    const booked = await link();
    const start = new Date(Date.now() + 40 * DAY_MS);
    const end = new Date(start.getTime() + 30 * 60_000);
    const visit = {
      tenantId: a.tenantId,
      locationId: location,
      patientId: booked.patientId,
      appointmentTypeId: cleaning,
      start,
      end,
    };
    await denied(booked, () =>
      raw.appointment.create({ data: { ...visit, providerId: randomUUID() } }),
    );
    // Una solicitud pendiente de recepción cuenta como la cita.
    const asked = await link();
    await denied(asked, () =>
      raw.onlineBookingRequest.create({
        data: {
          ...visit,
          patientId: asked.patientId,
          providerId: a.adminUserId,
          patientKind: 'EXISTING',
          mode: 'REQUEST',
          status: 'PENDING',
        },
      }),
    );
    await open(asked.token).expect(404);
  });

  it('reservar con un enlace anula los otros del paciente para ese tipo', async () => {
    const first = await link();
    const second = await link({
      patientId: first.patientId,
      recallId: first.recallId,
    });
    const s1 = await opened(first.token);
    const s2 = await opened(second.token);
    const free = await starts(s1.sessionToken);
    const form = await formToken();
    const results = await Promise.all([
      book(s1.sessionToken, free[0], form),
      book(s2.sessionToken, free[2], form),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 404]);
    const rows = await raw.recallBookingLink.findMany({
      where: { id: { in: [first.linkId, second.linkId] } },
    });
    expect(rows.filter((r) => r.usedAt !== null)).toHaveLength(1);
    expect(rows.filter((r) => r.revokedAt !== null)).toHaveLength(1);
  });

  it('archivar al paciente anula el enlace y desarchivarlo no lo revive', async () => {
    const l = await link();
    const { sessionToken } = await opened(l.token);
    const [start] = await starts(sessionToken);
    const admin = (method: 'get' | 'post' | 'delete', path: string) =>
      request(app.getHttpServer())
        [method](`/api/v1/patients/${l.patientId}${path}`)
        .set('X-Tenant-Host', a.host)
        .set('Authorization', `Bearer ${a.adminToken}`);
    expect(
      (await admin('get', '/live-public-links').expect(200)).body,
    ).toMatchObject({ recallBookingLinks: 1, total: 1 });
    const archived = await admin('delete', '');
    expect(archived.status).toBeLessThan(300);
    await open(l.token).expect(404);
    // Desarchivado (el recall sigue activo): ni el enlace ni su sesión.
    await raw.patient.update({
      where: { id: l.patientId },
      data: { deletedAt: null },
    });
    await raw.patientRecall.update({
      where: { id: l.recallId },
      data: { active: true },
    });
    await open(l.token).expect(404);
    await book(sessionToken, start, await formToken()).expect(404);
  });

  it('RLS forzada: otra clínica ni lo ve ni lo crea, y la app no lo borra', async () => {
    const l = await link();
    const prisma = app.get(PrismaService);
    const [row] = await raw.$queryRaw<{ rls: boolean; force: boolean }[]>`
      SELECT relrowsecurity AS rls, relforcerowsecurity AS force
        FROM pg_class WHERE relname = 'recall_booking_links'`;
    expect(row).toEqual({ rls: true, force: true });
    const count = (tenantId: string) =>
      prisma.runWithTenant(tenantId, (tx) =>
        tx.recallBookingLink.count({ where: { id: l.linkId } }),
      );
    expect(await count(a.tenantId)).toBe(1);
    expect(await count(b.tenantId)).toBe(0);
    await expect(
      prisma.runWithTenant(b.tenantId, (tx) =>
        tx.recallBookingLink.create({
          data: {
            id: randomUUID(),
            tenantId: a.tenantId,
            patientId: l.patientId,
            recallId: l.recallId,
            locationId: location,
            appointmentTypeId: cleaning,
            tokenHash: hashSessionToken(generateSessionToken()),
            expiresAt: new Date(Date.now() + DAY_MS),
          },
        }),
      ),
    ).rejects.toThrow(/row-level security/);
    await expect(
      prisma.runWithTenant(
        a.tenantId,
        (tx) =>
          tx.$executeRaw`DELETE FROM recall_booking_links WHERE id = ${l.linkId}::uuid`,
      ),
    ).rejects.toThrow(/permission denied/);
  });
});
