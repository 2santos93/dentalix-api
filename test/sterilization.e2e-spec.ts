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
import {
  STERILIZATION_ADMIN_FORBIDDEN_MESSAGE,
  STERILIZATION_FORBIDDEN_MESSAGE,
} from '../src/modules/sterilization/presentation/sterilization.controller';
import { STERILIZATION_MESSAGES } from '../src/modules/sterilization/domain/sterilization-rules';
import { STERILIZATION_CSV_HEADERS } from '../src/modules/sterilization/application/sterilization-export';

/**
 * DX-192 · Libro de esterilización por HTTP real. Clínica A (Caracas) con la
 * sede principal (S1) y la Norte (S2); la clínica B, para el aislamiento de
 * los ids por query y cuerpo (tenant-id-inputs) y de los códigos de etiqueta.
 */

const raw = new PrismaClient<Prisma.PrismaClientOptions>({
  datasources: { db: { url: process.env.DIRECT_URL } },
});

interface LoadBody {
  id: string;
  code: string;
  loadNumber: number;
  status: 'QUARANTINE' | 'RELEASED' | 'REJECTED';
  biologicalResult: string;
  releasable: boolean;
  releaseBlocker: { code: string; message: string } | null;
  locationId: string;
  expiresOn: string;
}
interface UseBody {
  id: string;
  code: string;
  loadNumber: number;
  loadStatus: string;
  loadStartedAt: string;
  appointmentId: string;
  patientId: string;
}

const hoursAgo = (h: number) =>
  new Date(Date.now() - h * 3_600_000).toISOString();
const civilDay = (d: Date) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Caracas' }).format(d);

describe('Libro de esterilización (DX-192, e2e)', () => {
  let app: INestApplication<App>;
  let a: Clinic;
  let b: Clinic;
  let principal: string;
  let norte: string;
  let bLocation: string;
  let patient: string;
  let appointment: string;
  let norteAppointment: string;
  let bAppointment: string;
  let bPatient: string;
  let autoclave: string;
  let load125: LoadBody;
  const tokens: Partial<Record<ClinicRole, string>> = {};

  const api = (clinic: Clinic, token: string) => {
    const auth = (req: request.Test) =>
      req
        .set('X-Tenant-Host', clinic.host)
        .set('Authorization', `Bearer ${token}`);
    const server = () => request(app.getHttpServer());
    return {
      get: (path: string, query: object = {}) =>
        auth(server().get(`/api/v1${path}`).query(query)),
      post: (path: string, body: object = {}) =>
        auth(server().post(`/api/v1${path}`).send(body)),
      put: (path: string, body: object) =>
        auth(server().put(`/api/v1${path}`).send(body)),
      patch: (path: string, body: object) =>
        auth(server().patch(`/api/v1${path}`).send(body)),
    };
  };
  const A = (role: ClinicRole) => api(a, tokens[role]!);
  const B = () => api(b, b.adminToken);
  const binary = (req: request.Test) =>
    req.buffer(true).parse((res, done) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => done(null, Buffer.concat(chunks)));
    });

  const loadBody = (sterilizerId: string, over: object = {}) => ({
    sterilizerId,
    startedAt: hoursAgo(2),
    program: '134 °C · 4 min (envuelto)',
    durationMinutes: 4,
    temperatureC: 134,
    pressureBar: 2.1,
    physicalResult: 'OK',
    chemicalResult: 'OK',
    packageCount: 6,
    contents: 'Kits de exodoncia',
    ...over,
  });
  const createLoad = async (over: object = {}) =>
    (
      await A(ClinicRole.ASSISTANT)
        .post('/sterilization/loads', loadBody(autoclave, over))
        .expect(201)
    ).body as LoadBody;
  const release = async (id: string) =>
    (
      await A(ClinicRole.ASSISTANT)
        .post(`/sterilization/loads/${id}/release`)
        .expect(200)
    ).body as LoadBody;

  let slot = 0;
  const seedAppointment = async (
    tenantId: string,
    patientId: string,
    locationId: string,
    providerId: string,
  ) => {
    const start = new Date(Date.now() + ++slot * 3_600_000);
    return (
      await raw.appointment.create({
        data: {
          tenantId,
          patientId,
          locationId,
          providerId,
          start,
          end: new Date(start.getTime() + 30 * 60_000),
          status: 'SCHEDULED',
        },
      })
    ).id;
  };

  beforeAll(async () => {
    app = await createE2eApp();
    await resetDatabase(raw);
    a = await registerClinic(app, 'esteril-a');
    b = await registerClinic(app, 'esteril-b');
    principal = (
      await raw.location.findFirstOrThrow({
        where: { tenantId: a.tenantId },
        select: { id: true },
      })
    ).id;
    const seed = new ReportSeeder(raw, a.tenantId);
    norte = await seed.location('Sede Norte');
    tokens.ADMIN = a.adminToken;
    const users: Partial<Record<ClinicRole, string>> = {};
    for (const role of [
      ClinicRole.DENTIST,
      ClinicRole.RECEPTION,
      ClinicRole.ASSISTANT,
    ]) {
      const m = await seedMember(raw, a, role);
      users[role] = m.userId;
      tokens[role] = await loginAs(app, a.host, m.email);
    }
    patient = await seed.patient('Fernández');
    appointment = await seedAppointment(
      a.tenantId,
      patient,
      principal,
      users.DENTIST!,
    );
    norteAppointment = await seedAppointment(
      a.tenantId,
      patient,
      norte,
      users.DENTIST!,
    );
    const bSeed = new ReportSeeder(raw, b.tenantId);
    bPatient = await bSeed.patient('Ajeno');
    bLocation = (
      await raw.location.findFirstOrThrow({
        where: { tenantId: b.tenantId },
        select: { id: true },
      })
    ).id;
    const bDentist = (await seedMember(raw, b, ClinicRole.DENTIST)).userId;
    bAppointment = await seedAppointment(
      b.tenantId,
      bPatient,
      bLocation,
      bDentist,
    );
  }, 120_000);

  afterAll(async () => {
    await app.close();
    await resetDatabase(raw);
    await raw.$disconnect();
  });

  it('el caso del ticket: el autoclave sigue la planilla, la asistente registra la carga 125 con 6 paquetes, nace en cuarentena, se libera y se anota en la cita', async () => {
    const created = await A(ClinicRole.ADMIN)
      .post('/sterilization/sterilizers', {
        name: 'Autoclave 1',
        brand: 'W&H',
        model: 'Lisa 22',
        serialNumber: 'VE-0042',
        nextLoadNumber: 125,
      })
      .expect(201);
    expect(created.body).toMatchObject({
      code: 'A1',
      codePrefix: 'S1-A1',
      locationId: principal,
      nextLoadNumber: 125,
      active: true,
    });
    autoclave = (created.body as { id: string }).id;

    load125 = await createLoad();
    expect(load125).toMatchObject({
      code: 'S1-A1-125',
      loadNumber: 125,
      status: 'QUARANTINE',
      biologicalResult: 'NOT_RUN',
      releasable: true,
      releaseBlocker: null,
      locationId: principal,
    });
    // En cuarentena no se usa.
    const early = await A(ClinicRole.DENTIST)
      .post('/sterilization/uses', {
        appointmentId: appointment,
        code: load125.code,
      })
      .expect(409);
    expect(early.body).toMatchObject({
      code: 'LOAD_IN_QUARANTINE',
      message: STERILIZATION_MESSAGES.inQuarantine,
    });

    expect(await release(load125.id)).toMatchObject({ status: 'RELEASED' });
    // Liberada no se edita: rechazarla después es 409.
    await A(ClinicRole.DENTIST)
      .post(`/sterilization/loads/${load125.id}/reject`, { reason: 'Tarde' })
      .expect(409);

    // Escaneado: con minúsculas y espacios.
    const scanned = await A(ClinicRole.DENTIST)
      .get('/sterilization/loads/by-code/s1-a1-125')
      .expect(200);
    expect(scanned.body).toMatchObject({ id: load125.id });

    const use = (
      await A(ClinicRole.DENTIST)
        .post('/sterilization/uses', {
          appointmentId: appointment,
          code: ' S1-A1-125 ',
          packageDescription: 'Kit de exodoncia',
        })
        .expect(201)
    ).body as UseBody;
    expect(use).toMatchObject({
      code: 'S1-A1-125',
      loadNumber: 125,
      loadStatus: 'RELEASED',
      appointmentId: appointment,
      patientId: patient,
    });
    for (const query of [
      { appointmentId: appointment },
      { patientId: patient },
    ]) {
      const list = await A(ClinicRole.ASSISTANT)
        .get('/sterilization/uses', query)
        .expect(200);
      expect((list.body as { items: UseBody[] }).items).toEqual([
        expect.objectContaining({ id: use.id, loadNumber: 125 }),
      ]);
    }
    await A(ClinicRole.ASSISTANT).get('/sterilization/uses').expect(400);

    // El código de la principal en una cita de la Norte: 404.
    const otherSede = await A(ClinicRole.DENTIST)
      .post('/sterilization/uses', {
        appointmentId: norteAppointment,
        code: load125.code,
      })
      .expect(404);
    expect(otherSede.body).toMatchObject({
      code: 'LOAD_NOT_FOUND',
      message: STERILIZATION_MESSAGES.codeNotFound,
    });
    await A(ClinicRole.DENTIST)
      .get('/sterilization/loads/by-code/S1-A1-x')
      .expect(400);

    // El libro: la carga con su número y el aviso de la sede.
    const book = await A(ClinicRole.ASSISTANT)
      .get('/sterilization/loads', { locationId: principal })
      .expect(200);
    expect(book.body).toMatchObject({ total: 1, page: 1 });
    expect((book.body as { items: object[] }).items[0]).toMatchObject({
      code: 'S1-A1-125',
      usesCount: 1,
    });
    expect((book.body as { biWarnings: object[] }).biWarnings).toEqual([
      expect.objectContaining({ locationId: principal, maxDays: 7 }),
    ]);
  });

  it('implantables: no se liberan sin biológico NEGATIVO; un fallo químico rechaza al registrar', async () => {
    const implants = await createLoad({
      containsImplants: true,
      biologicalResult: 'PENDING',
    });
    expect(implants.releaseBlocker).toMatchObject({
      code: 'LOAD_IMPLANTS_NEED_NEGATIVE_BI',
    });
    const blocked = await A(ClinicRole.ASSISTANT)
      .post(`/sterilization/loads/${implants.id}/release`)
      .expect(409);
    expect(blocked.body).toMatchObject({
      code: 'LOAD_IMPLANTS_NEED_NEGATIVE_BI',
      message: STERILIZATION_MESSAGES.implantsNeedNegativeBi,
    });
    await A(ClinicRole.ASSISTANT)
      .post(`/sterilization/loads/${implants.id}/biological-result`, {
        result: 'NEGATIVE',
      })
      .expect(200);
    expect(await release(implants.id)).toMatchObject({ status: 'RELEASED' });

    const failed = await createLoad({ chemicalResult: 'FAIL' });
    expect(failed).toMatchObject({ status: 'REJECTED' });
  });

  it('biológico positivo: rechaza la carga, la lista de afectados es solo de ADMIN y cada lectura queda auditada', async () => {
    const later = await createLoad();
    await release(later.id);
    await A(ClinicRole.ASSISTANT)
      .post('/sterilization/uses', {
        appointmentId: appointment,
        code: later.code,
      })
      .expect(201);
    const positive = await A(ClinicRole.ASSISTANT)
      .post(`/sterilization/loads/${later.id}/biological-result`, {
        result: 'POSITIVE',
      })
      .expect(200);
    expect(positive.body).toMatchObject({
      status: 'REJECTED',
      biologicalResult: 'POSITIVE',
    });
    // Repetir: 409; corregir sin motivo: 400.
    await A(ClinicRole.ASSISTANT)
      .post(`/sterilization/loads/${later.id}/biological-result`, {
        result: 'POSITIVE',
      })
      .expect(409);
    const noReason = await A(ClinicRole.ASSISTANT)
      .post(`/sterilization/loads/${later.id}/biological-result`, {
        result: 'NEGATIVE',
      })
      .expect(400);
    expect(noReason.body).toMatchObject({
      code: 'LOAD_BI_CORRECTION_REASON_REQUIRED',
    });

    for (const role of [ClinicRole.DENTIST, ClinicRole.ASSISTANT]) {
      const denied = await A(role)
        .get(`/sterilization/loads/${later.id}/affected`)
        .expect(403);
      expect((denied.body as { message: string }).message).toBe(
        STERILIZATION_ADMIN_FORBIDDEN_MESSAGE,
      );
    }
    const affected = await A(ClinicRole.ADMIN)
      .get(`/sterilization/loads/${later.id}/affected`)
      .expect(200);
    // El negativo de la carga de implantables cierra la ventana por abajo:
    // la 125 (anterior) no entra.
    expect(
      (affected.body as { window: { afterLoadNumber: number } }).window
        .afterLoadNumber,
    ).toBe(126);
    expect(affected.body).toMatchObject({
      patientsCount: 1,
      appointmentsCount: 1,
    });
    expect((affected.body as { items: object[] }).items).toEqual([
      expect.objectContaining({
        code: later.code,
        patientId: patient,
        patientName: expect.stringContaining('Fernández') as unknown,
      }),
    ]);
    const reads = await raw.auditEvent.count({
      where: {
        tenantId: a.tenantId,
        resourceId: later.id,
        action: 'VIEW',
        patientId: patient,
      },
    });
    expect(reads).toBe(1);
    // Las cargas usadas en la cita reflejan el estado ACTUAL.
    const list = await A(ClinicRole.DENTIST)
      .get('/sterilization/uses', { appointmentId: appointment })
      .expect(200);
    expect(
      (list.body as { items: UseBody[] }).items.find(
        (u) => u.code === later.code,
      ),
    ).toMatchObject({ loadStatus: 'REJECTED' });
  });

  it('roles: recepción no lee el libro; autoclaves y ajuste solo ADMIN', async () => {
    for (const [verb, path, body] of [
      ['get', '/sterilization/loads', undefined],
      ['get', '/sterilization/settings', undefined],
      ['get', '/sterilization/uses', undefined],
      ['post', '/sterilization/loads', {}],
    ] as const) {
      const res =
        verb === 'get'
          ? await A(ClinicRole.RECEPTION).get(path).expect(403)
          : await A(ClinicRole.RECEPTION).post(path, body).expect(403);
      expect((res.body as { message: string }).message).toBe(
        STERILIZATION_FORBIDDEN_MESSAGE,
      );
    }
    for (const role of [ClinicRole.DENTIST, ClinicRole.ASSISTANT]) {
      await A(role)
        .post('/sterilization/sterilizers', { name: 'Autoclave 2' })
        .expect(403);
      await A(role)
        .put('/sterilization/settings', { biologicalIndicatorMaxDays: 5 })
        .expect(403);
    }
    const put = await A(ClinicRole.ADMIN)
      .put('/sterilization/settings', { biologicalIndicatorMaxDays: 5 })
      .expect(200);
    expect(put.body).toEqual({ biologicalIndicatorMaxDays: 5 });
    await A(ClinicRole.ADMIN)
      .put('/sterilization/settings', { biologicalIndicatorMaxDays: 31 })
      .expect(400);
    await A(ClinicRole.ADMIN)
      .put('/sterilization/settings', { biologicalIndicatorMaxDays: 7 })
      .expect(200);
    // Desactivado: no registra cargas.
    const second = await A(ClinicRole.ADMIN)
      .post('/sterilization/sterilizers', {
        name: 'Autoclave 2',
        locationId: norte,
      })
      .expect(201);
    expect(second.body).toMatchObject({ code: 'A1', codePrefix: 'S2-A1' });
    await A(ClinicRole.ADMIN)
      .patch(
        `/sterilization/sterilizers/${(second.body as { id: string }).id}`,
        { active: false },
      )
      .expect(200);
    const inactive = await A(ClinicRole.ASSISTANT)
      .post(
        '/sterilization/loads',
        loadBody((second.body as { id: string }).id),
      )
      .expect(409);
    expect(inactive.body).toMatchObject({ code: 'STERILIZER_INACTIVE' });
  });

  it('aislamiento: los ids y códigos de A en la clínica B son 403 (sede) o 404, nunca datos de A', async () => {
    // Sede de A por query o cuerpo: 403 sin datos.
    await B()
      .get('/sterilization/sterilizers', { locationId: principal })
      .expect(403);
    await B()
      .post('/sterilization/sterilizers', {
        name: 'Intruso',
        locationId: principal,
      })
      .expect(403);
    await B()
      .get('/sterilization/loads', { locationId: principal })
      .expect(403);
    await B()
      .get('/sterilization/loads/export', {
        format: 'csv',
        from: '2026-01-01',
        to: '2026-12-31',
        locationId: principal,
      })
      .expect(403);
    // Autoclave de A: lista vacía, o 404 al registrar.
    const filtered = await B()
      .get('/sterilization/loads', { sterilizerId: autoclave })
      .expect(200);
    expect((filtered.body as { items: object[] }).items).toEqual([]);
    const exported = await B()
      .get('/sterilization/loads/export', {
        format: 'csv',
        from: civilDay(new Date(Date.now() - 86_400_000)),
        to: civilDay(new Date()),
        locationId: bLocation,
        sterilizerId: autoclave,
      })
      .expect(200);
    expect(exported.text).not.toContain('S1-A1-125');
    const notFound = await B()
      .post('/sterilization/loads', loadBody(autoclave))
      .expect(404);
    expect(notFound.body).toMatchObject({ code: 'STERILIZER_NOT_FOUND' });
    // Cita y paciente de A: 404.
    await B()
      .post('/sterilization/uses', {
        appointmentId: appointment,
        code: 'S1-A1-125',
      })
      .expect(404);
    await B()
      .get('/sterilization/uses', { appointmentId: appointment })
      .expect(404);
    await B().get('/sterilization/uses', { patientId: patient }).expect(404);
    // El código de A en B: 404 (B tiene su S1, sin ese autoclave).
    await B().get('/sterilization/loads/by-code/S1-A1-125').expect(404);
    await B()
      .post('/sterilization/uses', {
        appointmentId: bAppointment,
        code: 'S1-A1-125',
      })
      .expect(404);
    void bPatient;
  });

  it('exportación para la inspección: CSV con todas las columnas y PDF, auditadas', async () => {
    const range = {
      from: civilDay(new Date(Date.now() - 2 * 86_400_000)),
      to: civilDay(new Date()),
      locationId: principal,
    };
    const csv = await A(ClinicRole.ASSISTANT)
      .get('/sterilization/loads/export')
      .query({ ...range, format: 'csv' })
      .expect(200);
    expect(csv.headers['content-type']).toMatch(/^text\/csv/);
    expect(csv.headers['content-disposition']).toContain(
      `libro-esterilizacion-${range.from}-${range.to}.csv`,
    );
    const lines = csv.text.replace(/^\uFEFF/, '').split('\r\n');
    expect(lines[0].split(',')).toHaveLength(STERILIZATION_CSV_HEADERS.length);
    expect(csv.text).toContain('S1-A1-125');
    // Sin sede ni cabecera: 400.
    const noSede = await A(ClinicRole.ASSISTANT)
      .get('/sterilization/loads/export')
      .query({ format: 'csv', from: range.from, to: range.to })
      .expect(400);
    expect(noSede.body).toMatchObject({ code: 'LOCATION_REQUIRED' });

    const pdf = await binary(
      A(ClinicRole.ASSISTANT)
        .get('/sterilization/loads/export')
        .query({ ...range, format: 'pdf' }),
    ).expect(200);
    expect(pdf.headers['content-type']).toBe('application/pdf');
    expect((pdf.body as Buffer).subarray(0, 5).toString()).toBe('%PDF-');

    const exports = await raw.auditEvent.count({
      where: {
        tenantId: a.tenantId,
        action: 'EXPORT',
        resourceType: 'STERILIZATION_LOAD',
      },
    });
    expect(exports).toBe(2);
  });
});
