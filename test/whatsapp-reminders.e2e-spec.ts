import { INestApplication } from '@nestjs/common';
import { ClinicRole, Prisma, PrismaClient } from '@prisma/client';
import request from 'supertest';
import { App } from 'supertest/types';
import { createE2eApp } from './support/create-e2e-app';
import {
  Clinic,
  loginAs,
  registerClinic,
  resetDatabase,
  seedMember,
  STAFF_CANCELLATION,
} from './support/e2e-fixtures';
import { JobWorker } from '../src/modules/jobs/application/job-worker.service';
import {
  PLAN_WHATSAPP_SCHEDULE,
  SEND_WHATSAPP_JOB,
} from '../src/modules/whatsapp/application/plan-whatsapp-reminders';
import {
  MESSAGING_PROVIDER,
  MessagingProviderError,
} from '../src/modules/whatsapp/domain/messaging-provider.port';
import { FakeMessagingProvider } from '../src/modules/whatsapp/infrastructure/fake-messaging.provider';
import { signWebhookBody } from '../src/modules/whatsapp/domain/whatsapp-webhook-signature';
import { MONTHLY_CAP_REASON } from '../src/modules/whatsapp/domain/whatsapp-failure';
import { WHATSAPP_SETTINGS_FORBIDDEN_MESSAGE } from '../src/modules/whatsapp/presentation/whatsapp-settings.controller';

// DX-126 en HTTP real con el adaptador falso (WHATSAPP_TRANSPORT=console):
// ajustes del canal y de la sede por rol, el barrido y el envío en el worker
// (exactamente un envío aunque corra dos veces), cancelar y reprogramar
// antes del envío, los botones del webhook firmado (Confirmar, Cancelar,
// Llamarme) con su auditoría de origen WHATSAPP, la firma inválida (401 sin
// cambios), el texto libre, el tope mensual y el fallo del proveedor.
const raw = new PrismaClient<Prisma.PrismaClientOptions>({
  datasources: { db: { url: process.env.DIRECT_URL } },
});

const HOUR = 3_600_000;
const MIN = 60_000;
const PHONE_NUMBER_ID = '106540352242922';
const APP_SECRET = '0123456789abcdef0123456789abcdef';
const VERIFY_TOKEN = 'dentalix-e2e-verify-7f3k9q2m';
const ACCESS_TOKEN = 'EAAGe2eTokenDePruebaNoReal0000Ab12';
const MOBILE = '+584141234567';
const REASON = 'Endodoncia de la muela 36';

interface AppointmentBody {
  id: string;
  status: string;
  callbackRequestedAt: string | null;
  whatsappReplyAt: string | null;
  whatsappReplyText: string | null;
}

interface StatsBody {
  locationId: string;
  sent: number;
  delivered: number;
  read: number;
  failed: number;
  capped: number;
  monthlyCap: number | null;
  capReached: boolean;
  estimatedCostUsd: number;
}

describe('Recordatorios por WhatsApp Business (e2e, DX-126)', () => {
  let app: INestApplication<App>;
  let clinic: Clinic;
  let receptionToken: string;
  let locationId: string;
  let provider: FakeMessagingProvider;

  const api = () => request(app.getHttpServer());
  const as = (req: request.Test, token = clinic.adminToken) =>
    req
      .set('X-Tenant-Host', clinic.host)
      .set('Authorization', `Bearer ${token}`);

  async function createPatient(doc: string, phone = MOBILE): Promise<string> {
    const res = await as(api().post('/api/v1/patients'))
      .send({
        firstName: 'Ana Lucía',
        lastName: 'Pérez',
        docType: 'NATIONAL_ID',
        docNumber: doc,
        sex: 'F',
        phone,
      })
      .expect(201);
    const id = (res.body as { id: string }).id;
    await raw.patient.update({
      where: { id },
      data: {
        contactChannel: 'WHATSAPP',
        whatsappOptInAt: new Date(),
        whatsappOptInSource: 'IN_PERSON',
        phoneE164: phone,
      },
    });
    return id;
  }

  /** Un profesional por cita: las citas del test caen todas a la misma hora. */
  let dentists = 0;
  async function dentist(): Promise<string> {
    dentists += 1;
    const user = await raw.user.create({
      data: {
        email: `dentista${dentists}@dx126-e2e.test`,
        passwordHash: 'x',
        fullName: `Dra. Profesional ${dentists}`,
      },
      select: { id: true },
    });
    await raw.clinicMembership.create({
      data: {
        tenantId: clinic.tenantId,
        userId: user.id,
        role: ClinicRole.DENTIST,
      },
    });
    return user.id;
  }

  async function book(patientId: string, start: Date): Promise<string> {
    const res = await as(api().post('/api/v1/appointments'), receptionToken)
      .send({
        patientId,
        providerId: await dentist(),
        start: start.toISOString(),
        end: new Date(start.getTime() + 30 * MIN).toISOString(),
        reason: REASON,
      })
      .expect(201);
    return (res.body as { id: string }).id;
  }

  async function appointment(id: string): Promise<AppointmentBody> {
    const res = await as(
      api().get(`/api/v1/appointments/${id}`),
      receptionToken,
    ).expect(200);
    return res.body as AppointmentBody;
  }

  /** Un tick del barrido y, adelantados a su hora, los envíos que encoló. */
  async function runWhatsapp(): Promise<void> {
    const worker = app.get(JobWorker);
    await worker.runOnce();
    await raw.jobSchedule.updateMany({
      where: { name: PLAN_WHATSAPP_SCHEDULE },
      data: { nextRunAt: new Date(Date.now() - MIN) },
    });
    await worker.drain();
    await releaseSends();
  }

  async function releaseSends(): Promise<void> {
    await raw.job.updateMany({
      where: { name: SEND_WHATSAPP_JOB, state: 'PENDING' },
      data: { runAt: new Date(Date.now() - MIN) },
    });
    await app.get(JobWorker).drain();
  }

  const outbound = (appointmentId: string) =>
    raw.outboundMessage.findMany({
      where: { appointmentId, channel: 'WHATSAPP' },
      orderBy: { createdAt: 'asc' },
    });

  function webhook(body: unknown, secret = APP_SECRET) {
    const rawBody = JSON.stringify(body);
    return api()
      .post('/api/v1/public/whatsapp/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Hub-Signature-256', signWebhookBody(Buffer.from(rawBody), secret))
      .send(rawBody);
  }

  function value(v: Record<string, unknown>) {
    return {
      object: 'whatsapp_business_account',
      entry: [
        {
          id: '102290129340398',
          changes: [
            {
              field: 'messages',
              value: { metadata: { phone_number_id: PHONE_NUMBER_ID }, ...v },
            },
          ],
        },
      ],
    };
  }

  const button = (payload: string, contextId: string, id: string) =>
    value({
      messages: [
        {
          from: MOBILE.slice(1),
          id,
          type: 'button',
          button: { payload, text: payload },
          context: { id: contextId },
        },
      ],
    });

  /** Una cita a 48 h (más unos minutos, dentro de la ventana) ya recordada. */
  async function remindedAppointment(doc: string, extraMinutes = 5) {
    const patientId = await createPatient(doc);
    const id = await book(
      patientId,
      new Date(Date.now() + 48 * HOUR + extraMinutes * MIN),
    );
    await runWhatsapp();
    const [sent] = await outbound(id);
    expect(sent?.status).toBe('SENT');
    return { id, wamid: sent.providerMessageId! };
  }

  beforeAll(async () => {
    app = await createE2eApp();
    await resetDatabase(raw);
    clinic = await registerClinic(app, 'dx126-e2e');
    const reception = await seedMember(raw, clinic, ClinicRole.RECEPTION);
    receptionToken = await loginAs(app, clinic.host, reception.email);
    await as(api().put('/api/v1/locations/schedule'))
      .send({ ranges: [] })
      .expect(200);
    provider = app.get<FakeMessagingProvider>(MESSAGING_PROVIDER);
    expect(provider).toBeInstanceOf(FakeMessagingProvider);
  });

  beforeEach(() => provider.reset());

  afterAll(async () => {
    await resetDatabase(raw);
    await app.close();
    await raw.$disconnect();
  });

  describe('sin canal configurado (todo como antes)', () => {
    it('el canal sale «no configurado», el panel vacío y ningún WhatsApp aunque el paciente lo prefiera', async () => {
      const channel = await as(api().get('/api/v1/whatsapp/channel')).expect(
        200,
      );
      expect(channel.body).toMatchObject({
        configured: false,
        accessTokenLast4: null,
      });
      const locations = await as(
        api().get('/api/v1/whatsapp/locations'),
      ).expect(200);
      const rows = locations.body as {
        locationId: string;
        enabled: boolean;
        leadHours: number[];
      }[];
      expect(rows.map((r) => [r.enabled, r.leadHours])).toEqual([
        [false, [48, 2]],
      ]);
      locationId = rows[0].locationId;

      const patientId = await createPatient('V-10000001');
      const id = await book(
        patientId,
        new Date(Date.now() + 48 * HOUR + 5 * MIN),
      );
      await runWhatsapp();
      expect(await outbound(id)).toEqual([]);
      expect(provider.sent).toEqual([]);
      // Fuera del resto del spec: con el canal ya activo, esta cita también
      // recibiría el suyo en el barrido siguiente (es lo correcto).
      await raw.appointment.update({
        where: { id },
        data: { deletedAt: new Date() },
      });
      const stats = await as(api().get('/api/v1/whatsapp/stats')).expect(200);
      expect((stats.body as StatsBody[])[0]).toMatchObject({
        sent: 0,
        failed: 0,
        capped: 0,
        capReached: false,
      });
    });

    it('activar una sede sin canal: 409 en español', async () => {
      const res = await as(
        api().put(`/api/v1/whatsapp/locations/${locationId}`),
      )
        .send({ enabled: true, leadHours: [48, 2], monthlyCap: null })
        .expect(409);
      expect((res.body as { message: string }).message).toMatch(
        /canal de WhatsApp/,
      );
    });
  });

  describe('Ajustes del canal', () => {
    it('solo ADMIN: recepción recibe 403 en español', async () => {
      const res = await as(
        api().get('/api/v1/whatsapp/channel'),
        receptionToken,
      ).expect(403);
      expect((res.body as { message: string }).message).toBe(
        WHATSAPP_SETTINGS_FORBIDDEN_MESSAGE,
      );
      await as(api().put('/api/v1/whatsapp/channel'), receptionToken)
        .send({})
        .expect(403);
    });

    it('valida en español y exige los tres secretos al dar de alta', async () => {
      const res = await as(api().put('/api/v1/whatsapp/channel'))
        .send({
          phoneNumberId: PHONE_NUMBER_ID,
          businessAccountId: null,
          displayPhone: null,
          templateName: 'recordatorio_cita',
          templateLanguage: null,
          utilityRateUsd: null,
        })
        .expect(400);
      expect((res.body as { message: string }).message).toMatch(
        /token de acceso, el app secret y el verify token/,
      );
    });

    it('guarda el canal: nunca devuelve los secretos y los guarda cifrados', async () => {
      const res = await as(api().put('/api/v1/whatsapp/channel'))
        .send({
          phoneNumberId: PHONE_NUMBER_ID,
          businessAccountId: '102290129340398',
          displayPhone: '+582125550101',
          templateName: 'recordatorio_cita',
          templateLanguage: null,
          utilityRateUsd: '0.0100',
          accessToken: ACCESS_TOKEN,
          appSecret: APP_SECRET,
          verifyToken: VERIFY_TOKEN,
        })
        .expect(200);
      expect(res.body).toMatchObject({
        configured: true,
        phoneNumberId: PHONE_NUMBER_ID,
        accessTokenLast4: 'Ab12',
        utilityRateUsd: '0.0100',
      });
      const text = JSON.stringify(res.body);
      expect(text).not.toContain(ACCESS_TOKEN);
      expect(text).not.toContain(APP_SECRET);
      expect(text).not.toContain(VERIFY_TOKEN);
      const stored = await raw.whatsappChannel.findUniqueOrThrow({
        where: { tenantId: clinic.tenantId },
      });
      expect(JSON.stringify(stored)).not.toMatch(
        new RegExp(`${ACCESS_TOKEN}|${APP_SECRET}|${VERIFY_TOKEN}`),
      );
      const audit = await raw.auditEvent.findFirst({
        where: { tenantId: clinic.tenantId, resourceType: 'CLINIC_SETTINGS' },
        orderBy: { occurredAt: 'desc' },
      });
      expect(audit?.metadata).toMatchObject({
        reason: 'WHATSAPP_CHANNEL_UPDATED',
      });
      expect(JSON.stringify(audit?.metadata)).not.toContain(ACCESS_TOKEN);
    });

    it('editar sin secretos los conserva', async () => {
      await as(api().put('/api/v1/whatsapp/channel'))
        .send({
          phoneNumberId: PHONE_NUMBER_ID,
          businessAccountId: '102290129340398',
          displayPhone: '+582125550101',
          templateName: 'recordatorio_cita',
          templateLanguage: null,
          utilityRateUsd: '0.0100',
        })
        .expect(200);
      const channel = await as(api().get('/api/v1/whatsapp/channel')).expect(
        200,
      );
      expect(channel.body).toMatchObject({
        configured: true,
        accessTokenLast4: 'Ab12',
      });
    });

    it('alta del webhook (GET): devuelve el challenge solo con el verify token', async () => {
      const ok = await api()
        .get('/api/v1/public/whatsapp/webhook')
        .query({
          'hub.mode': 'subscribe',
          'hub.verify_token': VERIFY_TOKEN,
          'hub.challenge': '1158201444',
        })
        .expect(200);
      expect(ok.text).toBe('1158201444');
      expect(ok.headers['cache-control']).toMatch(/no-store/);
      await api()
        .get('/api/v1/public/whatsapp/webhook')
        .query({
          'hub.mode': 'subscribe',
          'hub.verify_token': 'otro-token-cualquiera',
          'hub.challenge': '1',
        })
        .expect(403);
    });

    it('activa la sede con 48 h y 2 h', async () => {
      const res = await as(
        api().put(`/api/v1/whatsapp/locations/${locationId}`),
      )
        .send({ enabled: true, leadHours: [2, 48], monthlyCap: null })
        .expect(200);
      expect(res.body).toMatchObject({
        enabled: true,
        leadHours: [48, 2],
        monthlyCap: null,
      });
      const bad = await as(
        api().put(`/api/v1/whatsapp/locations/${locationId}`),
      )
        .send({ enabled: true, leadHours: [48], monthlyCap: 0 })
        .expect(400);
      expect(
        (bad.body as { message: string[] | string }).message.toString(),
      ).toMatch(/tope mensual/);
    });
  });

  describe('envío', () => {
    it('una cita a 48 h genera exactamente un envío aunque el trabajo corra dos veces, sin datos clínicos', async () => {
      const patientId = await createPatient('V-10000002');
      const id = await book(
        patientId,
        new Date(Date.now() + 48 * HOUR + 5 * MIN),
      );
      await runWhatsapp();
      await runWhatsapp();
      // El mismo trabajo, ejecutado otra vez a mano (entrega «al menos una vez»).
      await raw.job.updateMany({
        where: {
          name: SEND_WHATSAPP_JOB,
          payload: { path: ['appointmentId'], equals: id },
        },
        data: {
          state: 'PENDING',
          runAt: new Date(Date.now() - MIN),
          attempts: 0,
          finishedAt: null,
        },
      });
      await app.get(JobWorker).drain();

      const rows = await outbound(id);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        status: 'SENT',
        reminderLeadHours: 48,
        recipientMasked: '+58***4567',
        payload: null,
        costCategory: 'UTILITY',
      });
      expect(Number(rows[0].costEstimateUsd)).toBe(0.01);
      expect(rows[0].recipientHash).toMatch(/^[0-9a-f]{64}$/);
      expect(rows[0].confirmationId).not.toBeNull();
      const mine = provider.sent.filter(
        (m) => m.providerMessageId === rows[0].providerMessageId,
      );
      expect(mine).toHaveLength(1);
      expect(provider.sent).toHaveLength(1);
      const message = JSON.stringify(mine[0].message);
      expect(message).not.toContain('Endodoncia');
      expect(message).not.toContain('Profesional');
      expect(mine[0].message).toMatchObject({
        to: MOBILE,
        templateName: 'recordatorio_cita',
        bodyParams: [
          'Ana Lucía',
          expect.any(String),
          expect.any(String),
          expect.any(String),
        ],
      });
    });

    it('cancelada antes de la hora de envío: no sale', async () => {
      const patientId = await createPatient('V-10000003');
      const id = await book(
        patientId,
        new Date(Date.now() + 48 * HOUR + 5 * MIN),
      );
      const worker = app.get(JobWorker);
      await worker.runOnce();
      await raw.jobSchedule.updateMany({
        where: { name: PLAN_WHATSAPP_SCHEDULE },
        data: { nextRunAt: new Date(Date.now() - MIN) },
      });
      await worker.drain();
      await as(api().patch(`/api/v1/appointments/${id}`), receptionToken)
        .send({ status: 'CANCELLED', ...STAFF_CANCELLATION })
        .expect(200);
      await releaseSends();
      expect(await outbound(id)).toEqual([]);
      expect(provider.sent).toEqual([]);
    });

    it('reprogramada antes del envío: no sale el de la hora vieja y la nueva genera el suyo', async () => {
      const patientId = await createPatient('V-10000004');
      const id = await book(
        patientId,
        new Date(Date.now() + 48 * HOUR + 5 * MIN),
      );
      const worker = app.get(JobWorker);
      await worker.runOnce();
      await raw.jobSchedule.updateMany({
        where: { name: PLAN_WHATSAPP_SCHEDULE },
        data: { nextRunAt: new Date(Date.now() - MIN) },
      });
      await worker.drain();
      const newStart = new Date(Date.now() + 48 * HOUR + 8 * MIN);
      await as(api().patch(`/api/v1/appointments/${id}`), receptionToken)
        .send({
          start: newStart.toISOString(),
          end: new Date(newStart.getTime() + 30 * MIN).toISOString(),
        })
        .expect(200);
      await releaseSends();
      expect(await outbound(id)).toEqual([]);
      await runWhatsapp();
      const rows = await outbound(id);
      expect(rows).toHaveLength(1);
      expect(rows[0].reminderStart?.toISOString()).toBe(
        new Date(Math.floor(newStart.getTime())).toISOString(),
      );
      expect(rows[0].status).toBe('SENT');
    });

    it('fallo permanente del proveedor: FAILED con el motivo en español', async () => {
      provider.failNext(
        new MessagingProviderError(
          '131026',
          'El número del paciente no tiene WhatsApp o no puede recibir el mensaje.',
          true,
        ),
      );
      const patientId = await createPatient('V-10000005');
      const id = await book(
        patientId,
        new Date(Date.now() + 48 * HOUR + 5 * MIN),
      );
      await runWhatsapp();
      const [row] = await outbound(id);
      expect(row).toMatchObject({
        status: 'FAILED',
        attempts: 1,
        payload: null,
        lastError:
          'El número del paciente no tiene WhatsApp o no puede recibir el mensaje.',
      });
    });

    it('fallo transitorio en todos los intentos: FAILED tras N reintentos', async () => {
      provider.failNext(
        new MessagingProviderError(
          '130429',
          'Meta limitó los envíos por volumen; se reintentará.',
          false,
        ),
        10,
      );
      const patientId = await createPatient('V-10000006');
      const id = await book(
        patientId,
        new Date(Date.now() + 48 * HOUR + 5 * MIN),
      );
      await runWhatsapp();
      for (let i = 0; i < 3; i += 1) await releaseSends();
      const [row] = await outbound(id);
      expect(row).toMatchObject({
        status: 'FAILED',
        attempts: 3,
        lastError: 'Meta limitó los envíos por volumen.',
      });
    });
  });

  describe('respuestas por el webhook firmado', () => {
    it('Confirmar deja la cita CONFIRMED al momento, auditado con origen WHATSAPP; repetido no duplica', async () => {
      const { id, wamid } = await remindedAppointment('V-20000001');
      await webhook(button('CONFIRM', wamid, 'wamid.in.confirm.1')).expect(
        200,
        { received: true },
      );
      expect((await appointment(id)).status).toBe('CONFIRMED');
      await webhook(button('CONFIRM', wamid, 'wamid.in.confirm.1')).expect(200);
      const events = await raw.auditEvent.findMany({
        where: {
          resourceId: id,
          metadata: { path: ['origin'], equals: 'WHATSAPP' },
        },
      });
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        actorUserId: null,
        action: 'UPDATE',
        resourceType: 'APPOINTMENT',
      });
      expect(events[0].metadata).toMatchObject({
        reason: 'CONFIRMATION_LINK_CONFIRMED',
      });
    });

    it('Cancelar la cancela; Llamarme crea el aviso de DX-005', async () => {
      const cancel = await remindedAppointment('V-20000002');
      await webhook(button('CANCEL', cancel.wamid, 'wamid.in.cancel.1')).expect(
        200,
      );
      expect((await appointment(cancel.id)).status).toBe('CANCELLED');

      const call = await remindedAppointment('V-20000003');
      await webhook(button('CALL_ME', call.wamid, 'wamid.in.call.1')).expect(
        200,
      );
      const after = await appointment(call.id);
      expect(after.status).toBe('SCHEDULED');
      expect(after.callbackRequestedAt).not.toBeNull();
      const reasons = (
        await raw.auditEvent.findMany({
          where: {
            resourceId: { in: [cancel.id, call.id] },
            metadata: { path: ['origin'], equals: 'WHATSAPP' },
          },
        })
      ).map((e) => (e.metadata as { reason: string }).reason);
      expect(reasons.sort()).toEqual([
        'CONFIRMATION_LINK_CALL_REQUESTED',
        'CONFIRMATION_LINK_CANCELLED',
      ]);
    });

    it('firma inválida: 401 y no cambia nada', async () => {
      const { id, wamid } = await remindedAppointment('V-20000004');
      const before = await raw.appointment.findUniqueOrThrow({ where: { id } });
      await webhook(
        button('CONFIRM', wamid, 'wamid.in.bad.1'),
        'f'.repeat(32),
      ).expect(401);
      const rawBody = JSON.stringify(
        button('CONFIRM', wamid, 'wamid.in.bad.2'),
      );
      await api()
        .post('/api/v1/public/whatsapp/webhook')
        .set('Content-Type', 'application/json')
        .send(rawBody)
        .expect(401);
      const after = await raw.appointment.findUniqueOrThrow({ where: { id } });
      expect(after).toEqual(before);
      expect(
        await raw.whatsappInboundMessage.count({
          where: { providerMessageId: { startsWith: 'wamid.in.bad' } },
        }),
      ).toBe(0);
    });

    it('un texto libre marca «Respondió por WhatsApp» con el texto, sin cambiar el estado', async () => {
      const { id, wamid } = await remindedAppointment('V-20000005');
      await webhook(
        value({
          messages: [
            {
              from: MOBILE.slice(1),
              id: 'wamid.in.text.1',
              type: 'text',
              text: { body: 'Llego 10 minutos tarde' },
              context: { id: wamid },
            },
          ],
        }),
      ).expect(200);
      const after = await appointment(id);
      expect(after).toMatchObject({
        status: 'SCHEDULED',
        whatsappReplyText: 'Llego 10 minutos tarde',
      });
      expect(after.whatsappReplyAt).not.toBeNull();
    });

    it('estados de entrega: entregado y leído cuentan en el panel', async () => {
      const { wamid } = await remindedAppointment('V-20000006');
      await webhook(
        value({
          statuses: [
            {
              id: wamid,
              status: 'delivered',
              timestamp: String(Math.floor(Date.now() / 1000)),
            },
            {
              id: wamid,
              status: 'read',
              timestamp: String(Math.floor(Date.now() / 1000)),
            },
            {
              id: wamid,
              status: 'delivered',
              timestamp: String(Math.floor(Date.now() / 1000)),
            },
          ],
        }),
      ).expect(200);
      const row = await raw.outboundMessage.findFirstOrThrow({
        where: { providerMessageId: wamid },
      });
      expect(row.status).toBe('READ');
      expect(row.readAt).not.toBeNull();
    });
  });

  describe('tope mensual y panel', () => {
    it('al llegar al tope deja de enviar y el panel lo avisa', async () => {
      const stats0 = (await as(api().get('/api/v1/whatsapp/stats')).expect(200))
        .body as StatsBody[];
      const used = stats0[0].sent;
      await as(api().put(`/api/v1/whatsapp/locations/${locationId}`))
        .send({ enabled: true, leadHours: [48, 2], monthlyCap: used + 1 })
        .expect(200);
      const first = await createPatient('V-30000001');
      const a = await book(first, new Date(Date.now() + 48 * HOUR + 5 * MIN));
      const second = await createPatient('V-30000002', '+584241234567');
      const b = await book(second, new Date(Date.now() + 48 * HOUR + 6 * MIN));
      await runWhatsapp();
      const rows = [...(await outbound(a)), ...(await outbound(b))];
      expect(rows.map((r) => r.status).sort()).toEqual(['CANCELLED', 'SENT']);
      expect(rows.find((r) => r.status === 'CANCELLED')?.lastError).toBe(
        MONTHLY_CAP_REASON,
      );
      expect(provider.sent).toHaveLength(1);

      const stats = (await as(api().get('/api/v1/whatsapp/stats')).expect(200))
        .body as StatsBody[];
      expect(stats[0]).toMatchObject({
        monthlyCap: used + 1,
        capReached: true,
        capped: 1,
      });
      expect(stats[0].failed).toBeGreaterThanOrEqual(2);
      expect(stats[0].delivered).toBeGreaterThanOrEqual(1);
      expect(stats[0].estimatedCostUsd).toBeGreaterThan(0);
    });
  });

  describe('quitar el canal', () => {
    it('DELETE: ningún recordatorio vuelve a salir y el ruteo del webhook desaparece', async () => {
      await as(api().delete('/api/v1/whatsapp/channel')).expect(204);
      const tenant = await raw.tenant.findUniqueOrThrow({
        where: { id: clinic.tenantId },
      });
      expect(tenant.whatsappPhoneNumberId).toBeNull();
      await webhook(value({ statuses: [] })).expect(401);
      await as(api().delete('/api/v1/whatsapp/channel')).expect(404);
    });
  });
});
