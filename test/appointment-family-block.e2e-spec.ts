import { INestApplication } from '@nestjs/common';
import { ClinicRole, Prisma, PrismaClient } from '@prisma/client';
import request from 'supertest';
import { App } from 'supertest/types';
import {
  Clinic,
  createE2eApp,
  registerClinic,
  resetDatabase,
  seedMember,
} from './support/e2e-fixtures';

// DX-563: citas del grupo familiar por HTTP real (Caracas, UTC−4, horario de
// alta): huecos seguidos y a la vez, alta de todas o ninguna, cita de partida,
// independencia tras cancelar una y solo miembros del grupo.
const raw = new PrismaClient<Prisma.PrismaClientOptions>({
  datasources: { db: { url: process.env.DIRECT_URL } },
});

interface Option {
  start: string;
  end: string;
  adjacent: boolean;
  slots: {
    patientId: string;
    providerId: string;
    chair: { id: string } | null;
    start: string;
    end: string;
  }[];
}
interface SearchBody {
  timeZone: string;
  consecutive: Option[];
  parallel: Option[];
}
interface CreatedBody {
  familyBlockId: string;
  appointments: { id: string; patientId: string; familyBlockId?: string }[];
}
interface ConflictBody {
  code: string;
  conflicts: { patientId: string; reasons: { code: string }[] }[];
}

const DAY_MS = 86_400_000;
const ROUTE = '/api/v1/appointments/family-block';

describe('Citas del grupo familiar (e2e, DX-563)', () => {
  let app: INestApplication<App>;
  let clinic: Clinic;
  let mainId: string;
  let mother: string;
  let son: string;
  let stranger: string;
  let secondProvider: string;
  let typeId: string;

  const api = () => request(app.getHttpServer());
  const as = (req: request.Test): request.Test =>
    req
      .set('X-Tenant-Host', clinic.host)
      .set('Authorization', `Bearer ${clinic.adminToken}`)
      .set('X-Location-Id', mainId);

  // El lunes de dentro de al menos una semana; cada caso usa su propio día.
  const monday = (() => {
    const day = new Date(Date.now() + 7 * DAY_MS);
    day.setUTCDate(day.getUTCDate() + ((8 - day.getUTCDay()) % 7 || 7));
    return day.toISOString().slice(0, 10);
  })();
  const weekday = (n: number) =>
    new Date(new Date(`${monday}T12:00:00.000Z`).getTime() + n * DAY_MS)
      .toISOString()
      .slice(0, 10);
  const at = (day: string, hhmm: string) => `${day}T${hhmm}:00.000Z`;

  const search = (day: string, over: object = {}) =>
    as(api().post(ROUTE)).send({
      members: [mother, son].map((patientId) => ({
        patientId,
        appointmentTypeId: typeId,
      })),
      providerIds: [clinic.adminUserId],
      from: day,
      to: day,
      ...over,
    });
  const confirm = (body: object) =>
    as(api().post(`${ROUTE}/confirm`)).send(body);
  const member = (patientId: string, start: string, over: object = {}) => ({
    patientId,
    appointmentTypeId: typeId,
    providerId: clinic.adminUserId,
    start,
    ...over,
  });
  const single = (patientId: string, start: string, end: string) =>
    as(api().post('/api/v1/appointments'))
      .send({ patientId, providerId: clinic.adminUserId, start, end })
      .expect(201);
  const count = () =>
    raw.appointment.count({ where: { tenantId: clinic.tenantId } });

  beforeAll(async () => {
    app = await createE2eApp();
    await resetDatabase(raw);
    clinic = await registerClinic(app, 'dx563-e2e');
    mainId = (
      await raw.location.findFirstOrThrow({
        where: { tenantId: clinic.tenantId },
        select: { id: true },
      })
    ).id;
    const patient = async (firstName: string, docNumber: string) =>
      (
        (
          await as(api().post('/api/v1/patients'))
            .send({
              firstName,
              lastName: 'Rojas',
              docType: 'NATIONAL_ID',
              docNumber,
              sex: 'F',
            })
            .expect(201)
        ).body as { id: string }
      ).id;
    mother = await patient('Marta', '5630001');
    son = await patient('Diego', '5630002');
    stranger = await patient('Pedro', '5630003');
    await as(api().post(`/api/v1/patients/${son}/responsible-parties`))
      .send({ responsiblePatientId: mother, relationship: 'MOTHER' })
      .expect(201);
    typeId = (
      (
        await as(api().post('/api/v1/appointment-types'))
          .send({ name: 'Control 30', durationMinutes: 30, color: '#0F766E' })
          .expect(201)
      ).body as { id: string }
    ).id;
    secondProvider = (await seedMember(raw, clinic, ClinicRole.DENTIST)).userId;
  });

  afterAll(async () => {
    await resetDatabase(raw);
    await app.close();
    await raw.$disconnect();
  });

  it('«Agendar también a…»: solo los miembros del grupo', async () => {
    const res = await as(
      api().get(`${ROUTE}/members?patientId=${mother}`),
    ).expect(200);
    expect(res.body).toEqual([
      {
        patientId: son,
        firstName: 'Diego',
        lastName: 'Rojas',
        nextAppointment: null,
        overdueRecall: null,
      },
    ]);
  });

  it('madre e hijo de 30 min: huecos seguidos de 60 min con un profesional, y a la vez solo si hay dos', async () => {
    const day = weekday(0);
    const one = (await search(day).expect(200)).body as SearchBody;
    expect(one.timeZone).toBe('America/Caracas');
    expect(one.parallel).toEqual([]);
    expect(one.consecutive.length).toBeGreaterThan(0);
    for (const option of one.consecutive) {
      expect(Date.parse(option.end) - Date.parse(option.start)).toBe(3_600_000);
      expect(option.slots[1].start).toBe(option.slots[0].end);
      expect(new Set(option.slots.map((s) => s.providerId)).size).toBe(1);
    }
    const two = (
      await search(day, {
        providerIds: [clinic.adminUserId, secondProvider],
      }).expect(200)
    ).body as SearchBody;
    expect(two.parallel.length).toBeGreaterThan(0);
    for (const option of two.parallel) {
      expect(option.slots[1].start).toBe(option.slots[0].start);
      expect(new Set(option.slots.map((s) => s.providerId)).size).toBe(2);
    }
  });

  it('confirma un hueco propuesto; cancelar una cita no toca la otra', async () => {
    const day = weekday(1);
    const [option] = ((await search(day).expect(200)).body as SearchBody)
      .consecutive;
    const created = (
      await confirm({
        members: option.slots.map((s) =>
          member(s.patientId, s.start, { providerId: s.providerId }),
        ),
      }).expect(201)
    ).body as CreatedBody;
    expect(created.appointments.map((x) => x.patientId)).toEqual([mother, son]);
    expect(new Set(created.appointments.map((x) => x.familyBlockId))).toEqual(
      new Set([created.familyBlockId]),
    );
    const [first, second] = created.appointments;
    await as(api().patch(`/api/v1/appointments/${first.id}`))
      .send({
        status: 'CANCELLED',
        cancelledByKind: 'CLINIC',
        cancelReasonCode: 'CLINIC_RESCHEDULE',
      })
      .expect(200);
    const left = await as(
      api().get(`/api/v1/appointments/${second.id}`),
    ).expect(200);
    expect(left.body).toMatchObject({
      status: 'SCHEDULED',
      familyBlockId: created.familyBlockId,
    });
  });

  it('una no cabe: 409 con su paciente y su razón, y no se crea ninguna', async () => {
    const day = weekday(2);
    await single(stranger, at(day, '14:30'), at(day, '15:00'));
    const before = await count();
    const res = await confirm({
      members: [
        member(mother, at(day, '14:00')),
        member(son, at(day, '14:30')),
      ],
    }).expect(409);
    const body = res.body as ConflictBody;
    expect(body.code).toBe('APPOINTMENT_FAMILY_BLOCK_CONFLICT');
    expect(
      body.conflicts.map((c) => [c.patientId, c.reasons.map((r) => r.code)]),
    ).toEqual([[son, ['PROVIDER_OVERLAP']]]);
    expect(await count()).toBe(before);
  });

  it('dos del bloque con el mismo profesional a la vez: 409 BLOCK_OVERLAP en las dos', async () => {
    const day = weekday(2);
    const res = await confirm({
      members: [mother, son].map((id) => member(id, at(day, '16:00'))),
    }).expect(409);
    expect(
      (res.body as ConflictBody).conflicts.map((c) => c.reasons[0].code),
    ).toEqual(['BLOCK_OVERLAP', 'BLOCK_OVERLAP']);
  });

  it('desde una cita: ofrece huecos de su día, marca los pegados y la suma al bloque', async () => {
    const day = weekday(3);
    const visit = (await single(mother, at(day, '14:00'), at(day, '14:30')))
      .body as { id: string };
    const anchored = {
      anchorAppointmentId: visit.id,
      members: [{ patientId: son, appointmentTypeId: typeId }],
    };
    const found = (await search(day, anchored).expect(200)).body as SearchBody;
    const next = found.consecutive.find((o) => o.start === at(day, '14:30'));
    expect(next?.adjacent).toBe(true);
    const created = (
      await confirm({
        anchorAppointmentId: visit.id,
        members: [member(son, at(day, '14:30'))],
      }).expect(201)
    ).body as CreatedBody;
    const anchor = await raw.appointment.findUniqueOrThrow({
      where: { id: visit.id },
    });
    expect(anchor.familyBlockId).toBe(created.familyBlockId);
  });

  it('400 en español: un ajeno, uno solo, repetido, más de 6 y días distintos', async () => {
    const day = weekday(4);
    const message = async (body: object) =>
      ((await confirm(body).expect(400)).body as { message: unknown }).message;
    expect(
      await message({
        members: [
          member(mother, at(day, '14:00')),
          member(stranger, at(day, '14:30')),
        ],
      }),
    ).toBe('Solo se pueden agendar juntos miembros del mismo grupo familiar.');
    expect(await message({ members: [member(mother, at(day, '14:00'))] })).toBe(
      'Agenda entre 2 y 6 citas de la familia a la vez.',
    );
    expect(
      await message({
        members: [
          member(mother, at(day, '14:00')),
          member(mother, at(day, '14:30')),
        ],
      }),
    ).toBe('Cada miembro de la familia va una sola vez en el bloque.');
    expect(
      await message({
        members: Array.from({ length: 7 }, () =>
          member(mother, at(day, '14:00')),
        ),
      }),
    ).toEqual(['Agenda entre 2 y 6 citas de la familia a la vez.']);
    expect(
      await message({
        members: [
          member(mother, at(day, '14:00')),
          member(son, at(weekday(7), '14:00')),
        ],
      }),
    ).toBe('Todas las citas del bloque tienen que ser el mismo día.');
  });
});
