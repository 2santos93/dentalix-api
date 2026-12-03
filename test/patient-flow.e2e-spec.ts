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
} from './support/e2e-fixtures';
import {
  REGIONAL_BERLIN_FIXTURE,
  REGIONAL_CARACAS_FIXTURE,
  REGIONAL_NEW_YORK_FIXTURE,
  UNSUPPORTED_LOCALE,
  locationBody,
  locationData,
  unconfiguredLocationInsert,
} from './support/location-fixtures';

// DX-200 en HTTP real: flujo del paciente en la clínica. Recepción marca
// «Llegó», el odontólogo «En sillón» y «Listo para cobrar», recepción la
// completa; «Deshacer llegada»; permisos por rol; el panel «En clínica» por
// sede (la otra sede y la otra clínica no se ven; el odontólogo solo ve a sus
// pacientes); y todo queda en auditoría.
const raw = new PrismaClient<Prisma.PrismaClientOptions>({
  datasources: { db: { url: process.env.DIRECT_URL } },
});

const MIN = 60_000;
const TZ = 'America/Caracas';

/** Hoy en la zona de la sede (YYYY-MM-DD). */
function caracasToday(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date());
}

/** Instante de una hora de pared de hoy en la zona de la sede (UTC−4 fijo). */
function caracasAt(hhmm: string): Date {
  return new Date(`${caracasToday()}T${hhmm}:00-04:00`);
}

interface Member {
  userId: string;
  token: string;
}
interface AppointmentBody {
  id: string;
  status: string;
  arrivedAt: string | null;
  seatedAt: string | null;
  readyForCheckoutAt: string | null;
}
interface InClinicBody {
  date: string;
  timeZone: string;
  locale: string;
  hourCycle: string;
  scope: string;
  waiting: Record<string, unknown>[];
  inChair: Record<string, unknown>[];
  readyForCheckout: Record<string, unknown>[];
}

describe('Flujo del paciente en la clínica (e2e, DX-200)', () => {
  let app: INestApplication<App>;
  let clinic: Clinic;
  let other: Clinic;
  let dentist: Member;
  let reception: Member;
  let assistant: Member;
  let mainId: string;
  let northId: string;
  let otherLocationId: string;
  let patientN = 0;

  const api = () => request(app.getHttpServer());
  const as = (
    req: request.Test,
    token: string,
    locationId?: string,
    host = clinic.host,
  ) => {
    const r = req
      .set('X-Tenant-Host', host)
      .set('Authorization', `Bearer ${token}`);
    return locationId ? r.set('X-Location-Id', locationId) : r;
  };

  async function member(role: ClinicRole): Promise<Member> {
    const m = await seedMember(raw, clinic, role);
    return {
      userId: m.userId,
      token: await loginAs(app, clinic.host, m.email),
    };
  }

  async function patient(c: Clinic, firstName: string): Promise<string> {
    const res = await as(
      api().post('/api/v1/patients'),
      c.adminToken,
      undefined,
      c.host,
    )
      .send({
        firstName,
        lastName: 'Flujo',
        docType: 'NATIONAL_ID',
        docNumber: `200${++patientN}`,
        sex: 'F',
      })
      .expect(201);
    return (res.body as { id: string }).id;
  }

  async function book(
    firstName: string,
    locationId: string,
    offsetMinutes: number,
    providerId = dentist.userId,
    reason = 'Endodoncia molar 36',
  ): Promise<AppointmentBody> {
    const patientId = await patient(clinic, firstName);
    // Se agenda por la API en el futuro (pasado mañana a la misma hora de
    // pared, sin cruzar la medianoche ni solaparse) y se trae a HOY por `raw`: así el spec no depende de la hora a la que corra
    // (agendar en el pasado no se puede, y la llegada solo vale hoy).
    const later = new Date(
      caracasAt('00:00').getTime() + 2 * 24 * 60 * MIN + offsetMinutes * MIN,
    );
    const res = await as(
      api().post('/api/v1/appointments'),
      reception.token,
      locationId,
    )
      .send({
        patientId,
        providerId,
        start: later.toISOString(),
        end: new Date(later.getTime() + 10 * MIN).toISOString(),
        reason,
      })
      .expect(201);
    const id = (res.body as AppointmentBody).id;
    const today = new Date(caracasAt('00:00').getTime() + offsetMinutes * MIN);
    await raw.appointment.update({
      where: { id },
      data: { start: today, end: new Date(today.getTime() + 10 * MIN) },
    });
    return { ...(res.body as AppointmentBody), id };
  }

  const setStatus = (id: string, status: string, token: string) =>
    as(api().patch(`/api/v1/appointments/${id}`), token).send({ status });

  const panel = (
    token: string,
    locationId: string | undefined,
    host?: string,
  ) => as(api().get('/api/v1/appointments/in-clinic'), token, locationId, host);

  beforeAll(async () => {
    app = await createE2eApp();
    await resetDatabase(raw);
    clinic = await registerClinic(app, 'dx200-e2e');
    other = await registerClinic(app, 'dx200-e2e-otra');
    dentist = await member(ClinicRole.DENTIST);
    reception = await member(ClinicRole.RECEPTION);
    assistant = await member(ClinicRole.ASSISTANT);

    const locations = await as(
      api().get('/api/v1/locations'),
      clinic.adminToken,
    ).expect(200);
    mainId = (locations.body as { id: string }[])[0].id;
    const north = await as(api().post('/api/v1/locations'), clinic.adminToken)
      .send(locationBody(REGIONAL_CARACAS_FIXTURE, { name: 'Sede Norte' }))
      .expect(201);
    northId = (north.body as { id: string }).id;
    const otherLocations = await as(
      api().get('/api/v1/locations'),
      other.adminToken,
      undefined,
      other.host,
    ).expect(200);
    otherLocationId = (otherLocations.body as { id: string }[])[0].id;
    // Horario abierto todo el día en ambas sedes: el spec agenda «hoy» a la
    // hora que corra.
    for (const locationId of [mainId, northId]) {
      await as(
        api().put('/api/v1/locations/schedule'),
        clinic.adminToken,
        locationId,
      )
        .send({
          ranges: [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({
            weekday,
            startMinute: 0,
            endMinute: 1440,
          })),
        })
        .expect(200);
    }
  }, 60_000);

  afterAll(async () => {
    await app.close();
    await resetDatabase(raw);
    await raw.$disconnect();
  });

  it('llegó → en sillón → listo para cobrar → completada, con horas y auditoría', async () => {
    const appt = await book('Ana', mainId, 8 * 60);

    const arrived = await setStatus(appt.id, 'ARRIVED', reception.token).expect(
      200,
    );
    expect(arrived.body).toMatchObject({ status: 'ARRIVED', seatedAt: null });
    expect((arrived.body as AppointmentBody).arrivedAt).not.toBeNull();

    // El odontólogo no marca llegadas; recepción no sienta.
    await setStatus(appt.id, 'IN_CHAIR', reception.token).expect(403);

    const seated = await setStatus(appt.id, 'IN_CHAIR', dentist.token).expect(
      200,
    );
    expect((seated.body as AppointmentBody).seatedAt).not.toBeNull();
    // Desde el sillón no hay no-show ni cancelación.
    const noShow = await setStatus(
      appt.id,
      'NO_SHOW',
      clinic.adminToken,
    ).expect(409);
    expect((noShow.body as { message: string }).message).toMatch(
      /no es una inasistencia/,
    );
    await setStatus(appt.id, 'CANCELLED', clinic.adminToken).expect(409);

    await setStatus(appt.id, 'READY_FOR_CHECKOUT', dentist.token).expect(200);
    // La salida es de recepción.
    await setStatus(appt.id, 'COMPLETED', dentist.token).expect(403);
    const done = await setStatus(appt.id, 'COMPLETED', reception.token).expect(
      200,
    );
    expect(done.body).toMatchObject({ status: 'COMPLETED' });
    const body = done.body as AppointmentBody;
    expect([
      body.arrivedAt,
      body.seatedAt,
      body.readyForCheckoutAt,
    ]).not.toContain(null);

    // Un evento por paso (el orden por hora puede empatar en el mismo ms).
    const events = await raw.auditEvent.findMany({
      where: { tenantId: clinic.tenantId, resourceId: appt.id },
      select: { metadata: true, actorRole: true },
    });
    expect(
      events.filter(
        (e) =>
          (e.metadata as { reason?: string }).reason ===
          'APPOINTMENT_PLAN_ITEMS',
      ),
    ).toHaveLength(0);
    // Una traza HTTP por escritura sigue existiendo, separada del dominio.
    expect(
      events.filter((e) => !(e.metadata as { reason?: string }).reason),
    ).toHaveLength(5);
    const flowEvents = events.filter(
      (e) => (e.metadata as { reason?: string }).reason === 'PATIENT_FLOW',
    );
    expect(
      flowEvents.map((e) => ({
        role: e.actorRole,
        status: (e.metadata as { status?: unknown }).status,
      })),
    ).toEqual(
      expect.arrayContaining([
        { role: 'RECEPTION', status: { from: 'SCHEDULED', to: 'ARRIVED' } },
        { role: 'DENTIST', status: { from: 'ARRIVED', to: 'IN_CHAIR' } },
        {
          role: 'DENTIST',
          status: { from: 'IN_CHAIR', to: 'READY_FOR_CHECKOUT' },
        },
        {
          role: 'RECEPTION',
          status: { from: 'READY_FOR_CHECKOUT', to: 'COMPLETED' },
        },
      ]),
    );
    expect(flowEvents).toHaveLength(4);
  });

  it('DX-237: un odontólogo no sienta ni deja lista la cita de otro; la asistente y la administración sí', async () => {
    const appt = await book('Ajena', mainId, 200, clinic.adminUserId);
    await setStatus(appt.id, 'ARRIVED', reception.token).expect(200);

    const refused = await setStatus(appt.id, 'IN_CHAIR', dentist.token).expect(
      403,
    );
    expect((refused.body as { message: string }).message).toMatch(
      /una cita tuya/,
    );

    await setStatus(appt.id, 'IN_CHAIR', assistant.token).expect(200);
    await setStatus(appt.id, 'READY_FOR_CHECKOUT', dentist.token).expect(403);
    await setStatus(appt.id, 'READY_FOR_CHECKOUT', clinic.adminToken).expect(
      200,
    );
  });

  it('sin saltos: de agendada a «En sillón» es 409; la llegada de otro día también', async () => {
    const appt = await book('Berta', mainId, 8 * 60 + 15);
    await setStatus(appt.id, 'IN_CHAIR', clinic.adminToken).expect(409);

    const patientId = await patient(clinic, 'Carla');
    const later = new Date(caracasAt('12:00').getTime() + 3 * 24 * 60 * MIN);
    const future = await as(
      api().post('/api/v1/appointments'),
      reception.token,
      mainId,
    )
      .send({
        patientId,
        providerId: dentist.userId,
        start: later.toISOString(),
        end: new Date(later.getTime() + 10 * MIN).toISOString(),
      })
      .expect(201);
    const res = await setStatus(
      (future.body as AppointmentBody).id,
      'ARRIVED',
      reception.token,
    ).expect(409);
    expect((res.body as { message: string }).message).toMatch(/día de la cita/);
  });

  it('«Deshacer llegada» vuelve al estado anterior, borra la hora y queda en auditoría', async () => {
    const appt = await book('Dora', mainId, 8 * 60 + 30);
    await setStatus(appt.id, 'CONFIRMED', reception.token).expect(200);
    await setStatus(appt.id, 'ARRIVED', assistant.token).expect(200);

    await as(
      api().post(`/api/v1/appointments/${appt.id}/undo-arrival`),
      dentist.token,
    ).expect(403);
    const undone = await as(
      api().post(`/api/v1/appointments/${appt.id}/undo-arrival`),
      reception.token,
    ).expect(200);
    expect(undone.body).toMatchObject({ status: 'CONFIRMED', arrivedAt: null });
    await as(
      api().post(`/api/v1/appointments/${appt.id}/undo-arrival`),
      reception.token,
    ).expect(409);

    const events = await raw.auditEvent.findMany({
      where: { tenantId: clinic.tenantId, resourceId: appt.id },
      select: { metadata: true, actorRole: true },
    });
    expect(events).toContainEqual({
      actorRole: 'RECEPTION',
      metadata: {
        reason: 'ARRIVAL_UNDONE',
        status: { from: 'ARRIVED', to: 'CONFIRMED' },
      },
    });
  });

  it('el panel «En clínica» es por sede, sin datos clínicos; el odontólogo ve solo lo suyo', async () => {
    const waiting = await book('Elena', mainId, 9 * 60);
    const seated = await book('Fani', mainId, 9 * 60 + 15, clinic.adminUserId);
    const north = await book('Gabi', northId, 9 * 60 + 30);
    await setStatus(waiting.id, 'ARRIVED', reception.token).expect(200);
    await setStatus(seated.id, 'ARRIVED', reception.token).expect(200);
    await setStatus(seated.id, 'IN_CHAIR', clinic.adminToken).expect(200);
    await setStatus(north.id, 'ARRIVED', reception.token).expect(200);

    const view = await panel(reception.token, mainId).expect(200);
    const body = view.body as InClinicBody;
    expect(body).toMatchObject({
      date: caracasToday(),
      timeZone: TZ,
      scope: 'LOCATION',
    });
    expect(body.waiting.map((i) => i.appointmentId)).toEqual([waiting.id]);
    expect(body.inChair.map((i) => i.appointmentId)).toEqual([seated.id]);
    // Elena tenía cita a las 09:00 y llegó «ahora» (a la hora que corra).
    const late = Date.now() - caracasAt('09:00').getTime();
    expect(body.waiting[0]).toMatchObject({
      patientFirstName: 'Elena',
      providerName: 'Miembro DENTIST',
      punctuality:
        late <= 0 ? 'ON_TIME' : late <= 5 * MIN ? 'LATE' : 'VERY_LATE',
      minutesInStatus: 0,
    });
    expect(body.waiting[0]).not.toHaveProperty('reason');
    expect(JSON.stringify(body)).not.toMatch(/Endodoncia/);

    const northView = await panel(assistant.token, northId).expect(200);
    expect(
      (northView.body as InClinicBody).waiting.map((i) => i.appointmentId),
    ).toEqual([north.id]);

    // El odontólogo: solo sus pacientes (la del sillón es de la titular).
    const mine = await panel(dentist.token, mainId).expect(200);
    expect(mine.body).toMatchObject({ scope: 'MINE' });
    expect(
      (mine.body as InClinicBody).waiting.map((i) => i.appointmentId),
    ).toEqual([waiting.id]);
    expect((mine.body as InClinicBody).inChair).toEqual([]);

    // Sin sede, 400; con la sede de otra clínica, 400; la otra clínica en la
    // suya no ve nada de esta.
    const noLocation = await panel(reception.token, undefined).expect(400);
    expect((noLocation.body as { message: string }).message).toMatch(
      /Elige una sede/,
    );
    await panel(reception.token, otherLocationId).expect(400);
    const otherView = await panel(
      other.adminToken,
      otherLocationId,
      other.host,
    ).expect(200);
    expect(otherView.body).toMatchObject({
      waiting: [],
      inChair: [],
      readyForCheckout: [],
    });
  });

  describe('DX-202: salida del paciente', () => {
    const checklist = (id: string, token: string) =>
      as(api().get(`/api/v1/appointments/${id}/checkout-checklist`), token);

    it('dice qué falta con datos reales; el saldo solo para quien cobra', async () => {
      const appt = await book('Salida', mainId, 60);
      const res = await checklist(appt.id, reception.token).expect(200);
      expect(res.body).toMatchObject({
        appointmentId: appt.id,
        nextAppointmentStart: null,
        recallDueOn: null,
        remindersOptedOut: false,
        balance: { hasOverdue: false },
      });
      const clinical = await checklist(appt.id, dentist.token).expect(200);
      expect((clinical.body as { balance: unknown }).balance).toBeNull();
    });

    // DX-202-bis: lo pendiente de cobro hoy, no solo lo vencido; y la
    // asistente con PAYMENT_REGISTER (DX-090) lo ve como recepción.
    it('el saldo pendiente hoy viaja para quien cobra o tiene PAYMENT_REGISTER', async () => {
      const appt = await book('Salida Saldo', mainId, 30);
      const { patientId } = await raw.appointment.findUniqueOrThrow({
        where: { id: appt.id },
        select: { patientId: true },
      });
      const before = await checklist(appt.id, reception.token).expect(200);
      expect(before.body).toMatchObject({
        balance: { hasOverdue: false },
        pending: [],
      });

      const catalog = await as(
        api().post('/api/v1/catalog/items'),
        clinic.adminToken,
      )
        .send({
          code: 'DX202B',
          kind: 'PROCEDURE',
          labelEs: 'Limpieza DX-202-bis',
          color: '#2A2B3C',
          defaultPrice: 1,
        })
        .expect(201);
      const plan = await as(
        api().post(`/api/v1/patients/${patientId}/treatment-plans`),
        clinic.adminToken,
      )
        // En la moneda del catálogo de la clínica (VES): otra pediría la tasa del día.
        .send({ currency: 'VES' })
        .expect(201);
      const planId = (plan.body as { id: string }).id;
      const item = await as(
        api().post(`/api/v1/treatment-plans/${planId}/items`),
        clinic.adminToken,
      )
        .send({
          toothNumber: '36',
          catalogItemId: (catalog.body as { id: string }).id,
          price: 120,
        })
        .expect(201);
      await as(
        api().patch(
          `/api/v1/treatment-plans/${planId}/items/${(item.body as { id: string }).id}`,
        ),
        clinic.adminToken,
      )
        .send({ status: 'ACCEPTED' })
        .expect(200);

      const due = await checklist(appt.id, reception.token).expect(200);
      expect(due.body).toMatchObject({
        balance: { hasOverdue: false },
        pending: [{ currency: 'VES', amount: 120 }],
      });

      const plain = await checklist(appt.id, assistant.token).expect(200);
      expect(plain.body).toMatchObject({ balance: null, pending: null });
      await raw.clinicMembership.updateMany({
        where: { tenantId: clinic.tenantId, userId: assistant.userId },
        data: { extraPermissions: ['PAYMENT_REGISTER'] },
      });
      try {
        const granted = await checklist(appt.id, assistant.token).expect(200);
        expect(granted.body).toMatchObject({
          balance: { hasOverdue: false },
          pending: [{ currency: 'VES', amount: 120 }],
        });
        // Y puede elegir el plan del abono (`RecordPaymentModal`).
        await as(
          api().get(`/api/v1/patients/${patientId}/billable-plans`),
          assistant.token,
        ).expect(200);
      } finally {
        await raw.clinicMembership.updateMany({
          where: { tenantId: clinic.tenantId, userId: assistant.userId },
          data: { extraPermissions: [] },
        });
      }
      await as(
        api().get(`/api/v1/patients/${patientId}/billable-plans`),
        assistant.token,
      ).expect(403);
    });

    it('una cita futura del paciente cuenta; las canceladas no', async () => {
      const appt = await book('Salida Futura', mainId, 120);
      const { patientId } = await raw.appointment.findUniqueOrThrow({
        where: { id: appt.id },
        select: { patientId: true },
      });
      // Mediodía de la sede dentro de 30 días: con `Date.now()` la cita cruzaba la
      // medianoche de Caracas a las 23:30 y daba 422 (como DX-460).
      const start = new Date(caracasAt('12:00').getTime() + 30 * 24 * 60 * MIN);
      const future = await as(
        api().post('/api/v1/appointments'),
        reception.token,
        mainId,
      )
        .send({
          patientId,
          providerId: dentist.userId,
          start: start.toISOString(),
          end: new Date(start.getTime() + 30 * MIN).toISOString(),
        })
        .expect(201);
      const res = await checklist(appt.id, reception.token).expect(200);
      expect(
        (res.body as { nextAppointmentStart: string }).nextAppointmentStart,
      ).toBe(start.toISOString());
      await raw.appointment.update({
        where: { id: (future.body as { id: string }).id },
        data: { status: 'CANCELLED' },
      });
      const after = await checklist(appt.id, reception.token).expect(200);
      expect(
        (after.body as { nextAppointmentStart: unknown }).nextAppointmentStart,
      ).toBeNull();
    });

    it('otra clínica no la ve; completar con pendientes no bloquea y queda en la auditoría', async () => {
      const appt = await book('Salida Cierre', mainId, 180);
      await as(
        api().get(`/api/v1/appointments/${appt.id}/checkout-checklist`),
        other.adminToken,
        undefined,
        other.host,
      ).expect(404);
      await setStatus(appt.id, 'ARRIVED', reception.token).expect(200);
      await setStatus(appt.id, 'IN_CHAIR', dentist.token).expect(200);
      await setStatus(appt.id, 'READY_FOR_CHECKOUT', dentist.token).expect(200);
      await as(api().patch(`/api/v1/appointments/${appt.id}`), reception.token)
        .send({ status: 'COMPLETED', checkoutPending: ['NEXT_VISIT', 'EMAIL'] })
        .expect(200);
      const events = await raw.auditEvent.findMany({
        where: { resourceId: appt.id, tenantId: clinic.tenantId },
      });
      const pending = events.find(
        (e) =>
          (e.metadata as { reason?: string } | null)?.reason ===
          'APPOINTMENT_CHECKOUT_PENDING',
      );
      expect(pending?.metadata).toMatchObject({
        changedFields: ['EMAIL', 'NEXT_VISIT'],
      });
      expect(pending?.actorUserId).toBe(reception.userId);
    });

    it('un código inventado es 400', async () => {
      const appt = await book('Salida Rara', mainId, 240);
      await as(api().patch(`/api/v1/appointments/${appt.id}`), reception.token)
        .send({ status: 'CONFIRMED', checkoutPending: ['OTRO'] })
        .expect(400);
    });
  });

  it('un paciente en la clínica no se puede archivar (su cita está en curso)', async () => {
    const appt = await book('Hilda', mainId, 10 * 60);
    const { patientId } = (
      await as(
        api().get(`/api/v1/appointments/${appt.id}`),
        reception.token,
      ).expect(200)
    ).body as { patientId: string };
    await setStatus(appt.id, 'ARRIVED', reception.token).expect(200);
    await as(
      api().delete(`/api/v1/patients/${patientId}`),
      clinic.adminToken,
    ).expect(409);
  });
  // G1-B (DX-350, spec §4.4/§10): el panel pinta horas con el formato y el
  // reloj de SU sede, que van en la respuesta; sin ellos, 409.
  it('in-clinic view includes locale and hourCycle', async () => {
    const main = await panel(reception.token, mainId).expect(200);
    expect(main.body).toMatchObject({
      timeZone: REGIONAL_CARACAS_FIXTURE.timeZone,
      locale: REGIONAL_CARACAS_FIXTURE.locale,
      hourCycle: 'h23',
    });
    const newYork = await as(api().post('/api/v1/locations'), clinic.adminToken)
      .send(locationBody(REGIONAL_NEW_YORK_FIXTURE, { name: 'Sede Este' }))
      .expect(201);
    const view = await panel(
      clinic.adminToken,
      (newYork.body as { id: string }).id,
    ).expect(200);
    expect(view.body).toMatchObject({
      timeZone: 'America/New_York',
      locale: 'en-US',
      hourCycle: 'h12',
    });
  });

  it('in-clinic for a location with an unsupported locale is 409 LOCATION_LOCALE_REQUIRED', async () => {
    const g1 = (
      await raw.location.create({
        data: locationData(REGIONAL_BERLIN_FIXTURE, {
          tenantId: clinic.tenantId,
          name: 'Sede con formato no soportado',
          locale: UNSUPPORTED_LOCALE,
        }),
      })
    ).id;
    const res = await panel(clinic.adminToken, g1).expect(409);
    expect(res.body).toMatchObject({
      code: 'LOCATION_LOCALE_REQUIRED',
      message:
        'Configura el formato regional y el reloj de la sede y vuelve a intentarlo.',
      locationId: g1,
    });
    // Con una zona no reconocida tampoco: gana el 409 de zona.
    const legacy = await unconfiguredLocationInsert(
      raw,
      clinic.tenantId,
      'Sin configurar',
      REGIONAL_CARACAS_FIXTURE,
    );
    const noZone = await panel(clinic.adminToken, legacy).expect(409);
    expect(noZone.body).toMatchObject({
      code: 'LOCATION_TIMEZONE_REQUIRED',
      locationId: legacy,
    });
  });
});
