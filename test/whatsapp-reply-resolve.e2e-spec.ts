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
import { WHATSAPP_REPLY_APPOINTMENT_NOT_FOUND } from '../src/modules/whatsapp/presentation/whatsapp-reply.controller';
import { WHATSAPP_SETTINGS_FORBIDDEN_MESSAGE } from '../src/modules/whatsapp/presentation/whatsapp-settings.controller';
import { csvRows, unzipText } from './support/unzip';

// DX-126-bis en HTTP real con el adaptador falso: el recordatorio del menor
// al móvil de su responsable (y el motivo cuando no tiene móvil), el botón
// «Atendida» (roles, auditoría, sin cambiar el estado), el detalle del panel
// «Mensajes» con el aviso del canal mal configurado, y la exportación de la
// clínica (respuesta en citas.csv y mensajes-whatsapp.csv sin hash).
const raw = new PrismaClient<Prisma.PrismaClientOptions>({
  datasources: { db: { url: process.env.DIRECT_URL } },
});

const HOUR = 3_600_000;
const MIN = 60_000;
const PHONE_NUMBER_ID = '106540352299001';
const APP_SECRET = 'fedcba9876543210fedcba9876543210';
const VERIFY_TOKEN = 'dentalix-e2e-bis-verify-9x2k';
const ACCESS_TOKEN = 'EAAGe2eBisTokenDePruebaNoReal00Zz99';
const MINOR_MOBILE = '+584141110001';
const MOM_MOBILE = '+584249876543';
const ADULT_MOBILE = '+584121234500';

interface MessagePage {
  month: string;
  page: number;
  pageSize: number;
  total: number;
  items: {
    id: string;
    appointmentId: string | null;
    patientName: string | null;
    recipientMasked: string;
    recipientKind: string;
    status: string;
    reason: string | null;
  }[];
}

describe('WhatsApp, porción 2 (e2e, DX-126-bis)', () => {
  let app: INestApplication<App>;
  let clinic: Clinic;
  let tokens: Record<'DENTIST' | 'ASSISTANT' | 'RECEPTION', string>;
  let locationId: string;
  let provider: FakeMessagingProvider;
  let docs = 0;
  let dentists = 0;

  const api = () => request(app.getHttpServer());
  const as = (req: request.Test, token = clinic.adminToken) =>
    req
      .set('X-Tenant-Host', clinic.host)
      .set('Authorization', `Bearer ${token}`);

  async function createPatient(input: {
    firstName: string;
    birthDate: string;
    phone?: string;
  }): Promise<string> {
    docs += 1;
    const res = await as(api().post('/api/v1/patients'))
      .send({
        firstName: input.firstName,
        lastName: 'Rojas',
        docType: 'NATIONAL_ID',
        docNumber: `V-2${String(docs).padStart(7, '0')}`,
        sex: 'F',
        birthDate: input.birthDate,
        ...(input.phone ? { phone: input.phone } : {}),
      })
      .expect(201);
    const id = (res.body as { id: string }).id;
    await raw.patient.update({
      where: { id },
      data: {
        contactChannel: 'WHATSAPP',
        whatsappOptInAt: new Date(),
        whatsappOptInSource: 'IN_PERSON',
        ...(input.phone ? { phoneE164: input.phone } : {}),
      },
    });
    return id;
  }

  async function addResponsible(
    patientId: string,
    body: Record<string, unknown>,
  ): Promise<void> {
    await as(
      api().post(`/api/v1/patients/${patientId}/responsible-parties`),
      tokens.RECEPTION,
    )
      .send({ relationship: 'MOTHER', isPayer: true, ...body })
      .expect(201);
  }

  async function dentist(): Promise<string> {
    dentists += 1;
    const user = await raw.user.create({
      data: {
        email: `dentista${dentists}@dx126bis-e2e.test`,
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

  async function book(patientId: string, extraMinutes = 5): Promise<string> {
    const start = new Date(Date.now() + 48 * HOUR + extraMinutes * MIN);
    const res = await as(api().post('/api/v1/appointments'), tokens.RECEPTION)
      .send({
        patientId,
        providerId: await dentist(),
        start: start.toISOString(),
        end: new Date(start.getTime() + 30 * MIN).toISOString(),
      })
      .expect(201);
    return (res.body as { id: string }).id;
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
    await raw.job.updateMany({
      where: { name: SEND_WHATSAPP_JOB, state: 'PENDING' },
      data: { runAt: new Date(Date.now() - MIN) },
    });
    await worker.drain();
  }

  const outbound = (appointmentId: string) =>
    raw.outboundMessage.findMany({
      where: { appointmentId, channel: 'WHATSAPP' },
      orderBy: { createdAt: 'asc' },
    });

  function webhook(value: Record<string, unknown>) {
    const rawBody = JSON.stringify({
      object: 'whatsapp_business_account',
      entry: [
        {
          id: '102290129340398',
          changes: [
            {
              field: 'messages',
              value: {
                metadata: { phone_number_id: PHONE_NUMBER_ID },
                ...value,
              },
            },
          ],
        },
      ],
    });
    return api()
      .post('/api/v1/public/whatsapp/webhook')
      .set('Content-Type', 'application/json')
      .set(
        'X-Hub-Signature-256',
        signWebhookBody(Buffer.from(rawBody), APP_SECRET),
      )
      .send(rawBody);
  }

  beforeAll(async () => {
    app = await createE2eApp();
    await resetDatabase(raw);
    clinic = await registerClinic(app, 'dx126bis-e2e');
    const t: Partial<typeof tokens> = {};
    for (const role of ['DENTIST', 'ASSISTANT', 'RECEPTION'] as const) {
      const m = await seedMember(raw, clinic, ClinicRole[role]);
      t[role] = await loginAs(app, clinic.host, m.email);
    }
    tokens = t as typeof tokens;
    await as(api().put('/api/v1/locations/schedule'))
      .send({ ranges: [] })
      .expect(200);
    provider = app.get<FakeMessagingProvider>(MESSAGING_PROVIDER);
    await as(api().put('/api/v1/whatsapp/channel'))
      .send({
        phoneNumberId: PHONE_NUMBER_ID,
        businessAccountId: '102290129340398',
        displayPhone: '+582125550101',
        templateName: 'recordatorio_cita',
        templateLanguage: null,
        utilityRateUsd: null,
        accessToken: ACCESS_TOKEN,
        appSecret: APP_SECRET,
        verifyToken: VERIFY_TOKEN,
      })
      .expect(200);
    const locations = await as(api().get('/api/v1/whatsapp/locations')).expect(
      200,
    );
    locationId = (locations.body as { locationId: string }[])[0].locationId;
    await as(api().put(`/api/v1/whatsapp/locations/${locationId}`))
      .send({ enabled: true, leadHours: [48], monthlyCap: null })
      .expect(200);
  }, 180_000);

  beforeEach(() => provider.reset());

  afterAll(async () => {
    await resetDatabase(raw);
    await app.close();
    await raw.$disconnect();
  });

  describe('responsable del menor (DX-203)', () => {
    let minorAppointment: string;

    it('el recordatorio de un menor va al móvil de su responsable de avisos', async () => {
      const minor = await createPatient({
        firstName: 'Sofía',
        birthDate: '2016-04-10',
        phone: MINOR_MOBILE,
      });
      await addResponsible(minor, {
        fullName: 'María González',
        phone: MOM_MOBILE,
      });
      minorAppointment = await book(minor);
      await runWhatsapp();
      const [row] = await outbound(minorAppointment);
      expect(row).toMatchObject({
        status: 'SENT',
        recipientKind: 'RESPONSIBLE',
        recipientMasked: expect.stringMatching(/6543$/) as string,
      });
      expect(provider.sent.map((m) => m.message.to)).toEqual([MOM_MOBILE]);
    });

    it('la madre responde desde su móvil: «Respondió por WhatsApp» en la cita del menor', async () => {
      const [row] = await outbound(minorAppointment);
      await webhook({
        messages: [
          {
            from: MOM_MOBILE.slice(1),
            id: 'wamid.in.mom.1',
            type: 'text',
            text: { body: 'Sofía tiene fiebre, ¿podemos moverla?' },
            context: { id: row.providerMessageId },
          },
        ],
      }).expect(200);
      const res = await as(
        api().get(`/api/v1/appointments/${minorAppointment}`),
        tokens.RECEPTION,
      ).expect(200);
      expect(res.body).toMatchObject({
        status: 'SCHEDULED',
        whatsappReplyText: 'Sofía tiene fiebre, ¿podemos moverla?',
      });
    });

    it('el responsable sin móvil válido: no sale y queda el motivo', async () => {
      const minor = await createPatient({
        firstName: 'Luis',
        birthDate: '2017-02-11',
      });
      await addResponsible(minor, {
        fullName: 'Carmen Díaz',
        email: 'carmen@example.com',
      });
      const id = await book(minor, 4);
      await runWhatsapp();
      await runWhatsapp();
      const rows = await outbound(id);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        status: 'CANCELLED',
        recipientKind: 'RESPONSIBLE',
        recipientHash: null,
        lastError:
          'No se envió: el responsable que recibe los avisos del paciente no tiene un móvil válido.',
      });
      expect(provider.sent).toHaveLength(0);
    });
  });

  describe('botón «Atendida»', () => {
    let appointmentId: string;

    beforeAll(async () => {
      const adult = await createPatient({
        firstName: 'Ana',
        birthDate: '1985-01-01',
        phone: ADULT_MOBILE,
      });
      appointmentId = await book(adult, 6);
      await runWhatsapp();
      const [row] = await outbound(appointmentId);
      await webhook({
        messages: [
          {
            from: ADULT_MOBILE.slice(1),
            id: 'wamid.in.adult.1',
            type: 'text',
            text: { body: 'Llego 10 minutos tarde' },
            context: { id: row.providerMessageId },
          },
        ],
      }).expect(200);
    });

    const resolve = (id: string, token: string) =>
      as(
        api().post(`/api/v1/appointments/${id}/whatsapp-reply/resolve`),
        token,
      );

    it('id inválido → 400; cita de nadie → 404 en español', async () => {
      await resolve('no-es-uuid', tokens.RECEPTION).expect(400);
      const res = await resolve(
        '00000000-0000-4000-8000-000000000000',
        tokens.RECEPTION,
      ).expect(404);
      expect((res.body as { message: string }).message).toBe(
        WHATSAPP_REPLY_APPOINTMENT_NOT_FOUND,
      );
    });

    it('recepción la marca «Atendida»: se quita el aviso, el estado no cambia y queda auditado', async () => {
      const before = await raw.appointment.findUniqueOrThrow({
        where: { id: appointmentId },
      });
      expect(before.whatsappReplyText).toBe('Llego 10 minutos tarde');
      await resolve(appointmentId, tokens.RECEPTION).expect(204);
      const after = await raw.appointment.findUniqueOrThrow({
        where: { id: appointmentId },
      });
      expect(after).toMatchObject({
        status: before.status,
        whatsappReplyAt: null,
        whatsappReplyText: null,
      });
      const events = await raw.auditEvent.findMany({
        where: {
          tenantId: clinic.tenantId,
          resourceId: appointmentId,
          metadata: { path: ['reason'], equals: 'WHATSAPP_REPLY_RESOLVED' },
        },
      });
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        action: 'UPDATE',
        resourceType: 'APPOINTMENT',
        locationId: before.locationId,
      });
      expect(JSON.stringify(events[0].metadata)).not.toContain('tarde');
      // Idempotente: otro clic, 204 y ningún evento más.
      await resolve(appointmentId, tokens.DENTIST).expect(204);
      expect(
        await raw.auditEvent.count({
          where: {
            tenantId: clinic.tenantId,
            resourceId: appointmentId,
            metadata: { path: ['reason'], equals: 'WHATSAPP_REPLY_RESOLVED' },
          },
        }),
      ).toBe(1);
    });

    // ISOLATION_COVERS: POST /appointments/:id/whatsapp-reply/resolve
    it('aislamiento: otra clínica no puede marcar «Atendida» la cita de A (404) y nada cambia', async () => {
      const other = await registerClinic(app, 'dx126bis-e2e-b');
      await raw.appointment.update({
        where: { id: appointmentId },
        data: { whatsappReplyAt: new Date(), whatsappReplyText: 'De A' },
      });
      const res = await api()
        .post(`/api/v1/appointments/${appointmentId}/whatsapp-reply/resolve`)
        .set('X-Tenant-Host', other.host)
        .set('Authorization', `Bearer ${other.adminToken}`)
        .expect(404);
      expect((res.body as { message: string }).message).toBe(
        WHATSAPP_REPLY_APPOINTMENT_NOT_FOUND,
      );
      const row = await raw.appointment.findUniqueOrThrow({
        where: { id: appointmentId },
      });
      expect(row.whatsappReplyText).toBe('De A');
      expect(
        await raw.auditEvent.count({
          where: {
            tenantId: other.tenantId,
            metadata: { path: ['reason'], equals: 'WHATSAPP_REPLY_RESOLVED' },
          },
        }),
      ).toBe(0);
    });

    it('la pueden usar los roles de la agenda (dentista y asistente)', async () => {
      for (const token of [tokens.DENTIST, tokens.ASSISTANT]) {
        await raw.appointment.update({
          where: { id: appointmentId },
          data: { whatsappReplyAt: new Date(), whatsappReplyText: 'Hola' },
        });
        await resolve(appointmentId, token).expect(204);
        const row = await raw.appointment.findUniqueOrThrow({
          where: { id: appointmentId },
        });
        expect(row.whatsappReplyText).toBeNull();
      }
    });
  });

  describe('panel «Mensajes»: detalle y aviso del canal', () => {
    it('solo ADMIN: recepción recibe 403 en español', async () => {
      const res = await as(
        api().get(`/api/v1/whatsapp/messages?locationId=${locationId}`),
        tokens.RECEPTION,
      ).expect(403);
      expect((res.body as { message: string }).message).toBe(
        WHATSAPP_SETTINGS_FORBIDDEN_MESSAGE,
      );
    });

    it('el detalle del mes: teléfono enmascarado, estado y motivo en español; sin hash ni contenido', async () => {
      const res = await as(
        api().get(`/api/v1/whatsapp/messages?locationId=${locationId}`),
      ).expect(200);
      const body = res.body as MessagePage;
      expect(body).toMatchObject({ page: 1, pageSize: 20 });
      expect(body.total).toBe(3);
      const skipped = body.items.find((i) => i.status === 'CANCELLED');
      expect(skipped).toMatchObject({
        recipientMasked: '***',
        recipientKind: 'RESPONSIBLE',
        reason:
          'No se envió: el responsable que recibe los avisos del paciente no tiene un móvil válido.',
        patientName: 'Luis Rojas',
      });
      const text = JSON.stringify(body);
      expect(text).not.toMatch(/recipientHash|payload|584249876543/);
      // Página fuera de rango: vacía; parámetros malos: 400.
      const page2 = await as(
        api().get(`/api/v1/whatsapp/messages?locationId=${locationId}&page=2`),
      ).expect(200);
      expect((page2.body as MessagePage).items).toEqual([]);
      await as(api().get('/api/v1/whatsapp/messages?locationId=x')).expect(400);
      await as(
        api().get(`/api/v1/whatsapp/messages?locationId=${locationId}&page=0`),
      ).expect(400);
      await as(
        api().get(
          '/api/v1/whatsapp/messages?locationId=00000000-0000-4000-8000-000000000000',
        ),
      ).expect(404);
    });

    it('aislamiento: otra clínica con la sede de A → 404 y ningún mensaje de A', async () => {
      const other = await registerClinic(app, 'dx126bis-e2e-c');
      const res = await api()
        .get(`/api/v1/whatsapp/messages?locationId=${locationId}`)
        .set('X-Tenant-Host', other.host)
        .set('Authorization', `Bearer ${other.adminToken}`)
        .expect(404);
      expect(JSON.stringify(res.body)).not.toMatch(/Rojas|\*\*\*/);
    });

    it('un fallo permanente de credenciales avisa en la tarjeta del canal; el de un número de paciente no', async () => {
      const ok = await as(api().get('/api/v1/whatsapp/channel')).expect(200);
      expect((ok.body as { configProblem: unknown }).configProblem).toBeNull();

      provider.failNext(
        new MessagingProviderError(
          '131026',
          'El número del paciente no tiene WhatsApp o no puede recibir el mensaje.',
          true,
        ),
      );
      const p1 = await createPatient({
        firstName: 'Elena',
        birthDate: '1990-01-01',
        phone: '+584141110002',
      });
      await book(p1, 7);
      await runWhatsapp();
      const still = await as(api().get('/api/v1/whatsapp/channel')).expect(200);
      expect(
        (still.body as { configProblem: unknown }).configProblem,
      ).toBeNull();

      provider.failNext(
        new MessagingProviderError(
          '190',
          'El token de acceso del canal caducó o no es válido: cámbialo en Ajustes.',
          true,
        ),
      );
      const p2 = await createPatient({
        firstName: 'Rosa',
        birthDate: '1991-01-01',
        phone: '+584141110003',
      });
      await book(p2, 8);
      await runWhatsapp();
      const bad = await as(api().get('/api/v1/whatsapp/channel')).expect(200);
      expect(bad.body).toMatchObject({
        configProblem: {
          reason:
            'El token de acceso del canal caducó o no es válido: cámbialo en Ajustes.',
          count: 1,
        },
      });
      // La clínica cambia el token: el aviso se va.
      await as(api().put('/api/v1/whatsapp/channel'))
        .send({
          phoneNumberId: PHONE_NUMBER_ID,
          businessAccountId: '102290129340398',
          displayPhone: '+582125550101',
          templateName: 'recordatorio_cita',
          templateLanguage: null,
          utilityRateUsd: null,
          accessToken: `${ACCESS_TOKEN}nuevo`,
        })
        .expect(200);
      const fixed = await as(api().get('/api/v1/whatsapp/channel')).expect(200);
      expect(
        (fixed.body as { configProblem: unknown }).configProblem,
      ).toBeNull();
    });

    it('stats: el tope cuenta solo el tope; lo demás no enviado va en «skipped»', async () => {
      const res = await as(api().get('/api/v1/whatsapp/stats')).expect(200);
      expect(
        (res.body as { capped: number; skipped: number }[])[0],
      ).toMatchObject({ capped: 0, skipped: 1 });
    });
  });

  describe('exportación de la clínica', () => {
    it('citas.csv lleva la respuesta por WhatsApp y mensajes-whatsapp.csv el registro sin hash ni payload', async () => {
      // Una respuesta sin atender, para verla en citas.csv.
      const adult = await createPatient({
        firstName: 'Inés',
        birthDate: '1980-01-01',
        phone: '+584141110004',
      });
      const appt = await book(adult, 9);
      await runWhatsapp();
      const [row] = await outbound(appt);
      await webhook({
        messages: [
          {
            from: '584141110004',
            id: 'wamid.in.export.1',
            type: 'text',
            text: { body: 'Confirmo, gracias' },
            context: { id: row.providerMessageId },
          },
        ],
      }).expect(200);

      const created = await as(api().post('/api/v1/clinic-exports')).expect(
        201,
      );
      const exportId = (created.body as { id: string }).id;
      await app.get(JobWorker).drain();
      const dl = await as(
        api().post(`/api/v1/clinic-exports/${exportId}/download`),
      ).expect(200);
      const u = new URL((dl.body as { url: string }).url);
      const file = await api()
        .get(`${u.pathname}${u.search}`)
        .buffer(true)
        .parse((res, done) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => done(null, Buffer.concat(chunks)));
        })
        .expect(200);
      const zip = unzipText(file.body as Buffer);

      const citas = csvRows(zip.get('citas.csv')!);
      const h = citas[0];
      const replyCol = h.indexOf('Respuesta por WhatsApp');
      expect(h).toContain('Respondió por WhatsApp el');
      expect(replyCol).toBeGreaterThan(0);
      const line = citas.find((r) => r[0] === appt)!;
      expect(line[replyCol]).toBe('Confirmo, gracias');

      const text = zip.get('mensajes-whatsapp.csv')!;
      const mensajes = csvRows(text);
      expect(mensajes[0]).toEqual(
        expect.arrayContaining([
          'Id',
          'Cita (id)',
          'Teléfono (enmascarado)',
          'Estado',
          'Motivo',
        ]),
      );
      // Solo WhatsApp (ningún email), una fila por mensaje.
      expect(mensajes.length - 1).toBe(
        await raw.outboundMessage.count({
          where: { tenantId: clinic.tenantId, channel: 'WHATSAPP' },
        }),
      );
      const hashes = (
        await raw.outboundMessage.findMany({
          where: { tenantId: clinic.tenantId, recipientHash: { not: null } },
          select: { recipientHash: true },
        })
      ).map((r) => r.recipientHash!);
      for (const hash of hashes) expect(text).not.toContain(hash);
      expect(text).not.toMatch(/584141110004|584249876543|wamid\./);
    });
  });
});
