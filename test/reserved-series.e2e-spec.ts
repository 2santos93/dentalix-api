import { INestApplication } from '@nestjs/common';
import { ClinicRole, Prisma, PrismaClient } from '@prisma/client';
import request from 'supertest';
import { App } from 'supertest/types';
import {
  Clinic,
  createE2eApp,
  loginAs,
  registerClinic,
  resetDatabase,
  seedMember,
  STAFF_CANCELLATION,
} from './support/e2e-fixtures';
import type { RegionalFixture } from './support/location-fixtures';
import {
  addCivilDays,
  civilDateIn,
  civilWeekday,
  wallMillisOfDay,
  zonedWallTime,
} from '../src/shared/time/civil-day';

// DX-471 en HTTP real: reservados recurrentes por día de la semana en la zona
// de la sede (Europe/Madrid, a través del próximo cambio de hora), «Buscar
// hueco» con el tipo de la cita (y `includeReserved` para quien puede
// saltarse la reserva), y «Agendar aquí» desde pendientes con override.
const raw = new PrismaClient<Prisma.PrismaClientOptions>({
  datasources: { db: { url: process.env.DIRECT_URL } },
});

const MADRID: RegionalFixture = {
  country: 'ES',
  currency: 'EUR',
  timeZone: 'Europe/Madrid',
  locale: 'es-ES',
  hourCycle: 'h23',
  defaultPhoneRegion: 'ES',
};
const ZONE = MADRID.timeZone;
const HOUR = 60 * 60 * 1000;

/**
 * El próximo domingo de cambio de hora en Madrid a 8 días o más (el día que
 * no dura 24 h): la serie lo cruza, sea primavera u otoño.
 */
function nextDstSunday(): string {
  let day = addCivilDays(civilDateIn(new Date(), ZONE), 8);
  for (let i = 0; i < 400; i++, day = addCivilDays(day, 1)) {
    const length =
      zonedWallTime(addCivilDays(day, 1), 0, ZONE).getTime() -
      zonedWallTime(day, 0, ZONE).getTime();
    if (length !== 24 * HOUR) return day;
  }
  throw new Error('Sin cambio de hora en Madrid en un año');
}
const DST = nextDstSunday();
// Lunes de la semana anterior al cambio, y los dos siguientes.
const MONDAY_BEFORE = addCivilDays(DST, -6);
const MONDAY_AFTER = addCivilDays(DST, 1);
const MONDAY_LAST = addCivilDays(DST, 8);
const at = (day: string, hhmm: string): Date => {
  const [h, m] = hhmm.split(':').map(Number);
  return zonedWallTime(day, h * 60 + m, ZONE);
};

interface Body {
  id: string;
  [key: string]: unknown;
}
interface Member {
  userId: string;
  token: string;
}
interface Series {
  id: string;
  seriesId: string;
  fromDate: string;
  untilDate: string;
  weekdays: number[];
  startMinute: number;
  endMinute: number;
  upcoming: number;
}
interface BlockRow {
  id: string;
  start: string;
  end: string;
  seriesId: string | null;
  kind: string;
}
interface Opening {
  start: string;
  end: string;
  reserved?: boolean;
}

describe('Reservados recurrentes y huecos reservados al buscar (e2e, DX-471)', () => {
  let app: INestApplication<App>;
  let clinic: Clinic;
  let dentist: Member;
  let reception: Member;
  let assistant: Member;
  let locationId: string;
  let urgentTypeId: string;
  let cleaningTypeId: string;
  let seriesId: string;
  const patients: string[] = [];

  const api = () => request(app.getHttpServer());
  const as = (req: request.Test, token: string) =>
    req
      .set('X-Tenant-Host', clinic.host)
      .set('Authorization', `Bearer ${token}`);

  async function member(role: ClinicRole): Promise<Member> {
    const m = await seedMember(raw, clinic, role);
    return {
      userId: m.userId,
      token: await loginAs(app, clinic.host, m.email),
    };
  }

  async function createPatient(doc: string, firstName: string) {
    const res = await as(api().post('/api/v1/patients'), clinic.adminToken)
      .send({
        firstName,
        lastName: 'Serie',
        docType: 'NATIONAL_ID',
        docNumber: doc,
        sex: 'F',
      })
      .expect(201);
    return (res.body as Body).id;
  }

  async function createType(name: string, color: string, isUrgent?: boolean) {
    const res = await as(
      api().post('/api/v1/appointment-types'),
      clinic.adminToken,
    )
      .send({ name, durationMinutes: 30, color, isUrgent })
      .expect(201);
    return (res.body as Body).id;
  }

  async function seriesBlocks(): Promise<BlockRow[]> {
    const from = at(addCivilDays(MONDAY_BEFORE, -1), '00:00').toISOString();
    const to = at(addCivilDays(MONDAY_LAST, 8), '00:00').toISOString();
    const res = await as(
      api().get(
        `/api/v1/schedule-blocks?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}&locationId=${locationId}`,
      ),
      clinic.adminToken,
    ).expect(200);
    return (res.body as BlockRow[]).filter((b) => b.seriesId === seriesId);
  }

  function openings(token: string, day: string, query = '') {
    return as(
      api().get(
        `/api/v1/appointments/openings?providerId=${dentist.userId}&locationId=${locationId}&from=${day}&to=${day}&durationMinutes=30${query}`,
      ),
      token,
    ).expect(200);
  }

  const RULE = {
    fromDate: MONDAY_BEFORE,
    untilDate: MONDAY_LAST,
    weekdays: [1],
    startMinute: 15 * 60,
    endMinute: 15 * 60 + 30,
    releaseAtMinute: null,
  };

  beforeAll(async () => {
    app = await createE2eApp();
    await resetDatabase(raw);
    clinic = await registerClinic(app, 'dx471-madrid', MADRID);
    dentist = await member(ClinicRole.DENTIST);
    reception = await member(ClinicRole.RECEPTION);
    assistant = await member(ClinicRole.ASSISTANT);
    await as(api().put('/api/v1/locations/schedule'), clinic.adminToken)
      .send({
        ranges: [1, 2, 3, 4, 5].map((weekday) => ({
          weekday,
          startMinute: 8 * 60,
          endMinute: 19 * 60,
        })),
      })
      .expect(200);
    const sedes = await as(
      api().get('/api/v1/locations'),
      clinic.adminToken,
    ).expect(200);
    locationId = (sedes.body as Body[])[0].id;
    urgentTypeId = await createType('Consulta de urgencia', '#DC2626', true);
    cleaningTypeId = await createType('Limpieza', '#0EA5E9');
    patients.push(await createPatient('471001', 'Ana'));
    patients.push(await createPatient('471002', 'Berta'));
  });

  afterAll(async () => {
    await resetDatabase(raw);
    await app.close();
    await raw.$disconnect();
  });

  it('roles: asistencia 403; un odontólogo no reserva la agenda de otro', async () => {
    await as(api().post('/api/v1/schedule-blocks/series'), assistant.token)
      .send({
        ...RULE,
        locationId,
        providerId: dentist.userId,
        reservedForTypeIds: [urgentTypeId],
      })
      .expect(403);
    await as(api().post('/api/v1/schedule-blocks/series'), dentist.token)
      .send({
        ...RULE,
        locationId,
        providerId: clinic.adminUserId,
        reservedForTypeIds: [urgentTypeId],
      })
      .expect(403);
    await as(api().post('/api/v1/schedule-blocks/series'), reception.token)
      .send({
        ...RULE,
        locationId,
        providerId: dentist.userId,
        reservedForTypeIds: [],
      })
      .expect(400);
  });

  it('crea los lunes a las 15:00 de Madrid, también tras el cambio de hora', async () => {
    const res = await as(
      api().post('/api/v1/schedule-blocks/series'),
      reception.token,
    )
      .send({
        ...RULE,
        locationId,
        providerId: dentist.userId,
        reservedForTypeIds: [urgentTypeId],
        note: 'Urgencias',
      })
      .expect(201);
    const series = res.body as Series;
    seriesId = series.seriesId;
    expect(series).toMatchObject({
      id: seriesId,
      fromDate: MONDAY_BEFORE,
      untilDate: MONDAY_LAST,
      weekdays: [1],
      startMinute: 900,
      endMinute: 930,
      upcoming: 3,
    });
    const rows = await seriesBlocks();
    expect(rows.map((r) => civilDateIn(new Date(r.start), ZONE))).toEqual([
      MONDAY_BEFORE,
      MONDAY_AFTER,
      MONDAY_LAST,
    ]);
    for (const r of rows) {
      expect(r.kind).toBe('RESERVED');
      expect(wallMillisOfDay(new Date(r.start), ZONE)).toBe(15 * HOUR);
      expect(new Date(r.end).getTime() - new Date(r.start).getTime()).toBe(
        HOUR / 2,
      );
    }
    // El instante UTC cambia una hora al cruzar el cambio de hora.
    const utcHour = (r: BlockRow) => new Date(r.start).getUTCHours();
    expect(Math.abs(utcHour(rows[0]) - utcHour(rows[1]))).toBe(1);
    expect(utcHour(rows[1])).toBe(utcHour(rows[2]));

    const read = await as(
      api().get(`/api/v1/schedule-blocks/series/${seriesId}`),
      assistant.token,
    ).expect(200);
    expect(read.body).toMatchObject({
      seriesId,
      weekdays: [1],
      startMinute: 900,
    });
  });

  it('cada día de la serie rechaza «Limpieza» y deja «Consulta de urgencia»', async () => {
    const book = (typeId: string, patientId: string) =>
      as(api().post('/api/v1/appointments'), reception.token).send({
        patientId,
        providerId: dentist.userId,
        start: at(MONDAY_AFTER, '15:00').toISOString(),
        appointmentTypeId: typeId,
      });
    const refused = await book(cleaningTypeId, patients[0]).expect(409);
    expect(refused.body).toMatchObject({
      code: 'RESERVED_SLOT',
      canOverride: false,
    });
    const ok = await book(urgentTypeId, patients[0]).expect(201);
    await as(
      api().patch(`/api/v1/appointments/${(ok.body as Body).id}`),
      clinic.adminToken,
    )
      .send({ status: 'CANCELLED', ...STAFF_CANCELLATION })
      .expect(200);
  });

  it('«Buscar hueco»: el reservado sale para su tipo, no para otro; ADMIN lo ve marcado', async () => {
    const starts = (res: request.Response) =>
      (res.body as { openings: Opening[] }).openings.map((o) => ({
        at:
          civilDateIn(new Date(o.start), ZONE) +
          ' ' +
          String(wallMillisOfDay(new Date(o.start), ZONE) / 60_000),
        reserved: o.reserved ?? false,
      }));
    const free = (res: request.Response) =>
      (res.body as { openings: Opening[] }).openings.filter(
        (o) =>
          new Date(o.start) <= at(MONDAY_AFTER, '15:00') &&
          new Date(o.end) > at(MONDAY_AFTER, '15:00'),
      );
    // Sin tipo y con «Limpieza»: el hueco de 08:00 acaba en las 15:00.
    const none = await openings(reception.token, MONDAY_AFTER);
    expect(free(none)).toEqual([]);
    const cleaning = await openings(
      reception.token,
      MONDAY_AFTER,
      `&appointmentTypeId=${cleaningTypeId}`,
    );
    expect(free(cleaning)).toEqual([]);
    // Con «Consulta de urgencia»: un solo hueco de 08:00 a 19:00.
    const urgent = await openings(
      reception.token,
      MONDAY_AFTER,
      `&appointmentTypeId=${urgentTypeId}`,
    );
    expect(free(urgent)).toHaveLength(1);
    // includeReserved: recepción no lo ve; ADMIN, sí, marcado.
    const rec = await openings(
      reception.token,
      MONDAY_AFTER,
      '&includeReserved=true',
    );
    expect(starts(rec).some((o) => o.reserved)).toBe(false);
    const admin = await openings(
      clinic.adminToken,
      MONDAY_AFTER,
      '&includeReserved=true',
    );
    expect(starts(admin).filter((o) => o.reserved)).toEqual([
      { at: `${MONDAY_AFTER} 900`, reserved: true },
    ]);
    // Tipo de otra clínica (o inexistente): 404.
    await as(
      api().get(
        `/api/v1/appointments/openings?providerId=${dentist.userId}&locationId=${locationId}&from=${MONDAY_AFTER}&to=${MONDAY_AFTER}&durationMinutes=30&appointmentTypeId=00000000-0000-4000-8000-000000000000`,
      ),
      reception.token,
    ).expect(404);
  });

  it('pendientes: recepción no se salta la reserva; ADMIN agenda igualmente con motivo', async () => {
    const entry = await as(api().post('/api/v1/waitlist'), reception.token)
      .send({
        patientId: patients[1],
        locationId,
        appointmentTypeId: cleaningTypeId,
      })
      .expect(201);
    const entryId = (entry.body as Body).id;
    const schedule = (token: string, extra: object = {}) =>
      as(api().post(`/api/v1/waitlist/${entryId}/schedule`), token).send({
        providerId: dentist.userId,
        start: at(MONDAY_AFTER, '15:00').toISOString(),
        ...extra,
      });
    const rec = await schedule(reception.token).expect(409);
    expect(rec.body).toMatchObject({
      code: 'RESERVED_SLOT',
      canOverride: false,
    });
    await schedule(reception.token, { overrideReason: 'Dolor agudo' }).expect(
      403,
    );
    const adm = await schedule(clinic.adminToken).expect(409);
    expect(adm.body).toMatchObject({
      code: 'RESERVED_SLOT',
      canOverride: true,
    });
    const done = await schedule(clinic.adminToken, {
      overrideReason: ' Dolor agudo ',
    }).expect(201);
    const appointmentId = (done.body as Body).id;
    expect(
      (done.body as { reservedOverride: { reason: string } }).reservedOverride
        .reason,
    ).toBe('Dolor agudo');
    await expect(
      raw.appointmentReservedOverride.findFirst({ where: { appointmentId } }),
    ).resolves.toMatchObject({
      tenantId: clinic.tenantId,
      reason: 'Dolor agudo',
      createdById: clinic.adminUserId,
    });
    const events = await raw.auditEvent.findMany({
      where: {
        tenantId: clinic.tenantId,
        resourceType: 'APPOINTMENT',
        resourceId: appointmentId,
      },
    });
    expect(
      events.some(
        (e) =>
          (e.metadata as { reason?: string } | null)?.reason ===
          'RESERVED_SLOT_OVERRIDE',
      ),
    ).toBe(true);
    await expect(
      raw.appointmentWaitlistEntry.findUniqueOrThrow({
        where: { id: entryId },
      }),
    ).resolves.toMatchObject({ status: 'SCHEDULED' });
  });

  it('editar «desde este día»: con una cita debajo pide confirmar; luego sustituye los siguientes', async () => {
    // La cita del ADMIN del lunes después del cambio queda debajo de la regla nueva.
    const patch = (extra: object = {}) =>
      as(
        api().patch(`/api/v1/schedule-blocks/series/${seriesId}`),
        reception.token,
      ).send({
        ...RULE,
        fromDate: MONDAY_AFTER,
        weekdays: [1, 3],
        startMinute: 15 * 60,
        endMinute: 16 * 60,
        reservedForTypeIds: [urgentTypeId],
        ...extra,
      });
    await patch().expect(409);
    const res = await patch({ confirmAffected: true }).expect(200);
    expect(res.body).toMatchObject({
      seriesId,
      weekdays: [1, 3],
      endMinute: 960,
    });
    const rows = await seriesBlocks();
    expect(rows.map((r) => civilDateIn(new Date(r.start), ZONE))).toEqual([
      MONDAY_BEFORE,
      MONDAY_AFTER,
      addCivilDays(MONDAY_AFTER, 2),
      MONDAY_LAST,
    ]);
    for (const r of rows)
      expect(civilWeekday(civilDateIn(new Date(r.start), ZONE)) % 2).toBe(1);
    // El primero conserva su media hora; los nuevos, una hora.
    expect(
      new Date(rows[0].end).getTime() - new Date(rows[0].start).getTime(),
    ).toBe(HOUR / 2);
    expect(
      new Date(rows[1].end).getTime() - new Date(rows[1].start).getTime(),
    ).toBe(HOUR);
  });

  it('quitar «desde este día» retira solo esos días', async () => {
    const res = await as(
      api().delete(
        `/api/v1/schedule-blocks/series/${seriesId}?fromDate=${MONDAY_LAST}`,
      ),
      reception.token,
    ).expect(200);
    expect(res.body).toEqual({ retired: 1 });
    expect(
      (await seriesBlocks()).map((r) => civilDateIn(new Date(r.start), ZONE)),
    ).toEqual([MONDAY_BEFORE, MONDAY_AFTER, addCivilDays(MONDAY_AFTER, 2)]);
    await as(
      api().delete(`/api/v1/schedule-blocks/series/${seriesId}`),
      assistant.token,
    ).expect(403);
  });
});
