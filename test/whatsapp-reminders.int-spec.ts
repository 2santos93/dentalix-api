import { randomUUID } from 'node:crypto';
import { Test, TestingModule } from '@nestjs/testing';
import { Prisma, PrismaClient } from '@prisma/client';
import { AppModule } from '../src/app.module';
import { TenantContextService } from '../src/shared/tenancy/tenant-context.service';
import {
  WHATSAPP_REPOSITORY,
  type WhatsappRepository,
} from '../src/modules/whatsapp/domain/ports/whatsapp-repository.port';
import { HandleWhatsappWebhookUseCase } from '../src/modules/whatsapp/application/handle-whatsapp-webhook.use-case';
import {
  WHATSAPP_CIPHER,
  type WhatsappCipher,
} from '../src/modules/whatsapp/infrastructure/whatsapp-cipher';
import { signWebhookBody } from '../src/modules/whatsapp/domain/whatsapp-webhook-signature';
import { CreateConfirmationLinkUseCase } from '../src/modules/appointment-confirmations/application/use-cases/create-confirmation-link.use-case';
import { hashConfirmationToken } from '../src/modules/appointment-confirmations/application/confirmation-token';
import {
  APPOINTMENT_CONFIRMATION_REPOSITORY,
  type AppointmentConfirmationRepository,
} from '../src/modules/appointment-confirmations/domain/ports/appointment-confirmation-repository.port';
import { purgeTenantsBySubdomain } from './support/tenant-purge';
import {
  REGIONAL_CARACAS_FIXTURE,
  locationData,
} from './support/location-fixtures';

// DX-126 contra Postgres con la app real: la cola de WhatsApp en
// outbound_messages (índice único por recordatorio, payload solo PENDING,
// tope con candado), el webhook firmado e idempotente por wamid y el
// AISLAMIENTO: el webhook de una clínica no toca citas de otra (RLS).
const owner = new PrismaClient<Prisma.PrismaClientOptions>({
  datasources: { db: { url: process.env.DIRECT_URL } },
});

const SUBDOMAINS = ['dx126-int-a', 'dx126-int-b'];
const HOUR = 3_600_000;
const REQUEST = { requestId: null, ip: null, userAgent: null };

interface Clinic {
  tenantId: string;
  locationId: string;
  appointmentId: string;
  phoneNumberId: string;
  appSecret: string;
  wamid: string;
  outboundId: string;
}

describe('DX-126 · recordatorios por WhatsApp (int)', () => {
  let moduleRef: TestingModule;
  let repo: WhatsappRepository;
  let cipher: WhatsappCipher;
  let tenantContext: TenantContextService;
  let webhook: HandleWhatsappWebhookUseCase;
  let a: Clinic;
  let b: Clinic;

  async function seed(
    subdomain: string,
    phoneNumberId: string,
  ): Promise<Clinic> {
    const tenant = await owner.tenant.create({
      data: { name: `Clínica ${subdomain}`, subdomain },
    });
    const location = await owner.location.create({
      data: locationData(REGIONAL_CARACAS_FIXTURE, {
        tenantId: tenant.id,
        name: 'Sede Altamira',
      }),
    });
    const provider = await owner.user.create({
      data: {
        email: `doc@${subdomain}.test`,
        passwordHash: 'x',
        fullName: 'Dra. Prueba',
      },
    });
    await owner.clinicMembership.create({
      data: { tenantId: tenant.id, userId: provider.id, role: 'DENTIST' },
    });
    const patient = await owner.patient.create({
      data: {
        tenantId: tenant.id,
        firstName: 'Ana',
        lastName: 'Pérez',
        phone: '+584141234567',
        phoneE164: '+584141234567',
        contactChannel: 'WHATSAPP',
        whatsappOptInAt: new Date(),
        whatsappOptInSource: 'IN_PERSON',
      },
    });
    const start = new Date(Date.now() + 48 * HOUR);
    const appointment = await owner.appointment.create({
      data: {
        tenantId: tenant.id,
        locationId: location.id,
        patientId: patient.id,
        providerId: provider.id,
        start,
        end: new Date(start.getTime() + 30 * 60_000),
        status: 'SCHEDULED',
      },
    });
    const appSecret = randomUUID().replace(/-/g, '');
    await owner.tenant.update({
      where: { id: tenant.id },
      data: {
        whatsappPhoneNumberId: phoneNumberId,
        whatsappVerifyTokenHash: cipher.hashVerifyToken(
          `verify-${subdomain}-token`,
        ),
      },
    });
    await owner.whatsappChannel.create({
      data: {
        tenantId: tenant.id,
        phoneNumberId,
        accessTokenEnc: cipher.encryptSecret(
          'EAAG-token-de-prueba-0000',
          tenant.id,
          'accessToken',
        ),
        appSecretEnc: cipher.encryptSecret(appSecret, tenant.id, 'appSecret'),
        verifyTokenEnc: cipher.encryptSecret(
          `verify-${subdomain}-token`,
          tenant.id,
          'verifyToken',
        ),
        accessTokenLast4: '0000',
        templateName: 'recordatorio_cita',
      },
    });
    // Un recordatorio ya enviado, con su wamid.
    const outboundId = randomUUID();
    const claim = await tenantContext.run(tenant.id, () =>
      repo.claim({
        id: outboundId,
        appointmentId: appointment.id,
        locationId: location.id,
        leadHours: 48,
        start,
        recipientMasked: '+58***4567',
        recipientHash: cipher.hashPhone('+584141234567', tenant.id),
        recipientKind: 'PATIENT',
        payload: Buffer.from('cifrado'),
        language: 'es',
        costEstimateUsd: 0.01,
        monthlyCap: null,
        monthFrom: new Date(Date.now() - 30 * 24 * HOUR),
        monthTo: new Date(Date.now() + 30 * 24 * HOUR),
      }),
    );
    expect(claim.kind).toBe('CLAIMED');
    const wamid = `wamid.${subdomain}`;
    await tenantContext.run(tenant.id, async () => {
      // DX-126-bis: solo se marca enviado lo que ganó el candado.
      await repo.beginSend(outboundId, new Date(Date.now() + HOUR));
      await repo.markSent(outboundId, wamid, new Date());
    });
    // El enlace de confirmación que responden los botones (DX-005).
    await tenantContext.run(tenant.id, async () => {
      const link = await moduleRef
        .get(CreateConfirmationLinkUseCase)
        .execute({ appointmentId: appointment.id, automatic: true });
      const issued = await moduleRef
        .get<AppointmentConfirmationRepository>(
          APPOINTMENT_CONFIRMATION_REPOSITORY,
        )
        .findByTokenHash(hashConfirmationToken(link.token));
      await repo.attachConfirmation(outboundId, issued!.confirmation.id);
    });
    return {
      tenantId: tenant.id,
      locationId: location.id,
      appointmentId: appointment.id,
      phoneNumberId,
      appSecret,
      wamid,
      outboundId,
    };
  }

  function body(phoneNumberId: string, value: Record<string, unknown>) {
    return {
      object: 'whatsapp_business_account',
      entry: [
        {
          id: 'w',
          changes: [
            {
              field: 'messages',
              value: { metadata: { phone_number_id: phoneNumberId }, ...value },
            },
          ],
        },
      ],
    };
  }

  function receive(clinic: Clinic, value: Record<string, unknown>) {
    const b = body(clinic.phoneNumberId, value);
    const raw = Buffer.from(JSON.stringify(b));
    return webhook.receive(
      raw,
      signWebhookBody(raw, clinic.appSecret),
      b,
      REQUEST,
    );
  }

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    await moduleRef.init();
    repo = moduleRef.get(WHATSAPP_REPOSITORY);
    cipher = moduleRef.get(WHATSAPP_CIPHER);
    tenantContext = moduleRef.get(TenantContextService);
    webhook = moduleRef.get(HandleWhatsappWebhookUseCase);
    await purgeTenantsBySubdomain(owner, SUBDOMAINS);
    await owner.user.deleteMany({
      where: { email: { in: SUBDOMAINS.map((s) => `doc@${s}.test`) } },
    });
    a = await seed(SUBDOMAINS[0], '1111100001');
    b = await seed(SUBDOMAINS[1], '2222200002');
  });

  afterAll(async () => {
    await purgeTenantsBySubdomain(owner, SUBDOMAINS);
    await owner.user.deleteMany({
      where: { email: { in: SUBDOMAINS.map((s) => `doc@${s}.test`) } },
    });
    await moduleRef.close();
    await owner.$disconnect();
  });

  describe('outbox en outbound_messages', () => {
    it('al enviarse, el payload cifrado se borra y queda el wamid', async () => {
      const row = await owner.outboundMessage.findUniqueOrThrow({
        where: { id: a.outboundId },
      });
      expect(row).toMatchObject({
        channel: 'WHATSAPP',
        status: 'SENT',
        payload: null,
        providerMessageId: a.wamid,
      });
    });

    it('un segundo reclamo del mismo recordatorio devuelve la fila que ya hay', async () => {
      const appt = await owner.appointment.findUniqueOrThrow({
        where: { id: a.appointmentId },
      });
      const again = await tenantContext.run(a.tenantId, () =>
        repo.claim({
          id: randomUUID(),
          appointmentId: a.appointmentId,
          locationId: a.locationId,
          leadHours: 48,
          start: appt.start,
          recipientMasked: '+58***4567',
          recipientHash: 'f'.repeat(64),
          recipientKind: 'PATIENT',
          payload: Buffer.from('x'),
          language: 'es',
          costEstimateUsd: null,
          monthlyCap: null,
          monthFrom: new Date(0),
          monthTo: new Date(Date.now() + HOUR),
        }),
      );
      expect(again).toMatchObject({
        kind: 'EXISTING',
        row: { id: a.outboundId },
      });
      expect(
        await owner.outboundMessage.count({
          where: { appointmentId: a.appointmentId },
        }),
      ).toBe(1);
    });

    it('la BD no deja payload fuera de PENDING ni dos filas por recordatorio', async () => {
      await expect(
        owner.outboundMessage.update({
          where: { id: a.outboundId },
          data: { payload: Buffer.from('x') },
        }),
      ).rejects.toThrow(/outbound_messages_payload_check/);
      const appt = await owner.appointment.findUniqueOrThrow({
        where: { id: a.appointmentId },
      });
      await expect(
        owner.outboundMessage.create({
          data: {
            tenantId: a.tenantId,
            channel: 'WHATSAPP',
            template: 'appointment-reminder',
            recipientMasked: '+58***4567',
            recipientHash: 'e'.repeat(64),
            appointmentId: a.appointmentId,
            locationId: a.locationId,
            reminderLeadHours: 48,
            reminderStart: appt.start,
          },
        }),
      ).rejects.toThrow(
        /Unique constraint|outbound_messages_whatsapp_reminder_key/,
      );
    });

    it('tope mensual: con la sede llena el reclamo queda CANCELLED', async () => {
      const appt = await owner.appointment.findUniqueOrThrow({
        where: { id: a.appointmentId },
      });
      const capped = await tenantContext.run(a.tenantId, () =>
        repo.claim({
          id: randomUUID(),
          appointmentId: a.appointmentId,
          locationId: a.locationId,
          leadHours: 2,
          start: appt.start,
          recipientMasked: '+58***4567',
          recipientHash: 'd'.repeat(64),
          recipientKind: 'PATIENT',
          payload: Buffer.from('x'),
          language: 'es',
          costEstimateUsd: 0.01,
          monthlyCap: 1,
          monthFrom: new Date(Date.now() - HOUR),
          monthTo: new Date(Date.now() + HOUR),
        }),
      );
      expect(capped).toEqual({ kind: 'CAPPED', used: 1 });
      const row = await owner.outboundMessage.findFirstOrThrow({
        where: { appointmentId: a.appointmentId, reminderLeadHours: 2 },
      });
      expect(row).toMatchObject({ status: 'CANCELLED', payload: null });
    });
  });

  describe('webhook firmado', () => {
    it('el mismo wamid entrante dos veces: una sola respuesta, un solo evento de auditoría', async () => {
      const value = {
        messages: [
          {
            from: '584141234567',
            id: 'wamid.in.a.1',
            type: 'button',
            button: { payload: 'CALL_ME', text: 'Llamarme' },
            context: { id: a.wamid },
          },
        ],
      };
      await expect(receive(a, value)).resolves.toBe('OK');
      await expect(receive(a, value)).resolves.toBe('OK');
      const appt = await owner.appointment.findUniqueOrThrow({
        where: { id: a.appointmentId },
      });
      expect(appt.callbackRequestedAt).not.toBeNull();
      expect(
        await owner.whatsappInboundMessage.count({
          where: { tenantId: a.tenantId },
        }),
      ).toBe(1);
      const events = await owner.auditEvent.findMany({
        where: {
          resourceId: a.appointmentId,
          metadata: { path: ['origin'], equals: 'WHATSAPP' },
        },
      });
      expect(events).toHaveLength(1);
    });

    it('firma de otro secreto: no cambia nada', async () => {
      const value = {
        statuses: [{ id: a.wamid, status: 'read', timestamp: '1765900000' }],
      };
      const bodyA = body(a.phoneNumberId, value);
      const raw = Buffer.from(JSON.stringify(bodyA));
      await expect(
        webhook.receive(raw, signWebhookBody(raw, b.appSecret), bodyA, REQUEST),
      ).resolves.toBe('UNAUTHORIZED');
      const row = await owner.outboundMessage.findUniqueOrThrow({
        where: { id: a.outboundId },
      });
      expect(row.status).toBe('SENT');
    });

    it('los estados solo avanzan: leído y después entregado sigue leído', async () => {
      await receive(a, {
        statuses: [
          { id: a.wamid, status: 'read', timestamp: '1765900000' },
          { id: a.wamid, status: 'delivered', timestamp: '1765900001' },
        ],
      });
      const row = await owner.outboundMessage.findUniqueOrThrow({
        where: { id: a.outboundId },
      });
      expect(row.status).toBe('READ');
      expect(row.sentAt).not.toBeNull();
    });
  });

  describe('aislamiento entre clínicas (RLS)', () => {
    it('el webhook de B con el wamid de A no toca la cita ni el mensaje de A', async () => {
      const before = await owner.appointment.findUniqueOrThrow({
        where: { id: a.appointmentId },
      });
      const rowBefore = await owner.outboundMessage.findUniqueOrThrow({
        where: { id: a.outboundId },
      });
      await expect(
        receive(b, {
          messages: [
            {
              from: '584141234567',
              id: 'wamid.in.b.attack',
              type: 'button',
              button: { payload: 'CANCEL', text: 'Cancelar' },
              context: { id: a.wamid },
            },
            {
              from: '584141234567',
              id: 'wamid.in.b.text',
              type: 'text',
              text: { body: 'hola' },
              context: { id: a.wamid },
            },
          ],
          statuses: [
            { id: a.wamid, status: 'failed', errors: [{ code: 131026 }] },
          ],
        }),
      ).resolves.toBe('OK');
      expect(
        await owner.appointment.findUniqueOrThrow({
          where: { id: a.appointmentId },
        }),
      ).toEqual(before);
      expect(
        await owner.outboundMessage.findUniqueOrThrow({
          where: { id: a.outboundId },
        }),
      ).toEqual(rowBefore);
      // B no ve el recordatorio de A por su wamid.
      await expect(
        tenantContext.run(b.tenantId, () =>
          repo.findReplyTarget(a.wamid, 'x'.repeat(64), new Date()),
        ),
      ).resolves.toBeNull();
    });

    it('B no lee el canal (ni los secretos cifrados) de A', async () => {
      const seen = await tenantContext.run(b.tenantId, () =>
        repo.findChannel(),
      );
      expect(seen?.phoneNumberId).toBe(b.phoneNumberId);
    });
  });
});
