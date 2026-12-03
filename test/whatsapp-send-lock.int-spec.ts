import { randomUUID } from 'node:crypto';
import { Test, TestingModule } from '@nestjs/testing';
import { Prisma, PrismaClient } from '@prisma/client';
import { AppModule } from '../src/app.module';
import { TenantContextService } from '../src/shared/tenancy/tenant-context.service';
import {
  WHATSAPP_REPOSITORY,
  type WhatsappRepository,
} from '../src/modules/whatsapp/domain/ports/whatsapp-repository.port';
import {
  MESSAGING_PROVIDER,
  type MessagingCredentials,
  type SendResult,
  type TemplateMessage,
} from '../src/modules/whatsapp/domain/messaging-provider.port';
import { FakeMessagingProvider } from '../src/modules/whatsapp/infrastructure/fake-messaging.provider';
import {
  WHATSAPP_CIPHER,
  type WhatsappCipher,
} from '../src/modules/whatsapp/infrastructure/whatsapp-cipher';
import { SendWhatsappReminder } from '../src/modules/whatsapp/application/send-whatsapp-reminder';
import { HandleWhatsappWebhookUseCase } from '../src/modules/whatsapp/application/handle-whatsapp-webhook.use-case';
import { signWebhookBody } from '../src/modules/whatsapp/domain/whatsapp-webhook-signature';
import { UNCONFIRMED_SEND_REASON } from '../src/modules/whatsapp/domain/whatsapp-failure';
import { purgeTenantsBySubdomain } from './support/tenant-purge';
import {
  REGIONAL_CARACAS_FIXTURE,
  locationData,
} from './support/location-fixtures';

// DX-126-bis contra Postgres con la app real: el candado de envío por fila
// (PENDING → SENDING en un UPDATE condicional), dos workers con la MISMA
// fila → un solo envío; el SENDING vencido queda «envío sin confirmar» y el
// webhook de estado lo reconoce por el id de la fila; los CHECK nuevos; y el
// recordatorio del menor al móvil de su responsable (o su motivo, sin móvil).
const owner = new PrismaClient<Prisma.PrismaClientOptions>({
  datasources: { db: { url: process.env.DIRECT_URL } },
});

const SUBDOMAIN = 'dx126bis-int-lock';
const HOUR = 3_600_000;
const PHONE_NUMBER_ID = '3333300003';
const OWN = '+584141234567';
const MOM = '+584249876543';
const REQUEST = { requestId: null, ip: null, userAgent: null };

/** Adaptador falso que tarda: los dos workers se solapan de verdad. */
class SlowFakeProvider extends FakeMessagingProvider {
  delayMs = 0;
  calls = 0;
  async sendTemplate(
    credentials: MessagingCredentials,
    message: TemplateMessage,
  ): Promise<SendResult> {
    this.calls += 1;
    await new Promise((r) => setTimeout(r, this.delayMs));
    return super.sendTemplate(credentials, message);
  }
}

describe('DX-126-bis · candado de envío y responsable (int)', () => {
  let moduleRef: TestingModule;
  let repo: WhatsappRepository;
  let cipher: WhatsappCipher;
  let tenantContext: TenantContextService;
  let send: SendWhatsappReminder;
  let webhook: HandleWhatsappWebhookUseCase;
  const provider = new SlowFakeProvider('console');
  let tenantId: string;
  let locationId: string;
  let providerId: string;
  let appSecret: string;
  let hours = 0;

  const inTenant = <T>(fn: () => Promise<T>) => tenantContext.run(tenantId, fn);

  async function patient(data: Partial<Prisma.PatientUncheckedCreateInput>) {
    return owner.patient.create({
      data: {
        tenantId,
        firstName: 'Ana',
        lastName: 'Pérez',
        contactChannel: 'WHATSAPP',
        whatsappOptInAt: new Date(),
        whatsappOptInSource: 'IN_PERSON',
        ...data,
      },
    });
  }

  /** Una cita a 48 h (+ n h para no solapar) y su payload de envío. */
  async function appointment(patientId: string) {
    hours += 1;
    const start = new Date(Date.now() + (48 + hours) * HOUR);
    const appt = await owner.appointment.create({
      data: {
        tenantId,
        locationId,
        patientId,
        providerId,
        start,
        end: new Date(start.getTime() + 30 * 60_000),
        status: 'SCHEDULED',
      },
    });
    return {
      id: appt.id,
      payload: {
        appointmentId: appt.id,
        leadHours: 48,
        start: start.toISOString(),
      },
    };
  }

  const rows = (appointmentId: string) =>
    owner.outboundMessage.findMany({
      where: { appointmentId, channel: 'WHATSAPP' },
    });

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(MESSAGING_PROVIDER)
      .useValue(provider)
      .compile();
    await moduleRef.init();
    repo = moduleRef.get(WHATSAPP_REPOSITORY);
    cipher = moduleRef.get(WHATSAPP_CIPHER);
    tenantContext = moduleRef.get(TenantContextService);
    send = moduleRef.get(SendWhatsappReminder);
    webhook = moduleRef.get(HandleWhatsappWebhookUseCase);
    await purgeTenantsBySubdomain(owner, [SUBDOMAIN]);
    await owner.user.deleteMany({ where: { email: `doc@${SUBDOMAIN}.test` } });

    const tenant = await owner.tenant.create({
      data: { name: 'Clínica candado', subdomain: SUBDOMAIN },
    });
    tenantId = tenant.id;
    const location = await owner.location.create({
      data: locationData(REGIONAL_CARACAS_FIXTURE, {
        tenantId,
        name: 'Sede Chacao',
      }),
    });
    locationId = location.id;
    const user = await owner.user.create({
      data: {
        email: `doc@${SUBDOMAIN}.test`,
        passwordHash: 'x',
        fullName: 'Dra. Prueba',
      },
    });
    providerId = user.id;
    await owner.clinicMembership.create({
      data: { tenantId, userId: user.id, role: 'DENTIST' },
    });
    appSecret = randomUUID().replace(/-/g, '');
    await owner.tenant.update({
      where: { id: tenantId },
      data: {
        whatsappPhoneNumberId: PHONE_NUMBER_ID,
        whatsappVerifyTokenHash: cipher.hashVerifyToken('verify-lock-token'),
      },
    });
    await owner.whatsappChannel.create({
      data: {
        tenantId,
        phoneNumberId: PHONE_NUMBER_ID,
        accessTokenEnc: cipher.encryptSecret(
          'EAAG-token-de-prueba-0000',
          tenantId,
          'accessToken',
        ),
        appSecretEnc: cipher.encryptSecret(appSecret, tenantId, 'appSecret'),
        verifyTokenEnc: cipher.encryptSecret(
          'verify-lock-token',
          tenantId,
          'verifyToken',
        ),
        accessTokenLast4: '0000',
        templateName: 'recordatorio_cita',
      },
    });
    await owner.locationWhatsappSettings.create({
      data: { tenantId, locationId, enabled: true, leadHours: [48, 2] },
    });
  });

  beforeEach(() => {
    provider.reset();
    provider.calls = 0;
    provider.delayMs = 0;
  });

  afterAll(async () => {
    await purgeTenantsBySubdomain(owner, [SUBDOMAIN]);
    await owner.user.deleteMany({ where: { email: `doc@${SUBDOMAIN}.test` } });
    await moduleRef.close();
    await owner.$disconnect();
  });

  describe('candado de envío por fila', () => {
    it('dos workers con el MISMO recordatorio a la vez: un solo envío', async () => {
      const p = await patient({ phone: OWN, phoneE164: OWN });
      const a = await appointment(p.id);
      provider.delayMs = 300;
      await Promise.all([
        inTenant(() => send.handle(a.payload)),
        inTenant(() => send.handle(a.payload)),
      ]);
      expect(provider.calls).toBe(1);
      expect(provider.sent).toHaveLength(1);
      const [row] = await rows(a.id);
      expect(row).toMatchObject({
        status: 'SENT',
        sendingUntil: null,
        payload: null,
        providerMessageId: provider.sent[0].providerMessageId,
      });
      expect(provider.sent[0].message.callbackData).toBe(row.id);
    });

    it('el UPDATE condicional: de dos beginSend simultáneos, solo uno recibe el payload', async () => {
      const p = await patient({ phone: OWN, phoneE164: OWN });
      const a = await appointment(p.id);
      const id = randomUUID();
      await inTenant(() =>
        repo.claim({
          id,
          appointmentId: a.id,
          locationId,
          leadHours: 48,
          start: new Date(a.payload.start),
          recipientMasked: '+58***4567',
          recipientHash: cipher.hashPhone(OWN, tenantId),
          recipientKind: 'PATIENT',
          payload: Buffer.from('cifrado'),
          language: 'es',
          costEstimateUsd: null,
          monthlyCap: null,
          monthFrom: new Date(0),
          monthTo: new Date(Date.now() + 365 * 24 * HOUR),
        }),
      );
      const until = new Date(Date.now() + HOUR);
      const results = await Promise.all(
        Array.from({ length: 6 }, () =>
          inTenant(() => repo.beginSend(id, until)),
        ),
      );
      expect(results.filter((r) => r !== null)).toHaveLength(1);
      const row = await owner.outboundMessage.findUniqueOrThrow({
        where: { id },
      });
      expect(row.status).toBe('SENDING');
    });

    it('worker muerto a mitad: no se reenvía; al vencer queda «envío sin confirmar» y el webhook lo reconoce por el id de la fila', async () => {
      const p = await patient({ phone: OWN, phoneE164: OWN });
      const a = await appointment(p.id);
      const id = randomUUID();
      await inTenant(() =>
        repo.claim({
          id,
          appointmentId: a.id,
          locationId,
          leadHours: 48,
          start: new Date(a.payload.start),
          recipientMasked: '+58***4567',
          recipientHash: cipher.hashPhone(OWN, tenantId),
          recipientKind: 'PATIENT',
          payload: Buffer.from('cifrado'),
          language: 'es',
          costEstimateUsd: null,
          monthlyCap: null,
          monthFrom: new Date(0),
          monthTo: new Date(Date.now() + 365 * 24 * HOUR),
        }),
      );
      // El worker ganó el candado (plazo ya vencido) y murió sin terminar.
      await inTenant(() => repo.beginSend(id, new Date(Date.now() - 1000)));
      // El reintento de la cola no reenvía: lo deja «sin confirmar».
      await inTenant(() => send.handle(a.payload));
      expect(provider.calls).toBe(0);
      let row = await owner.outboundMessage.findUniqueOrThrow({
        where: { id },
      });
      expect(row).toMatchObject({
        status: 'FAILED',
        payload: null,
        sendingUntil: null,
        lastError: UNCONFIRMED_SEND_REASON,
      });

      // Llega tarde el estado de Meta con nuestro id: era un envío real.
      const body = {
        object: 'whatsapp_business_account',
        entry: [
          {
            id: 'w',
            changes: [
              {
                field: 'messages',
                value: {
                  metadata: { phone_number_id: PHONE_NUMBER_ID },
                  statuses: [
                    {
                      id: 'wamid.late',
                      status: 'delivered',
                      timestamp: String(Math.floor(Date.now() / 1000)),
                      recipient_id: OWN.slice(1),
                      biz_opaque_callback_data: id,
                    },
                  ],
                },
              },
            ],
          },
        ],
      };
      const raw = Buffer.from(JSON.stringify(body));
      await expect(
        webhook.receive(raw, signWebhookBody(raw, appSecret), body, REQUEST),
      ).resolves.toBe('OK');
      row = await owner.outboundMessage.findUniqueOrThrow({ where: { id } });
      expect(row).toMatchObject({
        status: 'DELIVERED',
        providerMessageId: 'wamid.late',
        lastError: null,
        failedAt: null,
      });
      expect(row.sentAt).not.toBeNull();
      // Y ningún reenvío.
      await inTenant(() => send.handle(a.payload));
      expect(provider.calls).toBe(0);
    });

    it('los CHECK: SENDING sin plazo, SENDING en EMAIL y payload fuera de PENDING/SENDING se rechazan', async () => {
      const p = await patient({ phone: OWN, phoneE164: OWN });
      const a = await appointment(p.id);
      const base = {
        tenantId,
        channel: 'WHATSAPP' as const,
        template: 'appointment-reminder',
        recipientMasked: '+58***4567',
        recipientHash: 'a'.repeat(64),
        appointmentId: a.id,
        locationId,
        reminderLeadHours: 2,
        reminderStart: new Date(a.payload.start),
      };
      await expect(
        owner.outboundMessage.create({ data: { ...base, status: 'SENDING' } }),
      ).rejects.toThrow(/outbound_messages_sending_check/);
      await expect(
        owner.outboundMessage.create({
          data: {
            tenantId,
            channel: 'EMAIL',
            template: 'appointment-reminder',
            recipientMasked: 'a***@example.com',
            status: 'SENDING',
            sendingUntil: new Date(),
          },
        }),
      ).rejects.toThrow(/outbound_messages_sending_check/);
      await expect(
        owner.outboundMessage.create({
          data: { ...base, status: 'FAILED', payload: Buffer.from('x') },
        }),
      ).rejects.toThrow(/outbound_messages_payload_check/);
      // Sin hash de teléfono solo un CANCELLED.
      await expect(
        owner.outboundMessage.create({
          data: { ...base, recipientHash: null, status: 'PENDING' },
        }),
      ).rejects.toThrow(/outbound_messages_whatsapp_check/);
    });
  });

  describe('responsable del menor (DX-203)', () => {
    it('el recordatorio del menor va al móvil del responsable, que puede responder desde él', async () => {
      const minor = await patient({
        firstName: 'Sofía',
        birthDate: new Date('2016-03-01'),
        phone: OWN,
        phoneE164: OWN,
      });
      await owner.patientResponsibleParty.create({
        data: {
          tenantId,
          patientId: minor.id,
          fullName: 'María González',
          phone: MOM,
          phoneE164: MOM,
          relationship: 'MOTHER',
          isPayer: true,
        },
      });
      const a = await appointment(minor.id);
      await inTenant(() => send.handle(a.payload));
      expect(provider.sent).toHaveLength(1);
      expect(provider.sent[0].message.to).toBe(MOM);
      const [row] = await rows(a.id);
      expect(row).toMatchObject({
        status: 'SENT',
        recipientKind: 'RESPONSIBLE',
        recipientHash: cipher.hashPhone(MOM, tenantId),
      });

      // Texto libre desde el móvil de la madre, sin contexto: se ata a la cita.
      const body = {
        object: 'whatsapp_business_account',
        entry: [
          {
            id: 'w',
            changes: [
              {
                field: 'messages',
                value: {
                  metadata: { phone_number_id: PHONE_NUMBER_ID },
                  messages: [
                    {
                      from: MOM.slice(1),
                      id: `wamid.in.${randomUUID()}`,
                      type: 'text',
                      text: { body: 'Llegamos 10 minutos tarde' },
                    },
                  ],
                },
              },
            ],
          },
        ],
      };
      const raw = Buffer.from(JSON.stringify(body));
      await webhook.receive(
        raw,
        signWebhookBody(raw, appSecret),
        body,
        REQUEST,
      );
      const appt = await owner.appointment.findUniqueOrThrow({
        where: { id: a.id },
      });
      expect(appt.whatsappReplyText).toBe('Llegamos 10 minutos tarde');
    });

    it('«BAJA» desde el móvil del responsable da de baja al menor', async () => {
      const minor = await patient({
        firstName: 'Luis',
        birthDate: new Date('2017-03-01'),
      });
      const dad = '+584125550101';
      await owner.patientResponsibleParty.create({
        data: {
          tenantId,
          patientId: minor.id,
          fullName: 'Pedro Rojas',
          phone: dad,
          phoneE164: dad,
          relationship: 'FATHER',
        },
      });
      const a = await appointment(minor.id);
      await inTenant(() => send.handle(a.payload));
      const wamid = provider.sent[0].providerMessageId;
      const body = {
        object: 'whatsapp_business_account',
        entry: [
          {
            id: 'w',
            changes: [
              {
                field: 'messages',
                value: {
                  metadata: { phone_number_id: PHONE_NUMBER_ID },
                  messages: [
                    {
                      from: dad.slice(1),
                      id: `wamid.in.${randomUUID()}`,
                      type: 'text',
                      text: { body: 'BAJA' },
                      context: { id: wamid },
                    },
                  ],
                },
              },
            ],
          },
        ],
      };
      const raw = Buffer.from(JSON.stringify(body));
      await webhook.receive(
        raw,
        signWebhookBody(raw, appSecret),
        body,
        REQUEST,
      );
      const after = await owner.patient.findUniqueOrThrow({
        where: { id: minor.id },
      });
      expect(after.reminderOptOutAt).not.toBeNull();
    });

    it('el responsable sin móvil válido: no sale y queda el motivo, sin teléfono', async () => {
      const minor = await patient({
        firstName: 'Valentina',
        birthDate: new Date('2018-03-01'),
        phone: OWN,
        phoneE164: OWN,
      });
      await owner.patientResponsibleParty.create({
        data: {
          tenantId,
          patientId: minor.id,
          fullName: 'Carmen Díaz',
          email: 'carmen@example.com',
          relationship: 'MOTHER',
        },
      });
      const a = await appointment(minor.id);
      await inTenant(() => send.handle(a.payload));
      await inTenant(() => send.handle(a.payload));
      expect(provider.calls).toBe(0);
      const all = await rows(a.id);
      expect(all).toHaveLength(1);
      expect(all[0]).toMatchObject({
        status: 'CANCELLED',
        recipientKind: 'RESPONSIBLE',
        recipientHash: null,
        recipientMasked: '***',
        lastError:
          'No se envió: el responsable que recibe los avisos del paciente no tiene un móvil válido.',
      });
    });
  });
});
