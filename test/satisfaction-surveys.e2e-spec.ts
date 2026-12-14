import { INestApplication } from '@nestjs/common';
import { ClinicRole, Prisma, PrismaClient } from '@prisma/client';
import request from 'supertest';
import { App } from 'supertest/types';
import { MAILER } from '../src/modules/notifications/email/domain/ports/mailer.port';
import {
  SURVEY_ALREADY_ANSWERED_MESSAGE,
  SURVEY_LINK_EXPIRED_MESSAGE,
  SURVEY_LINK_NOT_FOUND_MESSAGE,
} from '../src/modules/satisfaction-surveys/application/public-survey.use-cases';
import { SatisfactionSurveySweep } from '../src/modules/satisfaction-surveys/application/survey-sweep';
import { SURVEY_CLOCK } from '../src/modules/satisfaction-surveys/domain/ports/survey-repository.port';
import {
  DELAY_MESSAGE,
  REVIEW_URL_MESSAGE,
  WINDOW_ORDER_MESSAGE,
} from '../src/modules/satisfaction-surveys/domain/survey-settings';
import { SATISFACTION_REPORT_FORBIDDEN_MESSAGE } from '../src/modules/satisfaction-surveys/presentation/satisfaction-report.controller';
import { SURVEY_SETTINGS_FORBIDDEN_MESSAGE } from '../src/modules/satisfaction-surveys/presentation/survey-settings.controller';
import {
  RATE_LIMIT_CONFIG,
  loadRateLimitConfig,
} from '../src/shared/security/rate-limit.config';
import { CapturingMailer } from './support/capture-mailer';
import { createE2eApp } from './support/create-e2e-app';
import {
  type Clinic,
  loginAs,
  registerClinic,
  resetDatabase,
  seedMember,
} from './support/e2e-fixtures';
import { caracas } from './support/quote-funnel-fixtures';
import { fixedSedeDay } from './support/sede-clock';

// DX-171 por HTTP contra Postgres: Ajustes › Encuesta de satisfacción (solo
// ADMIN, validación en español, auditado), el flujo completo cita → envío →
// respuesta → tarea «Detractor», el enlace público (un solo uso, caduca a los
// 7 días, alterado u otra clínica → 404), sin «gating» (el enlace de reseña
// es el mismo para 2 y para 10), el wa.me desde la cita y el informe (solo
// ADMIN, CSV). El reloj de la encuesta es FIJO (SURVEY_CLOCK).
const raw = new PrismaClient<Prisma.PrismaClientOptions>({
  datasources: { db: { url: process.env.DIRECT_URL } },
});

const DAY = fixedSedeDay(1).day;
const COMPLETED = caracas(DAY, '10:00');
const SWEEP = caracas(DAY, '12:30');
const REVIEW = 'https://g.page/r/clinica-altamira/review';
const TOKEN_IN_EMAIL = /\/s\/([A-Za-z0-9_-]{43})/;

const SETTINGS = {
  enabled: true,
  emailEnabled: true,
  whatsappEnabled: true,
  delayHours: 2,
  minIntervalDays: 30,
  sendFromHour: 9,
  sendUntilHour: 19,
  reviewUrl: REVIEW,
};

describe('Encuesta de satisfacción (e2e, DX-171)', () => {
  let app: INestApplication<App>;
  const mailer = new CapturingMailer();
  const clock = { now: SWEEP };
  let a: Clinic;
  let b: Clinic;
  let locationA: string;
  let locationB: string;
  let dentist: { userId: string; token: string };
  let reception: { userId: string; token: string };
  let n = 0;

  const api = () => request(app.getHttpServer());
  const as = (req: request.Test, clinic: Clinic, token = clinic.adminToken) =>
    req
      .set('X-Tenant-Host', clinic.host)
      .set('Authorization', `Bearer ${token}`);
  const publicGet = (token: string, clinic = a) =>
    api()
      .get(`/api/v1/public/satisfaction-surveys/${token}`)
      .set('X-Tenant-Host', clinic.host);
  const publicPost = (token: string, body: object, clinic = a) =>
    api()
      .post(`/api/v1/public/satisfaction-surveys/${token}`)
      .set('X-Tenant-Host', clinic.host)
      .send(body);
  const sweep = () => app.get(SatisfactionSurveySweep).run();

  async function member(clinic: Clinic, role: ClinicRole) {
    const m = await seedMember(raw, clinic, role);
    return {
      userId: m.userId,
      token: await loginAs(app, clinic.host, m.email),
    };
  }

  /** Paciente con una cita COMPLETADA a las 10:00 de ayer (sede de Caracas). */
  async function completedVisit(
    clinic: Clinic,
    locationId: string,
    opts: {
      contactChannel?: 'EMAIL' | 'WHATSAPP';
      phone?: string;
    } = {},
  ) {
    n += 1;
    const email = `paciente-${n}@encuesta-e2e.test`;
    const patient = await raw.patient.create({
      data: {
        tenantId: clinic.tenantId,
        firstName: 'Carmen',
        lastName: `Encuesta ${n}`,
        email,
        phone: opts.phone ?? null,
        contactChannel: opts.contactChannel ?? 'EMAIL',
        birthDate: new Date('1985-07-10T00:00:00Z'),
      },
    });
    const start = new Date(COMPLETED.getTime() - 40 * 60_000 - n * 31 * 60_000);
    const appointment = await raw.appointment.create({
      data: {
        tenantId: clinic.tenantId,
        locationId,
        patientId: patient.id,
        providerId: clinic === a ? dentist.userId : clinic.adminUserId,
        start,
        end: new Date(start.getTime() + 20 * 60_000),
        status: 'COMPLETED',
      },
    });
    // La BD fija completedAt al pasar a COMPLETED: aquí, a mano y sin triggers.
    await raw.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(
        'SET LOCAL session_replication_role = replica',
      );
      await tx.appointment.update({
        where: { id: appointment.id },
        data: { completedAt: COMPLETED },
      });
    });
    return { patientId: patient.id, appointmentId: appointment.id, email };
  }

  async function sentToken(email: string): Promise<string> {
    const match = await mailer.waitFor(email, TOKEN_IN_EMAIL);
    return match[1];
  }

  beforeAll(async () => {
    await resetDatabase(raw);
    app = await createE2eApp({
      override: (builder) => {
        builder.overrideProvider(MAILER).useValue(mailer);
        builder
          .overrideProvider(SURVEY_CLOCK)
          .useValue(() => Promise.resolve(new Date(clock.now)));
        // Muchas peticiones públicas en este spec: la cuota se prueba aparte.
        builder.overrideProvider(RATE_LIMIT_CONFIG).useValue({
          ...loadRateLimitConfig((key) => process.env[key]),
          confirmation: { limit: 1000, ttlMs: 60_000 },
        });
      },
    });
    a = await registerClinic(app, 'dx171-e2e-a');
    b = await registerClinic(app, 'dx171-e2e-b');
    const first = (tenantId: string) =>
      raw.location.findFirstOrThrow({
        where: { tenantId },
        orderBy: { createdAt: 'asc' },
      });
    locationA = (await first(a.tenantId)).id;
    locationB = (await first(b.tenantId)).id;
    dentist = await member(a, ClinicRole.DENTIST);
    reception = await member(a, ClinicRole.RECEPTION);
  });

  afterAll(async () => {
    await app?.close();
    await resetDatabase(raw);
    await raw.$disconnect();
  });

  beforeEach(() => {
    clock.now = SWEEP;
  });

  describe('ajustes por sede', () => {
    it('GET: sin configurar = apagada, 2 h, 30 días, 9–19, sin reseña', async () => {
      const res = await as(
        api().get('/api/v1/satisfaction-survey-settings'),
        a,
      ).expect(200);
      expect(
        (res.body as { locationId: string }[]).find(
          (r) => r.locationId === locationA,
        ),
      ).toEqual({
        locationId: locationA,
        locationName: expect.any(String) as string,
        enabled: false,
        emailEnabled: true,
        whatsappEnabled: true,
        delayHours: 2,
        minIntervalDays: 30,
        sendFromHour: 9,
        sendUntilHour: 19,
        reviewUrl: null,
        updatedAt: null,
      });
    });

    it('solo ADMIN: los demás roles reciben 403 en español', async () => {
      for (const m of [dentist, reception]) {
        const res = await as(
          api().get('/api/v1/satisfaction-survey-settings'),
          a,
          m.token,
        ).expect(403);
        expect((res.body as { message: string }).message).toBe(
          SURVEY_SETTINGS_FORBIDDEN_MESSAGE,
        );
        await as(
          api().put(`/api/v1/satisfaction-survey-settings/${locationA}`),
          a,
          m.token,
        )
          .send(SETTINGS)
          .expect(403);
      }
    });

    it.each([
      [{ delayHours: 0 }, DELAY_MESSAGE],
      [{ sendFromHour: 19, sendUntilHour: 9 }, WINDOW_ORDER_MESSAGE],
      [{ reviewUrl: 'http://inseguro.test/x' }, REVIEW_URL_MESSAGE],
    ])('valida en español: %j', async (patch, message) => {
      const res = await as(
        api().put(`/api/v1/satisfaction-survey-settings/${locationA}`),
        a,
      )
        .send({ ...SETTINGS, ...patch })
        .expect(400);
      expect(JSON.stringify(res.body)).toContain(message);
    });

    it('guardar queda auditado (antes y después); repetir lo mismo no deja evento', async () => {
      const events = () =>
        raw.auditEvent.findMany({
          where: { tenantId: a.tenantId, resourceType: 'CLINIC_SETTINGS' },
        });
      const before = (await events()).length;
      const res = await as(
        api().put(`/api/v1/satisfaction-survey-settings/${locationA}`),
        a,
      )
        .send(SETTINGS)
        .expect(200);
      expect(res.body).toMatchObject({ ...SETTINGS, locationId: locationA });
      const after = await events();
      expect(after).toHaveLength(before + 1);
      expect(after[after.length - 1].metadata).toMatchObject({
        reason: 'SATISFACTION_SURVEY_SETTINGS_UPDATED',
      });
      await as(
        api().put(`/api/v1/satisfaction-survey-settings/${locationA}`),
        a,
      )
        .send(SETTINGS)
        .expect(200);
      expect(await events()).toHaveLength(before + 1);
      // B también la activa (para el token de otra clínica).
      await as(
        api().put(`/api/v1/satisfaction-survey-settings/${locationB}`),
        b,
      )
        .send(SETTINGS)
        .expect(200);
      // Activa desde «ahora» real: las citas del spec, de ayer, cuentan
      // igual porque la activación se fija atrás aquí.
      await raw.locationSatisfactionSurveySettings.updateMany({
        data: { enabledAt: new Date('2026-01-01T00:00:00Z') },
      });
    });
  });

  describe('flujo completo', () => {
    let detractor: Awaited<ReturnType<typeof completedVisit>>;
    let promoter: Awaited<ReturnType<typeof completedVisit>>;
    let detractorToken: string;
    let promoterToken: string;

    beforeAll(async () => {
      detractor = await completedVisit(a, locationA);
      promoter = await completedVisit(a, locationA);
      clock.now = SWEEP;
      await sweep();
      detractorToken = await sentToken(detractor.email);
      promoterToken = await sentToken(promoter.email);
    });

    it('la página muestra solo la clínica y el día de la visita (nada clínico)', async () => {
      const res = await publicGet(detractorToken).expect(200);
      expect(res.body).toEqual({
        clinicName: expect.any(String) as string,
        visitDateLabel: expect.any(String) as string,
        language: 'es',
        expiresAt: new Date(SWEEP.getTime() + 7 * 86_400_000).toISOString(),
        answered: false,
        reviewUrl: null,
      });
      expect(res.headers['cache-control']).toMatch(/no-store/);
    });

    it('sin «gating»: con nota 2 y con nota 10 el enlace de reseña es el mismo', async () => {
      const low = await publicPost(detractorToken, {
        score: 2,
        comment: 'La espera fue muy larga',
      }).expect(200);
      const high = await publicPost(promoterToken, { score: 10 }).expect(200);
      expect(low.body).toEqual({ reviewUrl: REVIEW });
      expect(high.body).toEqual(low.body);
    });

    it('nota 2 → tarea «Detractor» para ADMIN, sin el comentario; la nota 10 no abre tarea', async () => {
      const res = await as(api().get('/api/v1/tasks'), a).expect(200);
      const items = (
        res.body as {
          items: {
            title: string;
            appointmentId: string | null;
            createdById: string | null;
            origin: string;
            assigneeRole: string | null;
            priority: string;
          }[];
        }
      ).items;
      const mine = items.filter(
        (t) => t.appointmentId === detractor.appointmentId,
      );
      expect(mine).toHaveLength(1);
      expect(mine[0]).toMatchObject({
        createdById: null,
        origin: 'SATISFACTION_SURVEY',
        assigneeRole: 'ADMIN',
        priority: 'HIGH',
      });
      expect(mine[0].title).not.toMatch(/espera/i);
      expect(
        items.filter((t) => t.appointmentId === promoter.appointmentId),
      ).toHaveLength(0);
    });

    it('un solo uso: responder otra vez → 409 en español', async () => {
      const res = await publicPost(detractorToken, { score: 9 }).expect(409);
      expect((res.body as { message: string }).message).toBe(
        SURVEY_ALREADY_ANSWERED_MESSAGE,
      );
      const after = await publicGet(detractorToken).expect(200);
      expect(after.body).toMatchObject({ answered: true, reviewUrl: REVIEW });
    });

    // ISOLATION_COVERS: GET /public/satisfaction-surveys/:token
    // ISOLATION_COVERS: POST /public/satisfaction-surveys/:token
    it('alterado, de otra clínica o mal formado → 404 en español', async () => {
      const altered = `${promoterToken.slice(0, -1)}${promoterToken.endsWith('A') ? 'B' : 'A'}`;
      for (const req of [
        publicGet(altered),
        publicGet(promoterToken, b),
        publicPost(promoterToken, { score: 5 }, b),
        publicGet('no-es-un-token'),
      ]) {
        const res = await req.expect(404);
        expect((res.body as { message: string }).message).toBe(
          SURVEY_LINK_NOT_FOUND_MESSAGE,
        );
      }
    });

    it('caducado a los 7 días → 410 en español', async () => {
      const fresh = await completedVisit(a, locationA);
      await sweep();
      const token = await sentToken(fresh.email);
      clock.now = new Date(SWEEP.getTime() + 7 * 86_400_000);
      for (const req of [publicGet(token), publicPost(token, { score: 8 })]) {
        const res = await req.expect(410);
        expect((res.body as { message: string }).message).toBe(
          SURVEY_LINK_EXPIRED_MESSAGE,
        );
      }
    });

    it('nota fuera de rango o comentario de más de 500 → 400', async () => {
      const fresh = await completedVisit(a, locationA);
      await sweep();
      const token = await sentToken(fresh.email);
      await publicPost(token, { score: 11 }).expect(400);
      await publicPost(token, { score: 5, comment: 'x'.repeat(501) }).expect(
        400,
      );
    });
  });

  describe('WhatsApp desde la cita', () => {
    it('queda pendiente; recepción la manda por wa.me (auditado) y el enlace funciona', async () => {
      const visit = await completedVisit(a, locationA, {
        contactChannel: 'WHATSAPP',
        phone: '+584121234567',
      });
      await sweep();
      const status = await as(
        api().get(
          `/api/v1/appointments/${visit.appointmentId}/satisfaction-survey`,
        ),
        a,
        reception.token,
      ).expect(200);
      expect(status.body).toMatchObject({
        status: 'PENDING_WHATSAPP',
        channel: 'WHATSAPP',
        answered: false,
        sentAt: null,
      });
      const first = await as(
        api().post(
          `/api/v1/appointments/${visit.appointmentId}/satisfaction-survey/whatsapp`,
        ),
        a,
        reception.token,
      ).expect(200);
      const body = first.body as {
        status: string;
        whatsappPhone: string;
        whatsappText: string;
      };
      expect(body.status).toBe('SENT');
      expect(body.whatsappPhone).toBe('584121234567');
      const token = TOKEN_IN_EMAIL.exec(body.whatsappText)![1];
      // Reabrir el wa.me da el mismo texto (el mismo enlace).
      const again = await as(
        api().post(
          `/api/v1/appointments/${visit.appointmentId}/satisfaction-survey/whatsapp`,
        ),
        a,
        reception.token,
      ).expect(200);
      expect((again.body as { whatsappText: string }).whatsappText).toBe(
        body.whatsappText,
      );
      const events = await raw.auditEvent.findMany({
        where: {
          tenantId: a.tenantId,
          resourceType: 'APPOINTMENT',
          resourceId: visit.appointmentId,
        },
      });
      expect(
        events.filter(
          (e) =>
            (e.metadata as { reason?: string }).reason ===
            'SATISFACTION_SURVEY_WHATSAPP_SENT',
        ).length,
      ).toBeGreaterThanOrEqual(1);
      expect(JSON.stringify(events)).not.toContain(token);
      await publicGet(token).expect(200);
    });

    // ISOLATION_COVERS: GET /appointments/:id/satisfaction-survey
    // ISOLATION_COVERS: POST /appointments/:id/satisfaction-survey/whatsapp
    it('otra clínica no ve ni manda la encuesta de una cita de A (404)', async () => {
      const visit = await completedVisit(a, locationA);
      await as(
        api().get(
          `/api/v1/appointments/${visit.appointmentId}/satisfaction-survey`,
        ),
        b,
      ).expect(404);
      await as(
        api().post(
          `/api/v1/appointments/${visit.appointmentId}/satisfaction-survey/whatsapp`,
        ),
        b,
      ).expect(404);
    });
  });

  describe('informe «Satisfacción»', () => {
    const query = `from=${DAY}&to=${DAY}`;

    it('solo ADMIN: el odontólogo y recepción reciben 403 en español', async () => {
      for (const m of [dentist, reception]) {
        const res = await as(
          api().get(`/api/v1/reports/satisfaction?${query}`),
          a,
          m.token,
        ).expect(403);
        expect((res.body as { message: string }).message).toBe(
          SATISFACTION_REPORT_FORBIDDEN_MESSAGE,
        );
      }
    });

    it('cuenta las respondidas y lista los comentarios sin el nombre del paciente', async () => {
      const res = await as(
        api().get(`/api/v1/reports/satisfaction?${query}`),
        a,
      ).expect(200);
      const report = res.body as {
        total: { answered: number; detractors: number; promoters: number };
        comments: Record<string, unknown>[];
        byProvider: { providerId: string }[];
      };
      expect(report.total).toMatchObject({
        answered: 2,
        promoters: 1,
        detractors: 1,
      });
      expect(report.comments).toEqual([
        expect.objectContaining({
          score: 2,
          comment: 'La espera fue muy larga',
        }),
      ]);
      expect(JSON.stringify(report.comments)).not.toMatch(/Carmen|Encuesta/);
      expect(report.byProvider.map((p) => p.providerId)).toEqual([
        dentist.userId,
      ]);
      const byOther = await as(
        api().get(
          `/api/v1/reports/satisfaction?${query}&providerId=${a.adminUserId}`,
        ),
        a,
      ).expect(200);
      expect((byOther.body as { total: { sent: number } }).total.sent).toBe(0);
    });

    it('CSV para ADMIN; B con la sede de A → 403 y con un profesional de A, vacío', async () => {
      const csv = await as(
        api().get(`/api/v1/reports/satisfaction.csv?${query}`),
        a,
      ).expect(200);
      expect(csv.headers['content-type']).toMatch(/text\/csv/);
      expect(csv.text).toContain('Satisfacción de pacientes');
      await as(
        api().get(
          `/api/v1/reports/satisfaction?${query}&locationId=${locationA}`,
        ),
        b,
      ).expect(403);
      await as(
        api().get(
          `/api/v1/reports/satisfaction.csv?${query}&locationId=${locationA}`,
        ),
        b,
      ).expect(403);
      for (const path of ['satisfaction', 'satisfaction.csv']) {
        const res = await as(
          api().get(
            `/api/v1/reports/${path}?${query}&providerId=${dentist.userId}`,
          ),
          b,
        ).expect(200);
        if (path === 'satisfaction') {
          expect((res.body as { total: { sent: number } }).total.sent).toBe(0);
        } else {
          expect(res.text).not.toContain('La espera');
        }
      }
    });
  });

  it('la cuota pública por IP devuelve 429 en GET y POST', async () => {
    const limited = await createE2eApp({
      override: (builder) =>
        builder.overrideProvider(RATE_LIMIT_CONFIG).useValue({
          ...loadRateLimitConfig((key) => process.env[key]),
          confirmation: { limit: 2, ttlMs: 60_000 },
        }),
    });
    try {
      for (const method of ['get', 'post'] as const) {
        const req = () =>
          request(limited.getHttpServer())
            [method](`/api/v1/public/satisfaction-surveys/${'z'.repeat(43)}`)
            .set('X-Tenant-Host', a.host)
            .send(method === 'post' ? { score: 5 } : undefined);
        await req().expect(404);
        await req().expect(404);
        await req().expect(429);
      }
    } finally {
      await limited.close();
    }
  });
});
