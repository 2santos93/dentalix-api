import { Test, TestingModule } from '@nestjs/testing';
import { Prisma, PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { AppModule } from '../src/app.module';
import {
  GetRecallFunnelUseCase,
  type RecallFunnelInput,
} from '../src/modules/recall/application/use-cases/get-recall-funnel.use-case';
import { RECALL_CLOCK } from '../src/modules/recall/application/use-cases/recall.use-cases';
import { PrismaService } from '../src/shared/prisma/prisma.service';
import { TenantContextService } from '../src/shared/tenancy/tenant-context.service';
import { resetDatabase } from './support/e2e-fixtures';
import {
  caracas,
  quoteFunnelSeeding,
  type FunnelClinic,
} from './support/quote-funnel-fixtures';
import {
  seedDefaultRecallTypes,
  type DefaultRecallTypes,
} from './support/recall-types';

// DX-391 (C) · el embudo de recall contra Postgres de verdad, como
// `dentalix_app` bajo RLS y con reloj FIJO: qué vencimiento cuenta, qué cita y
// qué contacto son de su ciclo, la historia que deja el trigger al hacerse el
// control y sus guardas. `owner` (DIRECT_URL) solo siembra y mira.
const owner = new PrismaClient<Prisma.PrismaClientOptions>({
  datasources: { db: { url: process.env.DIRECT_URL } },
});

/** Los recalls vencen el 2026-06-10 (base + 6 meses) salvo que se diga. */
const LAST_DONE = '2025-12-10';
const NOW = caracas('2026-07-15', '12:00');
const PERIOD = { from: '2026-06-01', to: '2026-06-30' };
const date = (day: string) => new Date(`${day}T00:00:00Z`);

describe('DX-391 · embudo de recall (int)', () => {
  const seed = quoteFunnelSeeding(owner);
  let app: TestingModule;
  let a: FunnelClinic;
  let b: FunnelClinic;
  let types: DefaultRecallTypes;
  let typesB: DefaultRecallTypes;
  let cleaning: string;
  let n = 0;

  const asApp = <T>(
    tenantId: string,
    fn: (tx: Prisma.TransactionClient) => Promise<T>,
  ) => app.get(PrismaService).runWithTenant(tenantId, fn);
  const funnel = (over: Partial<RecallFunnelInput> = {}, c = a) =>
    app.get(TenantContextService).run(c.tenantId, () =>
      app.get(GetRecallFunnelUseCase).execute({
        ...PERIOD,
        allowedLocationIds: 'ALL',
        ...over,
      }),
    );

  async function recall(
    over: Partial<Prisma.PatientRecallUncheckedCreateInput> = {},
    patient: Partial<Prisma.PatientUncheckedCreateInput> = {},
    c = a,
  ) {
    n += 1;
    const { id: patientId } = await owner.patient.create({
      data: {
        tenantId: c.tenantId,
        firstName: 'Carmen',
        lastName: `Embudo-${n}`,
        ...patient,
      },
    });
    const row = await owner.patientRecall.create({
      data: {
        tenantId: c.tenantId,
        patientId,
        recallTypeId: (c === a ? types : typesB).HYGIENE,
        intervalMonths: 6,
        lastDoneAt: date(LAST_DONE),
        locationId: c.main,
        createdById: c.dentist.userId,
        updatedById: c.dentist.userId,
        ...over,
      },
    });
    return { patientId, recallId: row.id };
  }

  /** Una cita; `created` es el día en que se dio. */
  async function visit(
    patientId: string,
    day: string,
    over: Partial<Prisma.AppointmentUncheckedCreateInput> & {
      created?: string;
    } = {},
  ) {
    const { created, ...data } = over;
    const start = caracas(day, '10:00');
    return owner.appointment.create({
      data: {
        tenantId: a.tenantId,
        locationId: a.main,
        patientId,
        providerId: randomUUID(),
        appointmentTypeId: cleaning,
        start,
        end: new Date(start.getTime() + 30 * 60_000),
        createdAt: caracas(created ?? day, '09:00'),
        ...data,
      },
    });
  }

  /** Un contacto con su fecha (la pone un trigger: aquí, apagado). */
  async function contact(
    r: { patientId: string; recallId: string },
    day: string,
    over: Partial<Prisma.RecallContactUncheckedCreateInput> = {},
  ) {
    await owner.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(
        'SET LOCAL session_replication_role = replica',
      );
      await tx.recallContact.create({
        data: {
          tenantId: a.tenantId,
          ...r,
          locationId: a.main,
          channel: 'CALL',
          outcome: 'NO_ANSWER',
          authorId: a.dentist.userId,
          createdAt: caracas(day, '09:00'),
          ...over,
        },
      });
    });
  }

  /** Se hizo el control: el reloj avanza, como lo hace la API. */
  const done = (recallId: string, day: string) =>
    asApp(a.tenantId, (tx) =>
      tx.patientRecall.updateMany({
        where: { id: recallId },
        data: { lastDoneAt: date(day) },
      }),
    );

  const history = (recallId: string) =>
    owner.recallDueHistory.findMany({
      where: { recallId },
      orderBy: { lastDoneAt: 'asc' },
    });

  beforeAll(async () => {
    await resetDatabase(owner);
    a = await seed.clinic('dx391-funnel-a');
    b = await seed.clinic('dx391-funnel-b');
    types = await seedDefaultRecallTypes(owner, a.tenantId);
    typesB = await seedDefaultRecallTypes(owner, b.tenantId);
    cleaning = (
      await owner.appointmentType.create({
        data: {
          tenantId: a.tenantId,
          name: 'Limpieza',
          durationMinutes: 30,
          color: '#0EA5E9',
        },
      })
    ).id;
    await owner.recallType.update({
      where: { id: types.HYGIENE },
      data: { appointmentTypeId: cleaning },
    });
    app = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(RECALL_CLOCK)
      .useValue(() => NOW)
      .compile();
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
    await seed.purge();
    await owner.$disconnect();
  }, 60_000);

  // Cada prueba empieza sin vencimientos en el período.
  beforeEach(async () => {
    await owner.patientRecall.updateMany({ data: { active: false } });
    await owner.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(
        'SET LOCAL session_replication_role = replica',
      );
      await tx.$executeRaw`DELETE FROM "recall_due_history"`;
    });
  });

  it('vencidos → contactados → reservados → atendidos, y la prerreserva; el atendido sigue contando aunque su recall ya venza más adelante', async () => {
    // Solo contactado.
    await contact(await recall(), '2026-06-12');
    // Contactado, reservado y atendido: su recall ya es del ciclo siguiente.
    const full = await recall();
    await contact(full, '2026-06-12');
    await visit(full.patientId, '2026-06-20', {
      created: '2026-06-12',
      status: 'COMPLETED',
    });
    await done(full.recallId, '2026-06-20');
    // La dejó dada al salir del control anterior, sin que nadie lo llamara.
    const pre = await recall();
    await visit(pre.patientId, '2026-06-11', { created: LAST_DONE });
    // «Agendó» en persona: reservado, pero no contactado.
    const walkIn = await recall();
    const appointment = await visit(walkIn.patientId, '2026-07-20', {
      created: '2026-06-15',
    });
    await contact(walkIn, '2026-06-15', {
      channel: 'IN_PERSON',
      outcome: 'BOOKED',
      appointmentId: appointment.id,
    });
    // Cita cancelada, y contacto y cita del ciclo ANTERIOR: solo vencido.
    const none = await recall();
    await visit(none.patientId, '2026-06-18', { status: 'CANCELLED' });
    await visit(none.patientId, LAST_DONE, { status: 'COMPLETED' });
    await contact(none, '2025-12-01');

    const report = await funnel();
    expect(report.totals).toEqual({
      due: 5,
      contacted: 2,
      booked: 3,
      bookedWithoutContact: 2,
      attended: 1,
      prebooked: 1,
      contactRate: 0.4,
      bookingRate: 0.6,
      attendanceRate: 0.2,
      prebookingRate: 0.2,
    });
    expect(report.byType).toEqual([
      expect.objectContaining({ recallTypeId: types.HYGIENE, due: 5 }),
    ]);
  });

  it('no cuentan: el que aún no vence, el inactivo, el de pausa vigente ni el paciente archivado', async () => {
    await recall({ lastDoneAt: date('2026-01-16') }); // vence el 16/07
    await recall({ lastDoneAt: date('2026-01-15') }); // vence hoy: sí
    await recall({ active: false });
    await recall({ disabledUntil: date('2026-08-01') });
    await recall({}, { deletedAt: new Date('2026-06-01T00:00:00Z') });
    const report = await funnel({ to: '2026-12-31' });
    expect(report.totals.due).toBe(1);
    expect(report.totals.contactRate).toBe(0);
  });

  it('con tipo de cita enlazado, otra cita no es la reserva, salvo la del día en que se hizo el control', async () => {
    const other = await recall();
    await visit(other.patientId, '2026-06-15', { appointmentTypeId: null });
    const closing = await recall();
    await visit(closing.patientId, '2026-06-16', {
      appointmentTypeId: null,
      status: 'COMPLETED',
    });
    await done(closing.recallId, '2026-06-16');
    // Sin tipo enlazado vale cualquiera.
    const checkup = await recall({ recallTypeId: types.CHECKUP });
    await visit(checkup.patientId, '2026-06-17', { appointmentTypeId: null });
    const report = await funnel();
    expect(report.totals).toMatchObject({ due: 3, booked: 2, attended: 1 });
    expect(
      Object.fromEntries(report.byType.map((t) => [t.recallTypeId, t.booked])),
    ).toEqual({ [types.HYGIENE]: 1, [types.CHECKUP]: 1 });
    expect((await funnel({ recallTypeId: types.CHECKUP })).totals.due).toBe(1);
  });

  it('por profesional: quien atendió la última visita antes del ciclo; sin visita, aparte y al final', async () => {
    const mine = await recall();
    await visit(mine.patientId, '2025-06-01', {
      status: 'COMPLETED',
      providerId: a.otherDentistId,
    });
    await visit(mine.patientId, LAST_DONE, {
      status: 'COMPLETED',
      providerId: a.dentist.userId,
    });
    await recall();
    const report = await funnel();
    expect(report.byProvider.map((p) => [p.providerId, p.due])).toEqual([
      [a.dentist.userId, 1],
      [null, 1],
    ]);
    expect(report.byProvider[0].providerName).toEqual(expect.any(String));
    expect((await funnel({ providerId: a.dentist.userId })).totals.due).toBe(1);
    expect((await funnel({ providerId: a.otherDentistId })).totals.due).toBe(0);
  });

  it('por sede (la de su última visita), con su meta; con metas distintas la suma no tiene meta', async () => {
    await recall();
    const moved = await recall();
    await visit(moved.patientId, LAST_DONE, {
      status: 'COMPLETED',
      locationId: a.norte,
    });
    await owner.locationRecallSettings.create({
      data: {
        tenantId: a.tenantId,
        locationId: a.norte,
        bookingGoalPercent: 70,
      },
    });
    expect(await funnel({ locationId: a.norte })).toMatchObject({
      totals: { due: 1 },
      bookingGoalPercent: 70,
      restrictedToLocations: false,
    });
    expect(await funnel()).toMatchObject({
      totals: { due: 2 },
      bookingGoalPercent: null,
    });
    expect(await funnel({ allowedLocationIds: [a.norte] })).toMatchObject({
      totals: { due: 1 },
      bookingGoalPercent: 70,
      restrictedToLocations: true,
    });
    await expect(
      funnel({ locationId: a.main, allowedLocationIds: [a.norte] }),
    ).rejects.toThrow('No tienes acceso a esta sede.');
  });

  it('un control deshecho no cuenta dos veces; adelantarse cuenta solo con la cita atendida', async () => {
    const undone = await recall();
    await done(undone.recallId, '2026-06-20');
    await done(undone.recallId, LAST_DONE);
    expect(await history(undone.recallId)).toHaveLength(1);
    expect((await funnel()).totals.due).toBe(1);

    // Cerrados el 01/06, antes de vencer: uno vino; el otro fue corregir.
    for (const came of [true, false]) {
      const early = await recall({ lastDoneAt: date('2026-06-01') });
      if (came) {
        await visit(early.patientId, '2026-06-01', { status: 'COMPLETED' });
      }
      await owner.recallDueHistory.create({
        data: {
          tenantId: a.tenantId,
          ...early,
          recallTypeId: types.HYGIENE,
          locationId: a.main,
          lastDoneAt: date(LAST_DONE),
          dueAt: date('2026-06-10'),
          closedAt: caracas('2026-06-01', '15:00'),
        },
      });
    }
    expect((await funnel()).totals).toMatchObject({ due: 2, attended: 1 });
  });

  it('la historia: solo al avanzar un recall activo; inmutable y de su clínica', async () => {
    const r = await recall({ locationId: a.norte });
    await asApp(a.tenantId, (tx) =>
      tx.patientRecall.updateMany({
        where: { id: r.recallId },
        data: { intervalMonths: 4 },
      }),
    );
    await done(r.recallId, '2025-11-01');
    expect(await history(r.recallId)).toEqual([]);
    await done(r.recallId, '2026-06-20');
    const [row] = await history(r.recallId);
    expect(row).toMatchObject({
      tenantId: a.tenantId,
      patientId: r.patientId,
      recallTypeId: types.HYGIENE,
      locationId: a.norte,
      lastDoneAt: date('2025-11-01'),
      dueAt: date('2026-03-01'),
    });
    const inactive = await recall({ active: false });
    await done(inactive.recallId, '2026-06-20');
    expect(await history(inactive.recallId)).toEqual([]);

    await expect(
      asApp(a.tenantId, (tx) =>
        tx.recallDueHistory.updateMany({ data: { dueAt: date('2026-01-01') } }),
      ),
    ).rejects.toThrow();
    await expect(
      asApp(
        a.tenantId,
        (tx) => tx.$executeRaw`DELETE FROM "recall_due_history"`,
      ),
    ).rejects.toThrow();
    await expect(
      owner.recallDueHistory.updateMany({
        where: { id: row.id },
        data: { dueAt: date('2026-01-01') },
      }),
    ).rejects.toThrow(/no se modifica ni se borra/);
    await expect(
      asApp(b.tenantId, (tx) => tx.recallDueHistory.count()),
    ).resolves.toBe(0);
  });

  it('otra clínica no ve ni suma nada de esta', async () => {
    await recall();
    await recall({}, {}, b);
    expect((await funnel({}, b)).totals.due).toBe(1);
    await expect(funnel({ locationId: a.main }, b)).rejects.toThrow(
      'No tienes acceso a esta sede.',
    );
    expect((await funnel({ recallTypeId: types.HYGIENE }, b)).totals.due).toBe(
      0,
    );
  });
});
