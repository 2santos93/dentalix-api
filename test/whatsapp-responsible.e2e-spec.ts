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
import { MESSAGING_PROVIDER } from '../src/modules/whatsapp/domain/messaging-provider.port';
import { FakeMessagingProvider } from '../src/modules/whatsapp/infrastructure/fake-messaging.provider';
import { signWebhookBody } from '../src/modules/whatsapp/domain/whatsapp-webhook-signature';
import { WHATSAPP_REPLY_APPOINTMENT_NOT_FOUND } from '../src/modules/whatsapp/presentation/whatsapp-reply.controller';

// DX-126-ter en HTTP real con el adaptador falso: el enlace wa.me de
// «Respondió por WhatsApp» abre el móvil del responsable de avisos (y dice
// por qué no hay enlace), el «BAJA» del responsable da de baja a todos sus
// menores y los «no enviados» (sin consentimiento, sin móvil) cuentan en el
// panel.
const raw = new PrismaClient<Prisma.PrismaClientOptions>({
  datasources: { db: { url: process.env.DIRECT_URL } },
});

const HOUR = 3_600_000;
const MIN = 60_000;
const PHONE_NUMBER_ID = '106540352299003';
const APP_SECRET = 'abcdef0123456789abcdef0123456789';
const MOM_MOBILE = '+584249876501';
const ADULT_MOBILE = '+584121234501';
const LANDLINE = '+582125551234';

interface ReplyContact {
  recipientKind: string;
  name: string | null;
  phoneE164: string | null;
  missing: string | null;
}

describe('WhatsApp, porción 3 (e2e, DX-126-ter)', () => {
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
    optIn?: boolean;
  }): Promise<string> {
    docs += 1;
    const res = await as(api().post('/api/v1/patients'))
      .send({
        firstName: input.firstName,
        lastName: 'Rojas',
        docType: 'NATIONAL_ID',
        docNumber: `V-3${String(docs).padStart(7, '0')}`,
        sex: 'F',
        birthDate: input.birthDate,
        ...(input.phone ? { phone: input.phone } : {}),
      })
      .expect(201);
    const id = (res.body as { id: string }).id;
    const optIn = input.optIn ?? true;
    await raw.patient.update({
      where: { id },
      data: {
        contactChannel: 'WHATSAPP',
        whatsappOptInAt: optIn ? new Date() : null,
        whatsappOptInSource: optIn ? 'IN_PERSON' : null,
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
        email: `dentista${dentists}@dx126ter-e2e.test`,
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

  async function book(
    patientId: string,
    extraMinutes: number,
  ): Promise<string> {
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

  const contact = (id: string, token: string) =>
    as(api().get(`/api/v1/appointments/${id}/whatsapp-reply/contact`), token);

  beforeAll(async () => {
    app = await createE2eApp();
    await resetDatabase(raw);
    clinic = await registerClinic(app, 'dx126ter-e2e');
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
        accessToken: 'EAAGe2eTerTokenDePruebaNoReal00Zz99',
        appSecret: APP_SECRET,
        verifyToken: 'dentalix-e2e-ter-verify-7q1m',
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

  describe('enlace wa.me de «Respondió por WhatsApp»', () => {
    let sofia: string;
    let luis: string;
    let sofiaAppointment: string;

    beforeAll(async () => {
      sofia = await createPatient({
        firstName: 'Sofía',
        birthDate: '2016-04-10',
        phone: '+584141110011',
      });
      luis = await createPatient({
        firstName: 'Luis',
        birthDate: '2018-02-11',
      });
      for (const id of [sofia, luis]) {
        await addResponsible(id, {
          fullName: 'María González',
          phone: MOM_MOBILE,
        });
      }
      sofiaAppointment = await book(sofia, 5);
      await runWhatsapp();
      const [row] = await outbound(sofiaAppointment);
      await webhook({
        messages: [
          {
            from: MOM_MOBILE.slice(1),
            id: 'wamid.in.ter.mom.1',
            type: 'text',
            text: { body: 'Sofía tiene fiebre' },
            context: { id: row.providerMessageId },
          },
        ],
      }).expect(200);
    });

    it('la cita del menor: el móvil de la madre, no el del menor', async () => {
      const res = await contact(sofiaAppointment, tokens.RECEPTION).expect(200);
      expect(res.body as ReplyContact).toEqual({
        recipientKind: 'RESPONSIBLE',
        name: 'María',
        phoneE164: MOM_MOBILE,
        missing: null,
      });
    });

    it('la pueden pedir los roles de la agenda; id malo → 400; cita de nadie → 404', async () => {
      for (const token of [
        tokens.DENTIST,
        tokens.ASSISTANT,
        clinic.adminToken,
      ]) {
        await contact(sofiaAppointment, token).expect(200);
      }
      await contact('no-es-uuid', tokens.RECEPTION).expect(400);
      const res = await contact(
        '00000000-0000-4000-8000-000000000000',
        tokens.RECEPTION,
      ).expect(404);
      expect((res.body as { message: string }).message).toBe(
        WHATSAPP_REPLY_APPOINTMENT_NOT_FOUND,
      );
    });

    it('el responsable sin móvil válido: sin enlace y el motivo', async () => {
      const minor = await createPatient({
        firstName: 'Mateo',
        birthDate: '2017-03-03',
        phone: '+584141110012',
      });
      await addResponsible(minor, {
        fullName: 'Carmen Díaz',
        email: 'carmen@example.com',
      });
      const res = await contact(await book(minor, 6), tokens.RECEPTION).expect(
        200,
      );
      expect(res.body as ReplyContact).toEqual({
        recipientKind: 'RESPONSIBLE',
        name: 'Carmen',
        phoneE164: null,
        missing: 'RESPONSIBLE_NO_MOBILE',
      });
    });

    it('un adulto con su móvil: el suyo', async () => {
      const adult = await createPatient({
        firstName: 'Ana',
        birthDate: '1985-01-01',
        phone: ADULT_MOBILE,
      });
      const res = await contact(await book(adult, 7), tokens.RECEPTION).expect(
        200,
      );
      expect(res.body as ReplyContact).toMatchObject({
        recipientKind: 'PATIENT',
        phoneE164: ADULT_MOBILE,
      });
    });

    // ISOLATION_COVERS: GET /appointments/:id/whatsapp-reply/contact
    it('aislamiento: otra clínica pide el móvil de la cita de A → 404 sin ningún teléfono de A', async () => {
      const other = await registerClinic(app, 'dx126ter-e2e-b');
      const res = await api()
        .get(`/api/v1/appointments/${sofiaAppointment}/whatsapp-reply/contact`)
        .set('X-Tenant-Host', other.host)
        .set('Authorization', `Bearer ${other.adminToken}`)
        .expect(404);
      expect((res.body as { message: string }).message).toBe(
        WHATSAPP_REPLY_APPOINTMENT_NOT_FOUND,
      );
      expect(JSON.stringify(res.body)).not.toContain(MOM_MOBILE.slice(1));
    });

    it('«BAJA» de la madre: se dan de baja sus dos menores, auditados uno a uno', async () => {
      await webhook({
        messages: [
          {
            from: MOM_MOBILE.slice(1),
            id: 'wamid.in.ter.mom.baja',
            type: 'text',
            text: { body: 'BAJA' },
          },
        ],
      }).expect(200);
      for (const id of [sofia, luis]) {
        const row = await raw.patient.findUniqueOrThrow({ where: { id } });
        expect(row.reminderOptOutSource).toBe('MESSAGE');
        expect(row.reminderOptOutAt).not.toBeNull();
        expect(
          await raw.auditEvent.count({
            where: {
              tenantId: clinic.tenantId,
              resourceId: id,
              metadata: { path: ['reason'], equals: 'REMINDER_OPT_OUT' },
            },
          }),
        ).toBe(1);
      }
      // Idempotente: Meta reintenta el mismo wamid y no pasa nada más.
      await webhook({
        messages: [
          {
            from: MOM_MOBILE.slice(1),
            id: 'wamid.in.ter.mom.baja',
            type: 'text',
            text: { body: 'BAJA' },
          },
        ],
      }).expect(200);
      expect(
        await raw.auditEvent.count({
          where: {
            tenantId: clinic.tenantId,
            resourceId: { in: [sofia, luis] },
            metadata: { path: ['reason'], equals: 'REMINDER_OPT_OUT' },
          },
        }),
      ).toBe(2);
    });
  });

  describe('«No enviados» del mes en el panel', () => {
    it('sin consentimiento y sin móvil válido quedan con su motivo y cuentan en skipped', async () => {
      // Que salga antes lo encolado por las citas de arriba.
      await runWhatsapp();
      const before = await as(api().get('/api/v1/whatsapp/stats')).expect(200);
      const skippedBefore = (before.body as { skipped: number }[])[0].skipped;

      const noConsent = await book(
        await createPatient({
          firstName: 'Elena',
          birthDate: '1990-01-01',
          phone: '+584141110013',
          optIn: false,
        }),
        8,
      );
      const landline = await book(
        await createPatient({
          firstName: 'Rosa',
          birthDate: '1991-01-01',
          phone: LANDLINE,
        }),
        9,
      );
      await runWhatsapp();
      await runWhatsapp();
      // (Puede salir el de otra cita de arriba; a estos dos, ninguno.)
      expect(provider.sent.map((m) => m.message.to)).not.toEqual(
        expect.arrayContaining(['+584141110013']),
      );
      expect(provider.sent.map((m) => m.message.to)).not.toContain(LANDLINE);
      expect(await outbound(noConsent)).toEqual([
        expect.objectContaining({
          status: 'CANCELLED',
          recipientHash: null,
          recipientMasked: '***',
          lastError: 'No se envió: el paciente no aceptó recibir WhatsApp.',
        }),
      ]);
      expect(await outbound(landline)).toEqual([
        expect.objectContaining({
          status: 'CANCELLED',
          recipientHash: null,
          lastError: 'No se envió: el paciente no tiene un móvil válido.',
        }),
      ]);
      const after = await as(api().get('/api/v1/whatsapp/stats')).expect(200);
      expect((after.body as { skipped: number }[])[0].skipped).toBe(
        skippedBefore + 2,
      );
    });
  });
});
