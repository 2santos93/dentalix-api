import { Test, TestingModule } from '@nestjs/testing';
import { Prisma, PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { AppModule } from '../src/app.module';
import { MAILER } from '../src/modules/notifications/email/domain/ports/mailer.port';
import { AnswerPublicSurveyUseCase } from '../src/modules/satisfaction-surveys/application/public-survey.use-cases';
import { GetSatisfactionReportUseCase } from '../src/modules/satisfaction-surveys/application/survey-report.use-case';
import { SatisfactionSurveySweep } from '../src/modules/satisfaction-surveys/application/survey-sweep';
import {
  SURVEY_CLOCK,
  SURVEY_TOKEN_KEY,
} from '../src/modules/satisfaction-surveys/domain/ports/survey-repository.port';
import { surveyToken } from '../src/modules/satisfaction-surveys/domain/survey-token';
import { suppressPatientSurveyCommentsInTx } from '../src/modules/satisfaction-surveys/infrastructure/prisma-survey.repository';
import { PrismaService } from '../src/shared/prisma/prisma.service';
import { TenantContextService } from '../src/shared/tenancy/tenant-context.service';
import { CapturingMailer } from './support/capture-mailer';
import { resetDatabase } from './support/e2e-fixtures';
import {
  caracas,
  quoteFunnelSeeding,
  type FunnelClinic,
} from './support/quote-funnel-fixtures';
import { fixedSedeDay } from './support/sede-clock';

// DX-171 · la encuesta de satisfacción contra Postgres de verdad, con la app
// REAL (AppModule) como `dentalix_app` bajo RLS y un reloj FIJO: RLS FORZADA
// en las tablas nuevas, el barrido idempotente (un envío por cita aunque
// corra dos veces), el intervalo por paciente, las omisiones con motivo, las
// guardas de la BD, la supresión del comentario y el NPS 30 de las 10
// respuestas fijas. `owner` (DIRECT_URL) solo siembra y mira.
const owner = new PrismaClient<Prisma.PrismaClientOptions>({
  datasources: { db: { url: process.env.DIRECT_URL } },
});

// Ayer en la sede (Caracas, UTC−4): completada a las 10:00, el barrido a las
// 12:30 (2 h 30 después, dentro de la franja 9–19).
const DAY = fixedSedeDay(1).day;
const COMPLETED = caracas(DAY, '10:00');
const SWEEP = caracas(DAY, '12:30');

describe('DX-171 · encuesta de satisfacción (int)', () => {
  const clock = { now: SWEEP };
  const mailer = new CapturingMailer();
  const seed = quoteFunnelSeeding(owner);
  let app: TestingModule;
  let a: FunnelClinic;
  let b: FunnelClinic;
  let n = 0;

  const asApp = <T>(
    tenantId: string,
    fn: (tx: Prisma.TransactionClient) => Promise<T>,
  ) => app.get(PrismaService).runWithTenant(tenantId, fn);
  const inTenant = <T>(tenantId: string, fn: () => Promise<T>) =>
    app.get(TenantContextService).run(tenantId, fn);
  const sweep = () => app.get(SatisfactionSurveySweep).run();

  async function settings(
    c: FunnelClinic,
    over: Partial<Prisma.LocationSatisfactionSurveySettingsUncheckedCreateInput> = {},
  ) {
    const data = {
      enabled: true,
      emailEnabled: true,
      whatsappEnabled: true,
      delayHours: 2,
      minIntervalDays: 30,
      sendFromHour: 9,
      sendUntilHour: 19,
      reviewUrl: 'https://g.page/r/clinica-altamira/review',
      enabledAt: new Date('2026-01-01T00:00:00Z'),
      ...over,
    };
    await owner.locationSatisfactionSurveySettings.upsert({
      where: {
        tenantId_locationId: { tenantId: c.tenantId, locationId: c.main },
      },
      create: {
        id: randomUUID(),
        tenantId: c.tenantId,
        locationId: c.main,
        ...data,
      },
      update: data,
    });
  }

  async function patient(
    c: FunnelClinic,
    opts: {
      email?: string | null;
      phone?: string | null;
      contactChannel?: 'EMAIL' | 'WHATSAPP' | 'NONE';
      reminderOptOutAt?: Date | null;
    } = {},
  ): Promise<string> {
    n += 1;
    const created = await owner.patient.create({
      data: {
        tenantId: c.tenantId,
        firstName: 'María',
        lastName: `Encuesta-${n}`,
        email:
          opts.email === undefined
            ? `paciente-${n}-${c.tenantId.slice(0, 6)}@encuesta.test`
            : opts.email,
        phone: opts.phone ?? null,
        contactChannel: opts.contactChannel ?? 'EMAIL',
        reminderOptOutAt: opts.reminderOptOutAt ?? null,
        reminderOptOutSource: opts.reminderOptOutAt ? 'LINK' : null,
        birthDate: new Date('1988-03-15T00:00:00Z'),
      },
    });
    return created.id;
  }

  /** Una cita COMPLETADA a `completedAt` (la BD la fija: aquí, a mano). */
  async function visit(
    c: FunnelClinic,
    patientId: string,
    completedAt = COMPLETED,
  ): Promise<string> {
    n += 1;
    // 20 minutos, cada una 31 antes que la anterior: ni el paciente ni el
    // profesional se solapan.
    const start = new Date(
      completedAt.getTime() - 35 * 60_000 - n * 31 * 60_000,
    );
    const appt = await owner.appointment.create({
      data: {
        tenantId: c.tenantId,
        locationId: c.main,
        patientId,
        providerId: c.dentist.userId,
        start,
        end: new Date(start.getTime() + 20 * 60_000),
        status: 'COMPLETED',
      },
    });
    await seed.withoutTriggers((tx) =>
      tx.appointment.update({
        where: { id: appt.id },
        data: { completedAt },
      }),
    );
    return appt.id;
  }

  const dispatchOf = (appointmentId: string) =>
    owner.satisfactionSurveyDispatch.findMany({ where: { appointmentId } });
  const outboxOf = (ids: string[]) =>
    owner.emailOutbox.count({
      where: { template: 'SATISFACTION_SURVEY', referenceId: { in: ids } },
    });

  async function answer(
    c: FunnelClinic,
    dispatchId: string,
    score: number,
    comment?: string,
  ) {
    const token = surveyToken(app.get(SURVEY_TOKEN_KEY), dispatchId);
    return inTenant(c.tenantId, () =>
      app.get(AnswerPublicSurveyUseCase).execute(token, { score, comment }),
    );
  }

  beforeAll(async () => {
    await resetDatabase(owner);
    a = await seed.clinic('dx171-int-a');
    b = await seed.clinic('dx171-int-b');
    await settings(a);
    await settings(b);
    app = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(SURVEY_CLOCK)
      .useValue(() => Promise.resolve(new Date(clock.now)))
      .overrideProvider(MAILER)
      .useValue(mailer)
      .compile();
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
    await seed.purge();
    await owner.$disconnect();
  }, 60_000);

  beforeEach(() => {
    clock.now = SWEEP;
  });

  it('las tablas nuevas tienen RLS forzada y una clínica no ve las de otra', async () => {
    const rows = await owner.$queryRaw<
      { relname: string; enabled: boolean; forced: boolean }[]
    >`
      SELECT relname, relrowsecurity AS enabled, relforcerowsecurity AS forced
        FROM pg_class
       WHERE relname IN ('location_satisfaction_survey_settings',
                         'satisfaction_survey_dispatches',
                         'satisfaction_survey_responses')
       ORDER BY relname`;
    expect(rows).toEqual([
      {
        relname: 'location_satisfaction_survey_settings',
        enabled: true,
        forced: true,
      },
      {
        relname: 'satisfaction_survey_dispatches',
        enabled: true,
        forced: true,
      },
      { relname: 'satisfaction_survey_responses', enabled: true, forced: true },
    ]);
    const appt = await visit(a, await patient(a));
    await sweep();
    const [d] = await dispatchOf(appt);
    await answer(a, d.id, 9, 'Muy amables');
    const seenByB = await asApp(b.tenantId, async (tx) => ({
      settings: await tx.locationSatisfactionSurveySettings.count({
        where: { tenantId: a.tenantId },
      }),
      dispatches: await tx.satisfactionSurveyDispatch.count({
        where: { appointmentId: appt },
      }),
      responses: await tx.satisfactionSurveyResponse.count({
        where: { dispatchId: d.id },
      }),
    }));
    expect(seenByB).toEqual({ settings: 0, dispatches: 0, responses: 0 });
  });

  it('un solo envío por cita aunque el barrido corra dos veces; un segundo COMPLETED dentro del intervalo no envía nada', async () => {
    const p = await patient(a);
    const first = await visit(a, p);
    await sweep();
    await sweep();
    const rows = await dispatchOf(first);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      status: 'SENT',
      channel: 'EMAIL',
      reason: null,
      language: 'es',
      toGuardian: false,
      sentAt: SWEEP,
      expiresAt: new Date(SWEEP.getTime() + 7 * 86_400_000),
    });
    expect(rows[0].recipientMasked).toMatch(/\*\*\*@encuesta\.test$/);
    expect(rows[0].tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(await outboxOf([rows[0].id])).toBe(1);

    // Otra visita del mismo paciente, completada 1 hora después: dentro de
    // los 30 días → omitida con su motivo y sin email.
    const second = await visit(a, p, new Date(COMPLETED.getTime() + 3_600_000));
    clock.now = new Date(SWEEP.getTime() + 3_600_000);
    await sweep();
    await sweep();
    const skipped = await dispatchOf(second);
    expect(skipped).toHaveLength(1);
    expect(skipped[0]).toMatchObject({
      status: 'SKIPPED',
      reason: 'RECENT_SURVEY',
      channel: null,
      tokenHash: null,
      emailOutboxId: null,
    });
    expect(await outboxOf([skipped[0].id])).toBe(0);
  });

  it('baja de avisos, sin email y canal NONE: omitidas con su motivo; WhatsApp queda pendiente para recepción', async () => {
    const optedOut = await visit(
      a,
      await patient(a, { reminderOptOutAt: new Date('2026-01-01T00:00:00Z') }),
    );
    const noEmail = await visit(a, await patient(a, { email: null }));
    const none = await visit(a, await patient(a, { contactChannel: 'NONE' }));
    const wa = await visit(
      a,
      await patient(a, { contactChannel: 'WHATSAPP', phone: '+584121234567' }),
    );
    await sweep();
    const reasons = await Promise.all(
      [optedOut, noEmail, none].map(async (id) => (await dispatchOf(id))[0]),
    );
    expect(reasons.map((r) => [r.status, r.reason])).toEqual([
      ['SKIPPED', 'OPTED_OUT'],
      ['SKIPPED', 'NO_EMAIL'],
      ['SKIPPED', 'CHANNEL_NONE'],
    ]);
    const [pending] = await dispatchOf(wa);
    expect(pending).toMatchObject({
      status: 'PENDING_WHATSAPP',
      channel: 'WHATSAPP',
      sentAt: null,
      expiresAt: null,
      emailOutboxId: null,
      recipientMasked: '••• 4567',
    });
  });

  it('fuera de la franja de la sede no se decide nada; dentro, sí', async () => {
    const late = caracas(DAY, '17:30');
    const appt = await visit(a, await patient(a), late);
    clock.now = caracas(DAY, '19:30'); // 2 h después, fuera de 9–19
    await sweep();
    expect(await dispatchOf(appt)).toHaveLength(0);
    clock.now = new Date(caracas(DAY, '09:05').getTime() + 86_400_000);
    await sweep();
    expect((await dispatchOf(appt))[0]).toMatchObject({ status: 'SENT' });
  });

  it('guardas: la app no borra envíos ni cambia la nota; solo PENDING_WHATSAPP pasa a SENT', async () => {
    const appt = await visit(a, await patient(a));
    await sweep();
    const [d] = await dispatchOf(appt);
    await answer(a, d.id, 8);
    await expect(
      asApp(
        a.tenantId,
        (tx) =>
          tx.$executeRaw`DELETE FROM "satisfaction_survey_dispatches" WHERE "id" = ${d.id}::uuid`,
      ),
    ).rejects.toThrow();
    await expect(
      asApp(
        a.tenantId,
        (tx) =>
          tx.$executeRaw`UPDATE "satisfaction_survey_responses" SET "score" = 10 WHERE "dispatchId" = ${d.id}::uuid`,
      ),
    ).rejects.toThrow();
    await expect(
      asApp(
        a.tenantId,
        (tx) =>
          tx.$executeRaw`UPDATE "satisfaction_survey_dispatches" SET "status" = 'SKIPPED', "reason" = 'NO_EMAIL' WHERE "id" = ${d.id}::uuid`,
      ),
    ).rejects.toThrow();
  });

  it('una nota ≤ 6 abre la tarea «Detractor» para ADMIN, sin el comentario; la supresión del paciente borra el comentario y conserva la nota', async () => {
    const p = await patient(a);
    const appt = await visit(a, p);
    await sweep();
    const [d] = await dispatchOf(appt);
    const comment = 'Esperé una hora y nadie me avisó';
    expect(await answer(a, d.id, 3, comment)).toEqual({
      reviewUrl: 'https://g.page/r/clinica-altamira/review',
    });
    const tasks = await owner.staffTask.findMany({
      where: { appointmentId: appt },
    });
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({
      assigneeRole: 'ADMIN',
      priority: 'HIGH',
      patientId: p,
      locationId: a.main,
      createdById: null,
    });
    expect(tasks[0].title).not.toContain('Esperé');
    expect(tasks[0].title).toMatch(/3\/10/);

    await asApp(a.tenantId, (tx) =>
      suppressPatientSurveyCommentsInTx(tx, a.tenantId, p),
    );
    const [r] = await owner.satisfactionSurveyResponse.findMany({
      where: { dispatchId: d.id },
    });
    expect(r.comment).toBeNull();
    expect(r.commentSuppressedAt).not.toBeNull();
    expect(r.score).toBe(3);
  });

  it('NPS 30 con 5 promotores, 3 pasivos y 2 detractores, solo ADMIN de la clínica y filtrable por sede', async () => {
    // Clínica limpia: solo estas 10 respuestas en el período.
    const c = await seed.clinic('dx171-int-nps');
    await settings(c);
    const scores = [10, 9, 9, 10, 9, 8, 7, 7, 6, 2];
    const dispatches: string[] = [];
    for (const _ of scores) {
      const appt = await visit(c, await patient(c));
      dispatches.push(appt);
    }
    await sweep();
    for (const [i, apptId] of dispatches.entries()) {
      const [d] = await dispatchOf(apptId);
      await answer(c, d.id, scores[i]);
    }
    const report = await inTenant(c.tenantId, () =>
      app.get(GetSatisfactionReportUseCase).execute({
        from: DAY,
        to: DAY,
        allowedLocationIds: 'ALL',
      }),
    );
    expect(report.total).toEqual({
      sent: 10,
      answered: 10,
      responseRate: 100,
      promoters: 5,
      passives: 3,
      detractors: 2,
      nps: 30,
    });
    expect(report.byProvider).toHaveLength(1);
    expect(report.byProvider[0].nps).toBe(30);
    const otherSede = await inTenant(c.tenantId, () =>
      app.get(GetSatisfactionReportUseCase).execute({
        from: DAY,
        to: DAY,
        locationId: c.norte,
        allowedLocationIds: 'ALL',
      }),
    );
    expect(otherSede.total.sent).toBe(0);
    expect(otherSede.total.nps).toBeNull();
    // B no ve nada de esta clínica.
    const fromB = await inTenant(b.tenantId, () =>
      app.get(GetSatisfactionReportUseCase).execute({
        from: DAY,
        to: DAY,
        providerId: c.dentist.userId,
        allowedLocationIds: 'ALL',
      }),
    );
    expect(fromB.total.sent).toBe(0);
  });
});
