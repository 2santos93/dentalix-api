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
import { MESSAGING_PROVIDER } from '../src/modules/whatsapp/domain/messaging-provider.port';
import { ASSISTANT_SETTINGS_MESSAGES } from '../src/modules/whatsapp/domain/whatsapp-assistant-settings';
import { signWebhookBody } from '../src/modules/whatsapp/domain/whatsapp-webhook-signature';
import { FakeMessagingProvider } from '../src/modules/whatsapp/infrastructure/fake-messaging.provider';
import { WHATSAPP_ASSISTANT_FORBIDDEN_MESSAGE } from '../src/modules/whatsapp/presentation/whatsapp-assistant-settings.controller';

// DX-575 en HTTP real con el proveedor falso: los ajustes por sede (rol,
// validación, auditoría) y el webhook firmado hasta la tarea de recepción.
const raw = new PrismaClient<Prisma.PrismaClientOptions>({
  datasources: { db: { url: process.env.DIRECT_URL } },
});

const PHONE_NUMBER_ID = '106540352242975';
const APP_SECRET = '0123456789abcdef0123456789abcdef';
const MOBILE = '+584145750001';
const SETTINGS = {
  enabled: true,
  welcomeText: '¡Hola! Bienvenido a la clínica.',
  options: ['CONFIRM'],
  attentionDays: [0, 1, 2, 3, 4, 5, 6],
  attentionFromMinute: 0,
  attentionUntilMinute: 1440,
};

interface SettingsBody {
  locationId: string;
  enabled: boolean;
  updatedAt: string | null;
}
const messageOf = (res: request.Response) =>
  (res.body as { message: string | string[] }).message.toString();

describe('Asistente de WhatsApp (e2e, DX-575)', () => {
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
  const save = (body: object, token?: string) =>
    as(api().put(`/api/v1/whatsapp/assistant/${locationId}`), token).send(body);

  function webhook(message: Record<string, unknown>, secret = APP_SECRET) {
    const body = JSON.stringify({
      object: 'whatsapp_business_account',
      entry: [
        {
          id: 'w',
          changes: [
            {
              field: 'messages',
              value: {
                metadata: { phone_number_id: PHONE_NUMBER_ID },
                messages: [{ from: MOBILE.slice(1), ...message }],
              },
            },
          ],
        },
      ],
    });
    return api()
      .post('/api/v1/public/whatsapp/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Hub-Signature-256', signWebhookBody(Buffer.from(body), secret))
      .send(body);
  }

  beforeAll(async () => {
    app = await createE2eApp();
    await resetDatabase(raw);
    clinic = await registerClinic(app, 'dx575-e2e');
    const reception = await seedMember(raw, clinic, ClinicRole.RECEPTION);
    receptionToken = await loginAs(app, clinic.host, reception.email);
    provider = app.get<FakeMessagingProvider>(MESSAGING_PROVIDER);
  });

  beforeEach(() => provider.reset());

  afterAll(async () => {
    await resetDatabase(raw);
    await app.close();
    await raw.$disconnect();
  });

  it('de fábrica está apagado, y sin canal no se puede activar (409)', async () => {
    const res = await as(api().get('/api/v1/whatsapp/assistant')).expect(200);
    const [row] = res.body as SettingsBody[];
    expect(row).toMatchObject({
      enabled: false,
      welcomeText: null,
      options: ['CONFIRM'],
      attentionDays: [1, 2, 3, 4, 5],
      updatedAt: null,
    });
    locationId = row.locationId;
    expect(messageOf(await save(SETTINGS).expect(409))).toMatch(
      /canal de WhatsApp/,
    );
  });

  it('solo ADMIN: recepción recibe 403 en español', async () => {
    for (const req of [
      as(api().get('/api/v1/whatsapp/assistant'), receptionToken),
      save(SETTINGS, receptionToken),
    ]) {
      expect(messageOf(await req.expect(403))).toBe(
        WHATSAPP_ASSISTANT_FORBIDDEN_MESSAGE,
      );
    }
  });

  it('guarda, audita sin el texto de la bienvenida y no repite evento si nada cambia', async () => {
    await as(api().put('/api/v1/whatsapp/channel'))
      .send({
        phoneNumberId: PHONE_NUMBER_ID,
        businessAccountId: null,
        displayPhone: null,
        templateName: 'recordatorio_cita',
        templateLanguage: null,
        utilityRateUsd: null,
        accessToken: 'EAAGe2eTokenDePruebaNoReal0000Ab12',
        appSecret: APP_SECRET,
        verifyToken: 'dentalix-e2e-verify-7f3k9q2m',
      })
      .expect(200);
    const saved = await save(SETTINGS).expect(200);
    expect(saved.body).toMatchObject({ ...SETTINGS, locationId });
    await save(SETTINGS).expect(200);
    const events = await raw.auditEvent.findMany({
      where: {
        tenantId: clinic.tenantId,
        metadata: {
          path: ['reason'],
          equals: 'WHATSAPP_ASSISTANT_SETTINGS_UPDATED',
        },
      },
    });
    expect(events).toHaveLength(1);
    expect(JSON.stringify(events[0].metadata)).not.toContain('Bienvenido');
  });

  it.each([
    [{ options: ['OTRA'] }, ASSISTANT_SETTINGS_MESSAGES.options],
    [{ attentionDays: [] }, ASSISTANT_SETTINGS_MESSAGES.days],
    [{ attentionUntilMinute: 1500 }, ASSISTANT_SETTINGS_MESSAGES.hours],
    [
      { attentionFromMinute: 600, attentionUntilMinute: 600 },
      ASSISTANT_SETTINGS_MESSAGES.hours,
    ],
  ])('400 en español con %j', async (over, message) => {
    expect(
      messageOf(await save({ ...SETTINGS, ...over }).expect(400)),
    ).toContain(message);
  });

  it('firma inválida: 401 y no contesta', async () => {
    await webhook(
      { id: 'wamid.x', type: 'text', text: { body: 'Hola' } },
      'f'.repeat(32),
    ).expect(401);
    expect(provider.interactive).toHaveLength(0);
  });

  it('del saludo a la tarea de recepción, con su número y su mensaje', async () => {
    await webhook({
      id: 'wamid.1',
      type: 'text',
      text: { body: 'Hola' },
    }).expect(200);
    expect(provider.interactive[0].message.body).toBe(SETTINGS.welcomeText);
    await webhook({
      id: 'wamid.2',
      type: 'interactive',
      interactive: {
        type: 'button_reply',
        button_reply: { id: 'dxa:reception', title: 'Hablar con recepción' },
      },
    }).expect(200);
    await webhook({
      id: 'wamid.3',
      type: 'text',
      text: { body: 'Quiero cambiar mi cita' },
    }).expect(200);
    expect(provider.interactive).toHaveLength(2);

    const { id } = await raw.staffTask.findFirstOrThrow({
      where: { tenantId: clinic.tenantId },
      select: { id: true },
    });
    const task = await as(
      api().get(`/api/v1/tasks/${id}`),
      receptionToken,
    ).expect(200);
    expect(task.body).toMatchObject({
      origin: 'WHATSAPP_ASSISTANT',
      createdById: null,
      contactPhone: MOBILE,
      contactMessage: 'Quiero cambiar mi cita',
    });
  });
});
