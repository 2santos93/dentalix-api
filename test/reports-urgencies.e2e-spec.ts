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
import { ReportSeeder } from './support/reports-fixtures';
import { TokenService } from '../src/shared/crypto/token.service';
import { SCHEDULE_BLOCK_CLOCK } from '../src/modules/schedule-blocks/application/schedule-block-clock';
import { REPORTS_FORBIDDEN_MESSAGE } from '../src/modules/reports/presentation/locations-comparison.controller';
import {
  URGENCIES_CLOCK,
  URGENCIES_INVALID_PERIOD_MESSAGE,
  URGENCIES_PERIOD_TOO_LONG_MESSAGE,
  type UrgenciesReport,
} from '../src/modules/reports/application/use-cases/get-urgencies.use-case';
import {
  addCivilDays,
  civilDateIn,
  civilWeekday,
  zonedWallTime,
} from '../src/shared/time/civil-day';

/**
 * DX-471-bis · «Urgencias» por HTTP real: la recepción atiende sin cita a un
 * paciente en el hueco reservado, el hueco siguiente pasa vacío y el informe
 * lo cuenta. Una segunda sede con una urgencia sembrada por `raw` para el
 * miembro restringido (DX-089), y los permisos, la validación y otra clínica.
 */
const raw = new PrismaClient<Prisma.PrismaClientOptions>({
  datasources: { db: { url: process.env.DIRECT_URL } },
});

const ZONE = 'America/Caracas';

/** El primer martes a 7 días o más en la sede: siempre futuro. */
function nextTuesday(): string {
  let day = addCivilDays(civilDateIn(new Date(), ZONE), 7);
  while (civilWeekday(day) !== 2) day = addCivilDays(day, 1);
  return day;
}
const TUE = nextTuesday();
const PERIOD = { from: TUE, to: TUE };
const local = (hhmm: string): Date => {
  const [h, m] = hhmm.split(':').map(Number);
  return zonedWallTime(TUE, h * 60 + m, ZONE);
};

interface Body {
  id: string;
  message: string;
}

describe('GET /reports/urgencies (DX-471-bis)', () => {
  let app: INestApplication<App>;
  let a: Clinic;
  let b: Clinic;
  let principal: string;
  let norte: string;
  let dentistId: string;
  let urgentTypeId: string;
  let restrictedAdmin: string;
  let reportNow = local('17:00');
  const tokens: Partial<Record<ClinicRole, string>> = {};

  const api = () => request(app.getHttpServer());
  const as = (req: request.Test, token: string, host = a.host) =>
    req.set('X-Tenant-Host', host).set('Authorization', `Bearer ${token}`);
  const get = (query: object = PERIOD, token = a.adminToken, host = a.host) =>
    as(api().get('/api/v1/reports/urgencies').query(query), token, host);
  const report = async (
    query: object = PERIOD,
    token = a.adminToken,
  ): Promise<UrgenciesReport> =>
    (await get(query, token).expect(200)).body as UrgenciesReport;

  beforeAll(async () => {
    app = await createE2eApp((builder) => {
      builder
        .overrideProvider(SCHEDULE_BLOCK_CLOCK)
        .useValue(() => local('10:00'));
      builder.overrideProvider(URGENCIES_CLOCK).useValue(() => reportNow);
    });
    await resetDatabase(raw);
    a = await registerClinic(app, 'urgencias-a');
    b = await registerClinic(app, 'urgencias-b');
    for (const role of [
      ClinicRole.DENTIST,
      ClinicRole.RECEPTION,
      ClinicRole.ASSISTANT,
    ]) {
      const member = await seedMember(raw, a, role);
      if (role === ClinicRole.DENTIST) dentistId = member.userId;
      tokens[role] = await loginAs(app, a.host, member.email);
    }
    principal = (
      await raw.location.findFirstOrThrow({
        where: { tenantId: a.tenantId },
        orderBy: { createdAt: 'asc' },
        select: { id: true },
      })
    ).id;
    const type = await as(api().post('/api/v1/appointment-types'), a.adminToken)
      .send({
        name: 'Consulta de urgencia',
        durationMinutes: 30,
        color: '#DC2626',
        isUrgent: true,
      })
      .expect(201);
    urgentTypeId = (type.body as Body).id;
    for (const [start, end] of [
      ['15:00', '15:30'],
      ['16:00', '16:30'],
    ]) {
      await as(api().post('/api/v1/schedule-blocks'), tokens.RECEPTION!)
        .send({
          providerId: dentistId,
          locationId: principal,
          start: local(start).toISOString(),
          end: local(end).toISOString(),
          kind: 'RESERVED',
          reservedForTypeIds: [urgentTypeId],
        })
        .expect(201);
    }

    // Sede Norte: una urgencia CON cita ya atendida.
    const seed = new ReportSeeder(raw, a.tenantId);
    norte = await seed.location('Sede Norte');
    await raw.appointment.create({
      data: {
        tenantId: a.tenantId,
        locationId: norte,
        patientId: await seed.patient('Norte'),
        providerId: dentistId,
        appointmentTypeId: urgentTypeId,
        start: local('08:00'),
        end: local('08:30'),
        status: 'COMPLETED',
      },
    });

    // DX-089 no deja restringir a un ADMIN, pero el informe respeta el claim
    // `loc` igual: se firma un token de ADMIN con la sede principal.
    restrictedAdmin = (
      await app.get(TokenService).issue({
        sub: a.adminUserId,
        tenantId: a.tenantId,
        role: ClinicRole.ADMIN,
        loc: [principal],
        tv: 0,
      })
    ).accessToken;
  });

  afterAll(async () => {
    await app.close();
    await resetDatabase(raw);
    await raw.$disconnect();
  });

  it('atender sin cita en el hueco reservado → 1 atendida, 1 usado y 1 perdido', async () => {
    const res = await as(
      api().post('/api/v1/appointments/walk-in'),
      tokens.RECEPTION!,
    )
      .set('X-Location-Id', principal)
      .send({
        newPatient: {
          firstName: 'Lucía',
          lastName: 'Sin Cita',
          phone: '+58 412 555 0101',
        },
        providerId: dentistId,
        triageFlags: ['PAIN', 'SWELLING'],
      })
      .expect(201);
    // En sala todavía no está atendida, pero el hueco ya no pasa vacío.
    expect((await report(PERIOD, restrictedAdmin)).totals).toMatchObject({
      attended: 0,
      slots: { total: 2, used: 1, lost: 1 },
    });
    const { id, patientId } = await raw.appointment.update({
      where: { id: (res.body as Body).id },
      data: { status: 'COMPLETED', preArrivalStatus: null },
      select: { id: true, patientId: true },
    });
    expect(id).toBe((res.body as Body).id);
    await raw.treatmentPlan.create({
      data: {
        tenantId: a.tenantId,
        patientId,
        currency: 'USD',
        status: 'PRESENTED',
        presentedAt: local('16:00'),
        presentedLocationId: principal,
      },
    });

    const r = await report(PERIOD, restrictedAdmin);
    expect(r).toEqual({
      ...PERIOD,
      locationId: null,
      restrictedToLocations: true,
      totals: {
        attended: 1,
        withoutAppointment: 1,
        withAppointment: 0,
        withSignals: 1,
        plan: {
          closed: 0,
          presented: 0,
          rate: null,
          open: 1,
          openPresented: 1,
        },
        slots: {
          total: 2,
          used: 1,
          usedByOtherType: 0,
          released: 0,
          releasedFilled: 0,
          lost: 1,
          usedRate: 0.5,
          releasedRate: 0,
          lostRate: 0.5,
          pending: 0,
        },
      },
      signals: [
        { signal: 'PAIN', count: 1, rate: 1 },
        { signal: 'SWELLING', count: 1, rate: 1 },
      ],
      byLocation: [expect.objectContaining({ locationId: principal })],
    });
    // Agregados: nada que identifique al paciente ni a la cita.
    expect(JSON.stringify(r)).not.toMatch(/Lucía|Sin Cita/);
    expect(JSON.stringify(r)).not.toContain(patientId);
  });

  it('a los 31 días el plazo está cumplido y entra en el %', async () => {
    reportNow = zonedWallTime(addCivilDays(TUE, 31), 0, ZONE);
    const r = await report({ ...PERIOD, locationId: principal });
    reportNow = local('17:00');
    expect(r.totals.plan).toEqual({
      closed: 1,
      presented: 1,
      rate: 1,
      open: 0,
      openPresented: 0,
    });
  });

  describe('sedes (DX-089)', () => {
    it('ADMIN ve todas sus sedes, con y sin cita', async () => {
      const r = await report();
      expect(r.restrictedToLocations).toBe(false);
      expect(r.totals).toMatchObject({
        attended: 2,
        withoutAppointment: 1,
        withAppointment: 1,
      });
      expect(r.byLocation.map((l) => l.locationId).sort()).toEqual(
        [principal, norte].sort(),
      );
    });

    it('un miembro restringido no puede pedir una sede que no es suya (403)', async () => {
      const res = await get(
        { ...PERIOD, locationId: norte },
        restrictedAdmin,
      ).expect(403);
      expect((res.body as Body).message).toBe('No tienes acceso a esta sede.');
    });

    it('una sede de otra clínica es el mismo 403, y B no ve nada de A', async () => {
      const res = await get(
        { ...PERIOD, locationId: principal },
        b.adminToken,
        b.host,
      ).expect(403);
      expect((res.body as Body).message).toBe('No tienes acceso a esta sede.');
      const own = (await get(PERIOD, b.adminToken, b.host).expect(200))
        .body as UrgenciesReport;
      expect(own).toMatchObject({
        totals: { attended: 0, slots: { total: 0, pending: 0 } },
        signals: [],
      });
    });
  });

  describe('permisos', () => {
    it.each([ClinicRole.DENTIST, ClinicRole.RECEPTION, ClinicRole.ASSISTANT])(
      '%s recibe 403 en español',
      async (role) => {
        const res = await get(PERIOD, tokens[role]).expect(403);
        expect((res.body as Body).message).toBe(REPORTS_FORBIDDEN_MESSAGE);
      },
    );

    it('sin sesión, 401', async () => {
      await api()
        .get('/api/v1/reports/urgencies')
        .query(PERIOD)
        .set('X-Tenant-Host', a.host)
        .expect(401);
    });
  });

  it.each([
    [
      { from: '2026-10-31', to: '2026-10-01' },
      URGENCIES_INVALID_PERIOD_MESSAGE,
    ],
    [
      { from: '2025-01-01', to: '2026-01-02' },
      URGENCIES_PERIOD_TOO_LONG_MESSAGE,
    ],
    [{ from: 'ayer', to: TUE }, 'from debe ser una fecha AAAA-MM-DD.'],
    [{ ...PERIOD, locationId: 'x' }, 'locationId debe ser un UUID.'],
  ])('400 en español: %o', async (query, message) => {
    const res = await get(query).expect(400);
    expect(JSON.stringify(res.body)).toContain(message);
  });
});
