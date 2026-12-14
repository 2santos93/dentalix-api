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
import { fixedSedeDay } from './support/sede-clock';
import { STAFF_TASK_MESSAGES } from '../src/modules/staff-tasks/domain/staff-task-rules';
import type { WorkQueuesSummary } from '../src/modules/work-queues/domain/work-queues';

/**
 * DX-201 · Tareas internas por HTTP real. Clínica A (Caracas) con la sede
 * principal y la Norte; recepción restringida a la principal y un odontólogo
 * restringido a la Norte (DX-089); la clínica B, para el aislamiento. Fechas
 * con `fixedSedeDay` (nunca «ahora + N»).
 */

const raw = new PrismaClient<Prisma.PrismaClientOptions>({
  datasources: { db: { url: process.env.DIRECT_URL } },
});

const YESTERDAY = fixedSedeDay(1);
const TOMORROW = fixedSedeDay(-1);

interface TaskBody {
  id: string;
  status: 'OPEN' | 'DONE';
  title: string;
  locationId: string;
  patientId: string | null;
  appointmentId: string | null;
  assigneeUserId: string | null;
  assigneeRole: ClinicRole | null;
  dueOn: string | null;
  dueState: string;
  doneAt: string | null;
  doneById: string | null;
  notes?: { id: string; body: string; authorId: string }[];
}
interface ListBody {
  items: TaskBody[];
  total: number;
  page: number;
  pageSize: number;
}

describe('Tareas internas (DX-201, e2e)', () => {
  let app: INestApplication<App>;
  let a: Clinic;
  let b: Clinic;
  let principal: string;
  let norte: string;
  let patient: string;
  let appointment: string;
  let bPatient: string;
  let bAppointment: string;
  const tokens: Partial<Record<ClinicRole, string>> = {};
  const users: Partial<Record<ClinicRole, string>> = {};
  let dentistNorte: { userId: string; token: string };
  let bDentist: string;

  const api = (clinic: Clinic, token: string, location?: string) => {
    const withHeaders = (req: request.Test) => {
      const r = req
        .set('X-Tenant-Host', clinic.host)
        .set('Authorization', `Bearer ${token}`);
      return location ? r.set('X-Location-Id', location) : r;
    };
    const server = () => request(app.getHttpServer());
    return {
      get: (path: string, query: object = {}) =>
        withHeaders(server().get(`/api/v1${path}`).query(query)),
      post: (path: string, body: object = {}) =>
        withHeaders(server().post(`/api/v1${path}`).send(body)),
      patch: (path: string, body: object) =>
        withHeaders(server().patch(`/api/v1${path}`).send(body)),
      delete: (path: string) => withHeaders(server().delete(`/api/v1${path}`)),
    };
  };
  const A = (role: ClinicRole, location?: string) =>
    api(a, tokens[role]!, location);
  const B = () => api(b, b.adminToken);

  /** Recepción crea, desde la cita, la tarea del rol odontólogo. */
  const fromAppointment = async (title: string) =>
    (
      await A(ClinicRole.RECEPTION)
        .post('/tasks', {
          title,
          assigneeRole: ClinicRole.DENTIST,
          appointmentId: appointment,
          dueOn: YESTERDAY.day,
          priority: 'HIGH',
        })
        .expect(201)
    ).body as TaskBody;

  beforeAll(async () => {
    app = await createE2eApp();
    await resetDatabase(raw);
    a = await registerClinic(app, 'tareas-a');
    b = await registerClinic(app, 'tareas-b');
    principal = (
      await raw.location.findFirstOrThrow({
        where: { tenantId: a.tenantId },
        select: { id: true },
      })
    ).id;
    const seed = new ReportSeeder(raw, a.tenantId);
    norte = await seed.location('Sede Norte');
    tokens.ADMIN = a.adminToken;
    users.ADMIN = a.adminUserId;
    for (const role of [
      ClinicRole.DENTIST,
      ClinicRole.RECEPTION,
      ClinicRole.ASSISTANT,
    ]) {
      const m = await seedMember(raw, a, role);
      users[role] = m.userId;
      tokens[role] = await loginAs(app, a.host, m.email);
    }
    // Recepción solo trabaja en la principal.
    const recep = await raw.clinicMembership.findFirstOrThrow({
      where: { tenantId: a.tenantId, userId: users.RECEPTION },
    });
    await raw.membershipLocation.create({
      data: {
        tenantId: a.tenantId,
        membershipId: recep.id,
        locationId: principal,
      },
    });
    // Las sedes permitidas viajan en la sesión: se vuelve a entrar.
    tokens.RECEPTION = await loginAs(
      app,
      a.host,
      `reception@${a.subdomain}.test`,
    );
    // Un odontólogo solo de la Norte.
    const user = await raw.user.create({
      data: {
        email: `norte@${a.subdomain}.test`,
        passwordHash: (
          await raw.user.findUniqueOrThrow({ where: { id: users.DENTIST } })
        ).passwordHash,
        fullName: 'Dr. Luis Méndez',
        emailVerifiedAt: new Date(),
      },
    });
    const m = await raw.clinicMembership.create({
      data: { tenantId: a.tenantId, userId: user.id, role: ClinicRole.DENTIST },
    });
    await raw.membershipLocation.create({
      data: { tenantId: a.tenantId, membershipId: m.id, locationId: norte },
    });
    dentistNorte = {
      userId: user.id,
      token: await loginAs(app, a.host, `norte@${a.subdomain}.test`),
    };

    patient = await seed.patient('Luisa Fernández');
    appointment = (
      await raw.appointment.create({
        data: {
          tenantId: a.tenantId,
          patientId: patient,
          locationId: principal,
          providerId: users.DENTIST!,
          start: TOMORROW.at,
          end: new Date(TOMORROW.at.getTime() + 30 * 60_000),
          status: 'SCHEDULED',
        },
      })
    ).id;

    const bSeed = new ReportSeeder(raw, b.tenantId);
    bPatient = await bSeed.patient('Pedro Ajeno');
    const bLocation = (
      await raw.location.findFirstOrThrow({
        where: { tenantId: b.tenantId },
        select: { id: true },
      })
    ).id;
    bDentist = (await seedMember(raw, b, ClinicRole.DENTIST)).userId;
    bAppointment = (
      await raw.appointment.create({
        data: {
          tenantId: b.tenantId,
          patientId: bPatient,
          locationId: bLocation,
          providerId: bDentist,
          start: TOMORROW.at,
          end: new Date(TOMORROW.at.getTime() + 30 * 60_000),
          status: 'SCHEDULED',
        },
      })
    ).id;
  }, 120_000);

  afterAll(async () => {
    await app.close();
    await resetDatabase(raw);
    await raw.$disconnect();
  });

  it('el caso del ticket: recepción crea desde la cita la tarea del odontólogo; él la ve en «Mías» y en el contador, la anota y la cierra', async () => {
    const task = await fromAppointment('Llamar con el resultado de la RX');
    expect(task).toMatchObject({
      status: 'OPEN',
      locationId: principal,
      patientId: patient,
      appointmentId: appointment,
      assigneeRole: 'DENTIST',
      dueOn: YESTERDAY.day,
      dueState: 'overdue',
    });

    const mine = (
      await A(ClinicRole.DENTIST).get('/tasks', { mine: 'true' }).expect(200)
    ).body as ListBody;
    expect(mine.items.map((t) => t.id)).toContain(task.id);
    const count = (await A(ClinicRole.DENTIST).get('/tasks/count').expect(200))
      .body as { open: number; overdue: number };
    expect(count.open).toBeGreaterThanOrEqual(1);
    expect(count.overdue).toBeGreaterThanOrEqual(1);
    // «Mi día» cuenta lo mismo que el contador.
    const summary = (
      await A(ClinicRole.DENTIST).get('/work-queues/summary').expect(200)
    ).body as WorkQueuesSummary;
    expect(summary.items.find((i) => i.key === 'STAFF_TASKS')).toMatchObject({
      status: 'OK',
      count: count.open,
    });
    // El icono de la cita en la agenda.
    const flags = (
      await A(ClinicRole.RECEPTION)
        .get('/tasks/appointment-flags', {
          from: new Date(TOMORROW.at.getTime() - 12 * 3_600_000).toISOString(),
          to: new Date(TOMORROW.at.getTime() + 12 * 3_600_000).toISOString(),
        })
        .expect(200)
    ).body as { items: { appointmentId: string; open: number }[] };
    expect(flags.items).toContainEqual({ appointmentId: appointment, open: 1 });

    await A(ClinicRole.DENTIST)
      .post(`/tasks/${task.id}/notes`, { body: 'Llamé; viene el viernes.' })
      .expect(201);
    const done = (
      await A(ClinicRole.DENTIST).post(`/tasks/${task.id}/done`).expect(200)
    ).body as TaskBody;
    expect(done).toMatchObject({ status: 'DONE', doneById: users.DENTIST });
    expect(done.doneAt).not.toBeNull();

    const detail = (
      await A(ClinicRole.RECEPTION).get(`/tasks/${task.id}`).expect(200)
    ).body as TaskBody;
    expect(detail.notes).toEqual([
      expect.objectContaining({
        body: 'Llamé; viene el viernes.',
        authorId: users.DENTIST,
      }),
    ]);
    // Completadas.
    const completed = (
      await A(ClinicRole.RECEPTION)
        .get('/tasks', { status: 'DONE' })
        .expect(200)
    ).body as ListBody;
    expect(completed.items.map((t) => t.id)).toContain(task.id);

    // Reabrir y la auditoría (alta, nota, cierre, reapertura, lecturas).
    await A(ClinicRole.RECEPTION).post(`/tasks/${task.id}/reopen`).expect(200);
    const events = await raw.auditEvent.findMany({
      where: { tenantId: a.tenantId, resourceType: 'STAFF_TASK' },
      orderBy: { occurredAt: 'asc' },
      select: { action: true, metadata: true, resourceId: true },
    });
    const reasons = events
      .filter((e) => e.resourceId === task.id)
      .map((e) => `${e.action} ${(e.metadata as { reason?: string }).reason}`);
    expect(reasons).toEqual([
      'CREATE STAFF_TASK_CREATED',
      'UPDATE STAFF_TASK_NOTE_ADDED',
      'UPDATE STAFF_TASK_DONE',
      'VIEW STAFF_TASK_VIEWED',
      'UPDATE STAFF_TASK_REOPENED',
    ]);
    expect(
      events.some(
        (e) =>
          e.action === 'VIEW' &&
          (e.metadata as { reason?: string }).reason === 'STAFF_TASK_LIST',
      ),
    ).toBe(true);
    expect(JSON.stringify(events)).not.toMatch(/resultado|viernes/);
  });

  it('los cuatro roles usan la bandeja, el contador y los responsables', async () => {
    for (const role of Object.values(ClinicRole)) {
      await A(role).get('/tasks').expect(200);
      await A(role).get('/tasks/count').expect(200);
      const options = (await A(role).get('/tasks/assignees').expect(200))
        .body as { userId: string; fullName: string; role: ClinicRole }[];
      expect(options.length).toBeGreaterThan(0);
    }
  });

  it('valida en español: sin responsable, con los dos, sin título, fecha imposible, sin cambios y cerrar dos veces', async () => {
    const recep = A(ClinicRole.RECEPTION);
    const r1 = await recep
      .post('/tasks', { title: 'Sin responsable' })
      .expect(400);
    expect(JSON.stringify(r1.body)).toContain(
      STAFF_TASK_MESSAGES.assigneeRequired,
    );
    await recep
      .post('/tasks', {
        title: 'Dos',
        assigneeRole: 'DENTIST',
        assigneeUserId: users.DENTIST,
      })
      .expect(400);
    await recep
      .post('/tasks', { title: '', assigneeRole: 'DENTIST' })
      .expect(400);
    await recep
      .post('/tasks', {
        title: 'X',
        assigneeRole: 'DENTIST',
        dueOn: '2027-02-30',
      })
      .expect(400);
    const task = (
      await recep
        .post('/tasks', {
          title: 'Pedir autorización al seguro',
          assigneeRole: 'RECEPTION',
        })
        .expect(201)
    ).body as TaskBody;
    expect(task.locationId).toBe(principal);
    await recep.patch(`/tasks/${task.id}`, {}).expect(400);
    await recep.post(`/tasks/${task.id}/done`).expect(200);
    const again = await recep.post(`/tasks/${task.id}/done`).expect(409);
    expect(JSON.stringify(again.body)).toContain(
      STAFF_TASK_MESSAGES.alreadyDone,
    );
    await recep.patch(`/tasks/${task.id}`, { title: 'Otro' }).expect(409);
    // No hay borrado.
    await recep.delete(`/tasks/${task.id}`).expect(404);
  });

  it('editar: reasignar a una persona elegible y cambiar la fecha', async () => {
    const task = await fromAppointment('Reasignar');
    const edited = (
      await A(ClinicRole.ADMIN)
        .patch(`/tasks/${task.id}`, {
          assigneeUserId: users.ASSISTANT,
          dueOn: TOMORROW.day,
        })
        .expect(200)
    ).body as TaskBody;
    expect(edited).toMatchObject({
      assigneeUserId: users.ASSISTANT,
      assigneeRole: null,
      dueOn: TOMORROW.day,
      dueState: 'upcoming',
    });
    // El de la Norte no trabaja en la principal: no es responsable válido.
    await A(ClinicRole.ADMIN)
      .patch(`/tasks/${task.id}`, { assigneeUserId: dentistNorte.userId })
      .expect(400);
  });

  it('aislamiento por sede (DX-089): el de la Norte no ve ni toca las de la principal; recepción no crea en la Norte', async () => {
    const task = await fromAppointment('De la principal');
    const norteApi = api(a, dentistNorte.token);
    const list = (await norteApi.get('/tasks').expect(200)).body as ListBody;
    expect(list.items.map((t) => t.id)).not.toContain(task.id);
    await norteApi.get(`/tasks/${task.id}`).expect(403);
    await norteApi.post(`/tasks/${task.id}/done`).expect(403);
    await norteApi
      .post(`/tasks/${task.id}/notes`, { body: 'Hola' })
      .expect(403);
    await norteApi
      .patch(`/tasks/${task.id}`, { priority: 'NORMAL' })
      .expect(403);
    await norteApi.get('/tasks', { locationId: principal }).expect(403);
    await norteApi
      .post('/tasks', {
        title: 'Con la cita de la principal',
        assigneeRole: 'DENTIST',
        appointmentId: appointment,
      })
      .expect(403);
    await A(ClinicRole.RECEPTION)
      .post('/tasks', {
        title: 'En la Norte',
        assigneeRole: 'DENTIST',
        locationId: norte,
      })
      .expect(403);
    // Con la cabecera de la Norte, el administrador no ve la de la principal.
    const header = (await A(ClinicRole.ADMIN, norte).get('/tasks').expect(200))
      .body as ListBody;
    expect(header.items.map((t) => t.id)).not.toContain(task.id);
  });

  // ISOLATION_COVERS: GET /tasks/:id
  // ISOLATION_COVERS: PATCH /tasks/:id
  // ISOLATION_COVERS: POST /tasks/:id/notes
  // ISOLATION_COVERS: POST /tasks/:id/done
  // ISOLATION_COVERS: POST /tasks/:id/reopen
  it('aislamiento entre clínicas: B no lee, no escribe ni usa ids de A (404/403/400 sin datos de A)', async () => {
    const task = await fromAppointment('Solo de A');
    const before = await raw.staffTask.findUniqueOrThrow({
      where: { id: task.id },
    });
    for (const res of [
      await B().get(`/tasks/${task.id}`),
      await B().patch(`/tasks/${task.id}`, { title: 'B' }),
      await B().post(`/tasks/${task.id}/notes`, { body: 'B' }),
      await B().post(`/tasks/${task.id}/done`),
      await B().post(`/tasks/${task.id}/reopen`),
    ]) {
      expect(res.status).toBe(404);
      expect(JSON.stringify(res.body)).not.toContain('Solo de A');
    }
    for (const path of ['/tasks', '/tasks/count', '/tasks/assignees']) {
      const res = await B().get(path, { locationId: principal });
      expect(res.status).toBe(403);
    }
    await B()
      .get('/tasks/appointment-flags', {
        locationId: principal,
        from: YESTERDAY.at.toISOString(),
        to: TOMORROW.at.toISOString(),
      })
      .expect(403);
    for (const query of [
      { assigneeUserId: users.DENTIST },
      { patientId: patient },
      { appointmentId: appointment },
    ]) {
      const list = (await B().get('/tasks', query).expect(200))
        .body as ListBody;
      expect(list.items).toEqual([]);
    }
    await B()
      .post('/tasks', {
        title: 'X',
        assigneeRole: 'DENTIST',
        locationId: principal,
      })
      .expect(403);
    await B()
      .post('/tasks', { title: 'X', assigneeUserId: users.DENTIST })
      .expect(400);
    await B()
      .post('/tasks', {
        title: 'X',
        assigneeRole: 'DENTIST',
        patientId: patient,
      })
      .expect(404);
    await B()
      .post('/tasks', {
        title: 'X',
        assigneeRole: 'DENTIST',
        appointmentId: appointment,
      })
      .expect(404);
    // A con ids de B, igual.
    await A(ClinicRole.ADMIN)
      .post('/tasks', {
        title: 'X',
        assigneeRole: 'DENTIST',
        appointmentId: bAppointment,
      })
      .expect(404);
    await A(ClinicRole.ADMIN)
      .patch(`/tasks/${task.id}`, { assigneeUserId: bDentist })
      .expect(400);
    // El token de A en el host de B: 401.
    await request(app.getHttpServer())
      .get('/api/v1/tasks')
      .set('X-Tenant-Host', b.host)
      .set('Authorization', `Bearer ${a.adminToken}`)
      .expect(401);
    expect(
      await raw.staffTask.findUniqueOrThrow({ where: { id: task.id } }),
    ).toEqual(before);
  });

  it('paginación y filtros: estado, responsable y vencimiento', async () => {
    const recep = A(ClinicRole.RECEPTION);
    for (const i of [1, 2, 3]) {
      await recep
        .post('/tasks', {
          title: `Paginada ${i}`,
          assigneeUserId: users.ASSISTANT,
          dueOn: i === 1 ? YESTERDAY.day : TOMORROW.day,
        })
        .expect(201);
    }
    const page = (
      await recep
        .get('/tasks', {
          assigneeUserId: users.ASSISTANT,
          pageSize: 2,
          page: 1,
        })
        .expect(200)
    ).body as ListBody;
    expect(page.items).toHaveLength(2);
    expect(page.total).toBeGreaterThanOrEqual(3);
    const overdue = (
      await recep
        .get('/tasks', { assigneeUserId: users.ASSISTANT, due: 'overdue' })
        .expect(200)
    ).body as ListBody;
    expect(overdue.items.every((t) => t.dueState === 'overdue')).toBe(true);
    expect(overdue.items.map((t) => t.title)).toContain('Paginada 1');
    await recep.get('/tasks', { pageSize: 500 }).expect(400);
  });
});
