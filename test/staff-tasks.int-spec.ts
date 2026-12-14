import { ClinicRole, Prisma, PrismaClient } from '@prisma/client';
import {
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../src/shared/prisma/prisma.service';
import { TenantContextService } from '../src/shared/tenancy/tenant-context.service';
import type { AuditRequestContext } from '../src/modules/audit/domain/audit-request-context';
import { PrismaStaffTaskRepository } from '../src/modules/staff-tasks/infrastructure/prisma-staff-task.repository';
import { StaffTasksUseCases } from '../src/modules/staff-tasks/application/staff-tasks.use-cases';
import { PrismaPatientRepository } from '../src/modules/patients/infrastructure/repositories/prisma-patient.repository';
import { STAFF_TASK_SUPPRESSED_TITLE } from '../src/modules/staff-tasks/domain/staff-task-rules';
import {
  REGIONAL_CARACAS_FIXTURE,
  locationData,
} from './support/location-fixtures';
import { purgeTenantsBySubdomain } from './support/tenant-purge';

// DX-201 · Tareas internas con el caso de uso y el repositorio REALES sobre
// Postgres como dentalix_app (RLS FORCE). `raw` (DIRECT_URL, owner) siembra,
// comprueba y limpia. Reloj fijo: miércoles 17/02/2027 11:00 en Caracas.
const raw = new PrismaClient<Prisma.PrismaClientOptions>({
  datasources: { db: { url: process.env.DIRECT_URL } },
});
const tenantContext = new TenantContextService();
const prisma = new PrismaService(tenantContext);
const repo = new PrismaStaffTaskRepository(prisma, tenantContext);
const NOW = new Date('2027-02-17T15:00:00.000Z');
const TODAY = '2027-02-17';
const uc = new StaffTasksUseCases(repo, tenantContext, () => NOW);

const SUBDOMAIN = 'dx201-tareas';
const OTHER_SUBDOMAIN = 'dx201-tareas-b';
const EMAILS = ['recepcion', 'doctora', 'doctor-norte', 'ajena'].map(
  (u) => `${u}@${SUBDOMAIN}.test`,
);

interface Seeded {
  tenantId: string;
  otherTenantId: string;
  sede: string;
  norte: string;
  otherSede: string;
  recepcion: string;
  doctora: string;
  /** Odontólogo restringido a la Sede Norte (DX-089). */
  doctorNorte: string;
  /** Miembro de la otra clínica. */
  ajena: string;
  patient: string;
  appointment: string;
  otherPatient: string;
}
let s: Seeded;

const actor = (userId: string, role: ClinicRole) => ({ userId, role });
const audit = (
  userId: string,
  role: ClinicRole,
  locationId: string | null = null,
): AuditRequestContext => ({
  tenantId: s.tenantId,
  locationId,
  actor: { userId, role },
  requestId: 'dx201-int',
  ip: null,
  userAgent: null,
});
/** Como un miembro con su cabecera de sede y sus sedes permitidas. */
const as = <T>(
  fn: () => Promise<T>,
  opts: { tenantId?: string; header?: string; allowed?: string[] } = {},
) =>
  tenantContext.run(opts.tenantId ?? s.tenantId, opts.header, fn, opts.allowed);

async function member(
  tenantId: string,
  email: string,
  fullName: string,
  role: ClinicRole,
  locations: string[] = [],
): Promise<string> {
  const user = await raw.user.create({
    data: { email, passwordHash: 'x', fullName },
  });
  const m = await raw.clinicMembership.create({
    data: { tenantId, userId: user.id, role },
  });
  for (const locationId of locations) {
    await raw.membershipLocation.create({
      data: { tenantId, membershipId: m.id, locationId },
    });
  }
  return user.id;
}

async function seed(): Promise<Seeded> {
  const tenant = await raw.tenant.create({
    data: { name: SUBDOMAIN, subdomain: SUBDOMAIN },
  });
  const other = await raw.tenant.create({
    data: { name: OTHER_SUBDOMAIN, subdomain: OTHER_SUBDOMAIN },
  });
  const location = (tenantId: string, name: string) =>
    raw.location
      .create({
        data: locationData(REGIONAL_CARACAS_FIXTURE, { tenantId, name }),
      })
      .then((l) => l.id);
  const sede = await location(tenant.id, 'Sede Chacao');
  const norte = await location(tenant.id, 'Sede Norte');
  const otherSede = await location(other.id, 'Sede Ajena');
  const recepcion = await member(
    tenant.id,
    EMAILS[0],
    'Ana Pérez',
    ClinicRole.RECEPTION,
  );
  const doctora = await member(
    tenant.id,
    EMAILS[1],
    'Dra. Carmen Rojas',
    ClinicRole.DENTIST,
  );
  const doctorNorte = await member(
    tenant.id,
    EMAILS[2],
    'Dr. Luis Méndez',
    ClinicRole.DENTIST,
    [norte],
  );
  const ajena = await member(
    other.id,
    EMAILS[3],
    'Dra. Ajena',
    ClinicRole.DENTIST,
  );
  const patient = await raw.patient.create({
    data: { tenantId: tenant.id, firstName: 'Luisa', lastName: 'Fernández' },
  });
  const start = new Date('2027-02-17T14:00:00.000Z');
  const appointment = await raw.appointment.create({
    data: {
      tenantId: tenant.id,
      patientId: patient.id,
      locationId: sede,
      providerId: doctora,
      start,
      end: new Date(start.getTime() + 30 * 60_000),
      status: 'CONFIRMED',
    },
  });
  const otherPatient = await raw.patient.create({
    data: { tenantId: other.id, firstName: 'Pedro', lastName: 'Ajeno' },
  });
  return {
    tenantId: tenant.id,
    otherTenantId: other.id,
    sede,
    norte,
    otherSede,
    recepcion,
    doctora,
    doctorNorte,
    ajena,
    patient: patient.id,
    appointment: appointment.id,
    otherPatient: otherPatient.id,
  };
}

const eventsOf = (taskId: string) =>
  raw.auditEvent.findMany({
    where: { resourceType: 'STAFF_TASK', resourceId: taskId },
    orderBy: { occurredAt: 'asc' },
    select: {
      action: true,
      metadata: true,
      actorUserId: true,
      patientId: true,
      locationId: true,
    },
  });

/** Recepción crea, desde la cita, la tarea del odontólogo (rol). */
const fromAppointment = (title = 'Llamar con el resultado de la RX') =>
  as(
    () =>
      uc.create(
        {
          title,
          assigneeRole: ClinicRole.DENTIST,
          appointmentId: s.appointment,
          dueOn: TODAY,
          priority: 'HIGH',
        },
        actor(s.recepcion, ClinicRole.RECEPTION),
        audit(s.recepcion, ClinicRole.RECEPTION, s.sede),
      ),
    { header: s.sede },
  );

describe('DX-201 · tareas internas (int)', () => {
  beforeAll(async () => {
    await prisma.onModuleInit();
    await purgeTenantsBySubdomain(raw, [SUBDOMAIN, OTHER_SUBDOMAIN]);
    await raw.user.deleteMany({ where: { email: { in: EMAILS } } });
    s = await seed();
  }, 60_000);

  afterAll(async () => {
    await purgeTenantsBySubdomain(raw, [SUBDOMAIN, OTHER_SUBDOMAIN]);
    await raw.user.deleteMany({ where: { email: { in: EMAILS } } });
    await Promise.all([raw.$disconnect(), prisma.$disconnect()]);
  });

  it('el caso del ticket: recepción crea desde la cita la tarea del odontólogo; la ve en «Mías», la anota y la cierra; todo auditado', async () => {
    const task = await fromAppointment();
    expect(task).toMatchObject({
      status: 'OPEN',
      locationId: s.sede,
      patientId: s.patient,
      appointmentId: s.appointment,
      assigneeRole: ClinicRole.DENTIST,
      assigneeUserId: null,
      dueOn: TODAY,
      dueState: 'today',
      priority: 'HIGH',
    });

    const doctora = actor(s.doctora, ClinicRole.DENTIST);
    const mine = await as(() => uc.list({ mine: true }, doctora));
    expect(mine.items.map((t) => t.id)).toContain(task.id);
    const count = await as(() => uc.countMine({}, doctora));
    expect(count.open).toBeGreaterThanOrEqual(1);
    // Recepción no la tiene en «Mías» (es del rol DENTIST).
    const recep = await as(() =>
      uc.list({ mine: true }, actor(s.recepcion, ClinicRole.RECEPTION)),
    );
    expect(recep.items.map((t) => t.id)).not.toContain(task.id);

    const note = await as(() =>
      uc.addNote(
        task.id,
        'Llamé; la paciente viene el viernes.',
        audit(s.doctora, ClinicRole.DENTIST),
      ),
    );
    const closed = await as(() =>
      uc.setStatus(task.id, 'DONE', audit(s.doctora, ClinicRole.DENTIST)),
    );
    expect(closed).toMatchObject({ status: 'DONE', doneById: s.doctora });
    expect(closed.doneAt).toBeInstanceOf(Date);

    const detail = await as(() => uc.get(task.id));
    expect(detail.notes).toEqual([
      expect.objectContaining({
        id: note.id,
        body: 'Llamé; la paciente viene el viernes.',
        authorId: s.doctora,
      }),
    ]);

    const events = await eventsOf(task.id);
    expect(events.map((e) => e.action)).toEqual(['CREATE', 'UPDATE', 'UPDATE']);
    expect(events.every((e) => e.patientId === s.patient)).toBe(true);
    expect(events[0].metadata).toMatchObject({
      reason: 'STAFF_TASK_CREATED',
    });
    expect(events[1].metadata).toMatchObject({
      reason: 'STAFF_TASK_NOTE_ADDED',
    });
    expect(events[2].metadata).toMatchObject({
      reason: 'STAFF_TASK_DONE',
      statusChange: { from: 'OPEN', to: 'DONE' },
    });
    // Ni el título ni el texto de la nota van a la auditoría.
    expect(JSON.stringify(events)).not.toMatch(/resultado|viernes/);
  });

  it('reabrir: vuelve a OPEN sin quién ni cuándo, auditado; cerrar dos veces es 409', async () => {
    const task = await fromAppointment('Confirmar la autorización del seguro');
    const a = audit(s.recepcion, ClinicRole.RECEPTION);
    await as(() => uc.setStatus(task.id, 'DONE', a));
    await expect(
      as(() => uc.setStatus(task.id, 'DONE', a)),
    ).rejects.toBeInstanceOf(ConflictException);
    const reopened = await as(() => uc.setStatus(task.id, 'OPEN', a));
    expect(reopened).toMatchObject({
      status: 'OPEN',
      doneAt: null,
      doneById: null,
    });
    const events = await eventsOf(task.id);
    expect(events.at(-1)?.metadata).toMatchObject({
      reason: 'STAFF_TASK_REOPENED',
      statusChange: { from: 'DONE', to: 'OPEN' },
    });
  });

  it('asignada a una persona: «Mías» solo para ella; un miembro de otra clínica no es responsable válido', async () => {
    const task = await as(() =>
      uc.create(
        {
          title: 'Revisar el presupuesto de Luisa',
          assigneeUserId: s.doctora,
          patientId: s.patient,
          locationId: s.sede,
        },
        actor(s.recepcion, ClinicRole.RECEPTION),
        audit(s.recepcion, ClinicRole.RECEPTION),
      ),
    );
    const doctora = await as(() =>
      uc.list({ mine: true }, actor(s.doctora, ClinicRole.DENTIST)),
    );
    expect(doctora.items.map((t) => t.id)).toContain(task.id);
    const otro = await as(() =>
      uc.list({ mine: true }, actor(s.doctorNorte, ClinicRole.DENTIST)),
    );
    expect(otro.items.map((t) => t.id)).not.toContain(task.id);

    await expect(
      as(() =>
        uc.create(
          { title: 'X', assigneeUserId: s.ajena, locationId: s.sede },
          actor(s.recepcion, ClinicRole.RECEPTION),
          audit(s.recepcion, ClinicRole.RECEPTION),
        ),
      ),
    ).rejects.toThrow('responsable');
    // El de Norte no puede trabajar en Chacao: tampoco es responsable ahí.
    await expect(
      as(() =>
        uc.create(
          { title: 'X', assigneeUserId: s.doctorNorte, locationId: s.sede },
          actor(s.recepcion, ClinicRole.RECEPTION),
          audit(s.recepcion, ClinicRole.RECEPTION),
        ),
      ),
    ).rejects.toThrow('responsable');
  });

  it('aislamiento por sede (DX-089): el restringido a Norte no ve ni toca las de Chacao', async () => {
    const task = await fromAppointment('Tarea de Chacao');
    const norteOnly = { allowed: [s.norte] };
    const list = await as(
      () => uc.list({}, actor(s.doctorNorte, ClinicRole.DENTIST)),
      norteOnly,
    );
    expect(list.items.map((t) => t.id)).not.toContain(task.id);
    await expect(as(() => uc.get(task.id), norteOnly)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    await expect(
      as(
        () =>
          uc.setStatus(
            task.id,
            'DONE',
            audit(s.doctorNorte, ClinicRole.DENTIST),
          ),
        norteOnly,
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(
      as(
        () =>
          uc.list(
            { locationId: s.sede },
            actor(s.doctorNorte, ClinicRole.DENTIST),
          ),
        norteOnly,
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
    // La cabecera de Norte acota la bandeja de quien puede ver todas.
    const header = await as(
      () => uc.list({}, actor(s.doctora, ClinicRole.DENTIST)),
      { header: s.norte },
    );
    expect(header.items.map((t) => t.id)).not.toContain(task.id);
  });

  it('aislamiento por clínica: la otra clínica no ve, no lee y no escribe; con ids de A, 404', async () => {
    const task = await fromAppointment('Tarea de A');
    const asB = <T>(fn: () => Promise<T>) =>
      as(fn, { tenantId: s.otherTenantId });
    const list = await asB(() =>
      uc.list({}, actor(s.ajena, ClinicRole.DENTIST)),
    );
    expect(list.items).toEqual([]);
    await expect(asB(() => uc.get(task.id))).rejects.toBeInstanceOf(
      NotFoundException,
    );
    await expect(
      asB(() =>
        uc.addNote(task.id, 'Hola', {
          ...audit(s.ajena, ClinicRole.DENTIST),
          tenantId: s.otherTenantId,
        }),
      ),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      asB(() =>
        uc.create(
          {
            title: 'Con la cita de A',
            assigneeRole: ClinicRole.DENTIST,
            appointmentId: s.appointment,
          },
          actor(s.ajena, ClinicRole.DENTIST),
          { ...audit(s.ajena, ClinicRole.DENTIST), tenantId: s.otherTenantId },
        ),
      ),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      as(() =>
        uc.create(
          {
            title: 'Con el paciente de B',
            assigneeRole: ClinicRole.DENTIST,
            patientId: s.otherPatient,
          },
          actor(s.recepcion, ClinicRole.RECEPTION),
          audit(s.recepcion, ClinicRole.RECEPTION),
        ),
      ),
    ).rejects.toBeInstanceOf(NotFoundException);
    // RLS FORCE: como dentalix_app en B, ni una fila de A.
    const rows = await prisma.runWithTenant(s.otherTenantId, (tx) =>
      tx.staffTask.count({ where: { tenantId: s.tenantId } }),
    );
    expect(rows).toBe(0);
  });

  it('paciente archivado: sus tareas dejan de verse (regla de la ficha) y no se crean nuevas', async () => {
    const p = await raw.patient.create({
      data: { tenantId: s.tenantId, firstName: 'Archivada', lastName: 'Ríos' },
    });
    const task = await as(() =>
      uc.create(
        {
          title: 'Llamar a Archivada',
          assigneeRole: ClinicRole.RECEPTION,
          patientId: p.id,
          locationId: s.sede,
        },
        actor(s.recepcion, ClinicRole.RECEPTION),
        audit(s.recepcion, ClinicRole.RECEPTION),
      ),
    );
    await raw.patient.update({
      where: { id: p.id },
      data: { deletedAt: NOW },
    });
    await expect(as(() => uc.get(task.id))).rejects.toBeInstanceOf(
      NotFoundException,
    );
    const list = await as(() =>
      uc.list({}, actor(s.recepcion, ClinicRole.RECEPTION)),
    );
    expect(list.items.map((t) => t.id)).not.toContain(task.id);
    await expect(
      as(() =>
        uc.create(
          {
            title: 'Otra',
            assigneeRole: ClinicRole.RECEPTION,
            patientId: p.id,
          },
          actor(s.recepcion, ClinicRole.RECEPTION),
          audit(s.recepcion, ClinicRole.RECEPTION),
        ),
      ),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('vencimiento en el día de la sede: vencida, de hoy y próxima; filtro y contador de vencidas', async () => {
    const mk = (title: string, dueOn: string) =>
      as(() =>
        uc.create(
          { title, assigneeUserId: s.recepcion, dueOn, locationId: s.norte },
          actor(s.recepcion, ClinicRole.RECEPTION),
          audit(s.recepcion, ClinicRole.RECEPTION),
        ),
      );
    const overdue = await mk('Vencida', '2027-02-16');
    const today = await mk('Hoy', TODAY);
    const later = await mk('Próxima', '2027-02-18');
    expect([overdue.dueState, today.dueState, later.dueState]).toEqual([
      'overdue',
      'today',
      'upcoming',
    ]);
    const recep = actor(s.recepcion, ClinicRole.RECEPTION);
    const onlyOverdue = await as(() =>
      uc.list({ mine: true, due: 'overdue', locationId: s.norte }, recep),
    );
    expect(onlyOverdue.items.map((t) => t.id)).toEqual([overdue.id]);
    const count = await as(() => uc.countMine({ locationId: s.norte }, recep));
    expect(count).toEqual({ open: 3, overdue: 1 });
    // Orden: la que vence antes, primero.
    const all = await as(() =>
      uc.list({ mine: true, locationId: s.norte }, recep),
    );
    expect(all.items.map((t) => t.id)).toEqual([
      overdue.id,
      today.id,
      later.id,
    ]);
    // Paginación.
    const page2 = await as(() =>
      uc.list({ mine: true, locationId: s.norte, pageSize: 2, page: 2 }, recep),
    );
    expect(page2).toMatchObject({ total: 3, page: 2, pageSize: 2 });
    expect(page2.items.map((t) => t.id)).toEqual([later.id]);
  });

  it('iconos de la agenda: la cita con tareas abiertas y cuántas', async () => {
    const flags = await as(() =>
      uc.appointmentFlags({
        from: new Date('2027-02-17T04:00:00.000Z'),
        to: new Date('2027-02-18T04:00:00.000Z'),
      }),
    );
    const mine = flags.items.find((f) => f.appointmentId === s.appointment);
    expect(mine?.open).toBeGreaterThanOrEqual(1);
  });

  it('la base protege: sin DELETE para la app, cerrada no se edita, el hilo no se reescribe', async () => {
    const task = await fromAppointment('Protegida');
    await expect(
      prisma.runWithTenant(s.tenantId, (tx) =>
        tx.staffTask.delete({ where: { id: task.id } }),
      ),
    ).rejects.toThrow();
    const note = await as(() =>
      uc.addNote(
        task.id,
        'Primera nota',
        audit(s.recepcion, ClinicRole.RECEPTION),
      ),
    );
    await expect(
      prisma.runWithTenant(s.tenantId, (tx) =>
        tx.staffTaskNote.update({
          where: { id: note.id },
          data: { body: 'Reescrita' },
        }),
      ),
    ).rejects.toThrow();
    await expect(
      prisma.runWithTenant(s.tenantId, (tx) =>
        tx.staffTaskNote.delete({ where: { id: note.id } }),
      ),
    ).rejects.toThrow();
    // Nace abierta aunque se pida cerrada.
    await expect(
      prisma.runWithTenant(s.tenantId, (tx) =>
        tx.staffTask.create({
          data: {
            tenantId: s.tenantId,
            locationId: s.sede,
            title: 'Cerrada al nacer',
            assigneeRole: ClinicRole.ADMIN,
            createdById: s.recepcion,
            status: 'DONE',
            doneAt: NOW,
            doneById: s.recepcion,
          },
        }),
      ),
    ).rejects.toThrow();
    // Cerrada no cambia de título ni de responsable.
    await as(() =>
      uc.setStatus(task.id, 'DONE', audit(s.recepcion, ClinicRole.RECEPTION)),
    );
    await expect(
      as(() =>
        uc.update(
          task.id,
          { title: 'Otro' },
          audit(s.recepcion, ClinicRole.RECEPTION),
        ),
      ),
    ).rejects.toBeInstanceOf(ConflictException);
    await expect(
      prisma.runWithTenant(s.tenantId, (tx) =>
        tx.staffTask.update({
          where: { id: task.id },
          data: { title: 'Por debajo' },
        }),
      ),
    ).rejects.toThrow();
    // La cita de otro paciente no cuadra (FK compuesta).
    const other = await raw.patient.create({
      data: { tenantId: s.tenantId, firstName: 'Otro', lastName: 'Paciente' },
    });
    await expect(
      prisma.runWithTenant(s.tenantId, (tx) =>
        tx.staffTask.create({
          data: {
            tenantId: s.tenantId,
            locationId: s.sede,
            title: 'Cita cruzada',
            assigneeRole: ClinicRole.ADMIN,
            createdById: s.recepcion,
            patientId: other.id,
            appointmentId: s.appointment,
          },
        }),
      ),
    ).rejects.toThrow();
  });

  it('fusión (DX-266): las tareas del absorbido, con su cita, pasan al conservado sin tocar título ni estado', async () => {
    const kept = await raw.patient.create({
      data: { tenantId: s.tenantId, firstName: 'Conservada', lastName: 'Díaz' },
    });
    const absorbed = await raw.patient.create({
      data: { tenantId: s.tenantId, firstName: 'Conservada', lastName: 'Díaz' },
    });
    const start = new Date('2027-02-20T14:00:00.000Z');
    const appt = await raw.appointment.create({
      data: {
        tenantId: s.tenantId,
        patientId: absorbed.id,
        locationId: s.sede,
        providerId: s.doctora,
        start,
        end: new Date(start.getTime() + 30 * 60_000),
        status: 'SCHEDULED',
      },
    });
    const task = await as(() =>
      uc.create(
        {
          title: 'Confirmar la cita del sábado',
          assigneeRole: ClinicRole.RECEPTION,
          appointmentId: appt.id,
        },
        actor(s.recepcion, ClinicRole.RECEPTION),
        audit(s.recepcion, ClinicRole.RECEPTION),
      ),
    );
    const result = await prisma.runWithTenant(
      s.tenantId,
      (tx) =>
        tx.$queryRaw<{ result: { moved: Record<string, number> } }[]>`
        SELECT dx_merge_patients(${absorbed.id}::uuid, ${kept.id}::uuid,
                                 ${s.recepcion}::uuid) AS result`,
    );
    expect(result[0].result.moved).toMatchObject({
      staff_tasks: 1,
      appointments: 1,
    });
    const after = await raw.staffTask.findUniqueOrThrow({
      where: { id: task.id },
    });
    expect(after).toMatchObject({
      patientId: kept.id,
      appointmentId: appt.id,
      title: 'Confirmar la cita del sábado',
      status: 'OPEN',
    });
  });

  it('retención (DX-039/DX-124): la supresión parcial del paciente retira el título y el hilo de sus tareas y las congela', async () => {
    const p = await raw.patient.create({
      data: {
        tenantId: s.tenantId,
        firstName: 'Suprimida',
        lastName: 'Gómez',
        phone: '4121112233',
      },
    });
    const task = await as(() =>
      uc.create(
        {
          title: 'Llamar a Suprimida por su tratamiento',
          assigneeRole: ClinicRole.RECEPTION,
          patientId: p.id,
          locationId: s.sede,
        },
        actor(s.recepcion, ClinicRole.RECEPTION),
        audit(s.recepcion, ClinicRole.RECEPTION),
      ),
    );
    await as(() =>
      uc.addNote(
        task.id,
        'Dice que prefiere la tarde',
        audit(s.recepcion, ClinicRole.RECEPTION),
      ),
    );
    const unrelated = await fromAppointment('De otra paciente');

    const patients = new PrismaPatientRepository(prisma, tenantContext, {
      platformMinYears: 15,
    });
    await tenantContext.run(s.tenantId, () =>
      patients.partiallySuppress(p.id, {
        reason: 'Solicitud de la paciente sobre sus datos',
        actorId: s.recepcion,
        assertAllowed: () => undefined,
      }),
    );

    const after = await raw.staffTask.findUniqueOrThrow({
      where: { id: task.id },
    });
    expect(after.title).toBe(STAFF_TASK_SUPPRESSED_TITLE);
    expect(after.suppressedAt).toBeInstanceOf(Date);
    expect(await raw.staffTaskNote.count({ where: { taskId: task.id } })).toBe(
      0,
    );
    // Congelada: ni notas, ni cierre, ni edición.
    await expect(
      as(() =>
        uc.addNote(task.id, 'Otra', audit(s.recepcion, ClinicRole.RECEPTION)),
      ),
    ).rejects.toBeInstanceOf(ConflictException);
    await expect(
      as(() =>
        uc.setStatus(task.id, 'DONE', audit(s.recepcion, ClinicRole.RECEPTION)),
      ),
    ).rejects.toBeInstanceOf(ConflictException);
    // Las de otros pacientes, intactas.
    expect(
      (await raw.staffTask.findUniqueOrThrow({ where: { id: unrelated.id } }))
        .title,
    ).toBe('De otra paciente');
  });
});
