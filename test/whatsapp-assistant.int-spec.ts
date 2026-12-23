import { randomUUID } from 'node:crypto';
import { Test, TestingModule } from '@nestjs/testing';
import { Prisma, PrismaClient } from '@prisma/client';
import { AppModule } from '../src/app.module';
import { PrismaPatientRepository } from '../src/modules/patients/infrastructure/repositories/prisma-patient.repository';
import { PrismaService } from '../src/shared/prisma/prisma.service';
import { TenantContextService } from '../src/shared/tenancy/tenant-context.service';
import { HandleWhatsappWebhookUseCase } from '../src/modules/whatsapp/application/handle-whatsapp-webhook.use-case';
import { RATE_LIMIT } from '../src/modules/whatsapp/domain/whatsapp-assistant';
import {
  HANDOFF_TITLES,
  TEXTS,
} from '../src/modules/whatsapp/domain/whatsapp-assistant-texts';
import {
  MESSAGING_PROVIDER,
  MessagingProviderError,
} from '../src/modules/whatsapp/domain/messaging-provider.port';
import {
  WHATSAPP_ASSISTANT_REPOSITORY,
  type WhatsappAssistantRepository,
} from '../src/modules/whatsapp/domain/ports/whatsapp-assistant-repository.port';
import type { FakeMessagingProvider } from '../src/modules/whatsapp/infrastructure/fake-messaging.provider';
import {
  WHATSAPP_CIPHER,
  type WhatsappCipher,
} from '../src/modules/whatsapp/infrastructure/whatsapp-cipher';
import { signWebhookBody } from '../src/modules/whatsapp/domain/whatsapp-webhook-signature';
import { purgeTenantsBySubdomain } from './support/tenant-purge';
import {
  REGIONAL_CARACAS_FIXTURE,
  locationData,
} from './support/location-fixtures';

// DX-575 contra Postgres con la app real y el proveedor falso: el webhook
// firmado llega al asistente, confirma con el efecto de DX-005, pasa a
// recepción con UNA tarea, y nada cruza de clínica (RLS).
const owner = new PrismaClient<Prisma.PrismaClientOptions>({
  datasources: { db: { url: process.env.DIRECT_URL } },
});

const SUBDOMAINS = ['dx575-int-a', 'dx575-int-b'];
const EMAILS = SUBDOMAINS.map((s) => `doc@${s}.test`);
const HOUR = 3_600_000;
const REQUEST = { requestId: null, ip: null, userAgent: null };

interface Clinic {
  tenantId: string;
  locationId: string;
  providerId: string;
  phoneNumberId: string;
  appSecret: string;
}

describe('DX-575 · asistente de WhatsApp (int)', () => {
  let moduleRef: TestingModule;
  let cipher: WhatsappCipher;
  let provider: FakeMessagingProvider;
  let webhook: HandleWhatsappWebhookUseCase;
  let a: Clinic;
  let b: Clinic;
  let phones = 0;
  let slots = 0;

  /** Un número nuevo por prueba: cada una tiene su conversación. */
  const newPhone = () => `+58414${String(5_750_000 + (phones += 1))}`;

  async function seed(
    subdomain: string,
    phoneNumberId: string,
  ): Promise<Clinic> {
    const tenant = await owner.tenant.create({
      data: {
        name: `Clínica ${subdomain}`,
        subdomain,
        whatsappPhoneNumberId: phoneNumberId,
        whatsappVerifyTokenHash: cipher.hashVerifyToken(`verify-${subdomain}`),
      },
    });
    const location = await owner.location.create({
      data: locationData(REGIONAL_CARACAS_FIXTURE, {
        tenantId: tenant.id,
        name: 'Sede Altamira',
      }),
    });
    const user = await owner.user.create({
      data: {
        email: `doc@${subdomain}.test`,
        passwordHash: 'x',
        fullName: 'Dra. Prueba',
      },
    });
    await owner.clinicMembership.create({
      data: { tenantId: tenant.id, userId: user.id, role: 'DENTIST' },
    });
    const appSecret = randomUUID().replace(/-/g, '');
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
          `verify-${subdomain}`,
          tenant.id,
          'verifyToken',
        ),
        accessTokenLast4: '0000',
        templateName: 'recordatorio_cita',
      },
    });
    await owner.locationWhatsappAssistantSettings.create({
      data: {
        tenantId: tenant.id,
        locationId: location.id,
        enabled: true,
        options: ['CONFIRM'],
        attentionDays: [0, 1, 2, 3, 4, 5, 6],
        attentionFromMinute: 0,
        attentionUntilMinute: 1440,
      },
    });
    return {
      tenantId: tenant.id,
      locationId: location.id,
      providerId: user.id,
      phoneNumberId,
      appSecret,
    };
  }

  const patient = (clinic: Clinic, phone: string, firstName = 'Ana') =>
    owner.patient.create({
      data: {
        tenantId: clinic.tenantId,
        firstName,
        lastName: 'Apellidosecreto',
        phone,
        phoneE164: phone,
      },
    });

  async function appointment(clinic: Clinic, patientId: string) {
    slots += 1;
    const start = new Date(Date.now() + 48 * HOUR + slots * HOUR);
    return owner.appointment.create({
      data: {
        tenantId: clinic.tenantId,
        locationId: clinic.locationId,
        patientId,
        providerId: clinic.providerId,
        start,
        end: new Date(start.getTime() + 30 * 60_000),
        status: 'SCHEDULED',
      },
    });
  }

  function receive(clinic: Clinic, message: Record<string, unknown>) {
    const body = {
      object: 'whatsapp_business_account',
      entry: [
        {
          id: 'w',
          changes: [
            {
              field: 'messages',
              value: {
                metadata: { phone_number_id: clinic.phoneNumberId },
                messages: [message],
              },
            },
          ],
        },
      ],
    };
    const raw = Buffer.from(JSON.stringify(body));
    return webhook.receive(
      raw,
      signWebhookBody(raw, clinic.appSecret),
      body,
      REQUEST,
    );
  }

  const text = (phone: string, body: string, id = `wamid.${randomUUID()}`) => ({
    from: phone.slice(1),
    id,
    type: 'text',
    text: { body },
  });

  const press = (phone: string, choice: string) => ({
    from: phone.slice(1),
    id: `wamid.${randomUUID()}`,
    type: 'interactive',
    interactive: {
      type: 'button_reply',
      button_reply: { id: choice, title: 'x' },
    },
  });

  const last = () =>
    provider.interactive[provider.interactive.length - 1].message;

  const tasks = (clinic: Clinic, phone: string) =>
    owner.staffTask.findMany({
      where: { tenantId: clinic.tenantId, contactPhone: phone },
      orderBy: { createdAt: 'asc' },
    });

  function suppress(patientId: string) {
    const context = moduleRef.get(TenantContextService);
    const patients = new PrismaPatientRepository(
      moduleRef.get(PrismaService),
      context,
      { platformMinYears: 15 },
    );
    return context.run(a.tenantId, () =>
      patients.partiallySuppress(patientId, {
        reason: 'Solicitud de la persona sobre sus datos',
        actorId: a.providerId,
        assertAllowed: () => undefined,
      }),
    );
  }

  const cleanup = async () => {
    await purgeTenantsBySubdomain(owner, SUBDOMAINS);
    await owner.user.deleteMany({ where: { email: { in: EMAILS } } });
  };

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    await moduleRef.init();
    cipher = moduleRef.get(WHATSAPP_CIPHER);
    provider = moduleRef.get(MESSAGING_PROVIDER);
    webhook = moduleRef.get(HandleWhatsappWebhookUseCase);
    await cleanup();
    a = await seed(SUBDOMAINS[0], '5750000001');
    b = await seed(SUBDOMAINS[1], '5750000002');
  });

  beforeEach(() => provider.reset());

  afterAll(async () => {
    await cleanup();
    await moduleRef.close();
    await owner.$disconnect();
  });

  it('saluda con el menú y «Confirmar» confirma la cita con la auditoría del enlace, origen ASSISTANT', async () => {
    const phone = newPhone();
    const { id: patientId } = await patient(a, phone);
    const { id } = await appointment(a, patientId);

    await receive(a, text(phone, 'Hola'));
    expect(last().choices.map((c) => c.id)).toEqual([
      'dxa:confirm',
      'dxa:reception',
    ]);
    await receive(a, press(phone, 'dxa:confirm'));

    const after = await owner.appointment.findUniqueOrThrow({ where: { id } });
    expect(after.status).toBe('CONFIRMED');
    expect(after.whatsappAssistantAt).not.toBeNull();
    expect(last().body).toMatch(/queda confirmada: .*Sede Altamira/);
    expect(JSON.stringify(provider.interactive)).not.toContain(
      'Apellidosecreto',
    );
    const events = await owner.auditEvent.findMany({
      where: { resourceId: id, action: 'UPDATE' },
    });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      actorUserId: null,
      resourceType: 'APPOINTMENT',
    });
    expect(events[0].metadata).toMatchObject({
      origin: 'ASSISTANT',
      reason: 'CONFIRMATION_LINK_CONFIRMED',
    });

    // Los envíos quedan registrados, sin cita ni teléfono en claro.
    const sent = await owner.outboundMessage.findMany({
      where: { tenantId: a.tenantId, template: 'assistant' },
    });
    expect(sent).toHaveLength(2);
    for (const row of sent) {
      expect(row).toMatchObject({ status: 'SENT', appointmentId: null });
      expect(JSON.stringify(row)).not.toContain(phone);
    }
  });

  it('un número desconocido no recibe datos de nadie', async () => {
    await receive(a, press(newPhone(), 'dxa:confirm'));
    expect(last().body).toBe(TEXTS.noAppointment);
  });

  it('un id de cita de otro teléfono no la confirma', async () => {
    const { id: patientId } = await patient(a, newPhone());
    const { id } = await appointment(a, patientId);
    await receive(a, press(newPhone(), `dxa:confirm:a:${id}`));
    expect(last().body).toBe(TEXTS.noAppointment);
    const row = await owner.appointment.findUniqueOrThrow({ where: { id } });
    expect(row.status).toBe('SCHEDULED');
  });

  it('teléfono compartido: pregunta por nombre de pila y confirma solo la elegida', async () => {
    const phone = newPhone();
    const sofia = await patient(a, phone, 'Sofía');
    const luis = await patient(a, phone, 'Luis');
    const s = await appointment(a, sofia.id);
    const l = await appointment(a, luis.id);
    await receive(a, press(phone, 'dxa:confirm'));
    expect(last().body).toBe(TEXTS.pickPatient);
    expect(last().choices.map((c) => c.title)).toEqual([
      'Luis',
      'Sofía',
      'Hablar con recepción',
    ]);
    await receive(a, press(phone, `dxa:confirm:p:${luis.id}`));
    const rows = await owner.appointment.findMany({
      where: { id: { in: [s.id, l.id] } },
    });
    expect(rows.find((r) => r.id === l.id)!.status).toBe('CONFIRMED');
    expect(rows.find((r) => r.id === s.id)!.status).toBe('SCHEDULED');
  });

  it('no entendido dos veces: recepción, una sola tarea con lo que escribe después, y silencio', async () => {
    const phone = newPhone();
    const { id: patientId } = await patient(a, phone);
    const { id } = await appointment(a, patientId);
    await receive(a, text(phone, 'Se me cayó la corona'));
    expect(await tasks(a, phone)).toHaveLength(0);
    await receive(a, text(phone, '¿Qué hago?'));
    expect(last().body).toContain(TEXTS.handoff);
    await receive(a, text(phone, 'Me duele'));
    await receive(a, text(phone, 'Hola'));
    // En pausa no se contesta.
    expect(provider.interactive).toHaveLength(2);

    const open = await tasks(a, phone);
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({
      title: HANDOFF_TITLES.NOT_UNDERSTOOD,
      status: 'OPEN',
      priority: 'HIGH',
      assigneeRole: 'RECEPTION',
      createdById: null,
      locationId: a.locationId,
      patientId,
      appointmentId: id,
      contactMessage: '¿Qué hago?\nMe duele\nHola',
    });
    const events = await owner.auditEvent.findMany({
      where: { resourceId: open[0].id },
    });
    expect(events).toHaveLength(1);
    expect(events[0].metadata).toMatchObject({
      origin: 'ASSISTANT',
      reason: 'WHATSAPP_ASSISTANT_HANDOFF',
    });
    expect(JSON.stringify(events[0])).not.toContain('Qué hago');
    expect(JSON.stringify(events[0])).not.toContain(phone);

    // Pasadas las 24 h vuelve a contestar.
    await owner.whatsappAssistantSession.updateMany({
      where: {
        tenantId: a.tenantId,
        phoneHash: cipher.hashPhone(phone, a.tenantId),
      },
      data: { pausedUntil: new Date(Date.now() - 1000) },
    });
    await receive(a, text(phone, 'Hola'));
    expect(provider.interactive).toHaveLength(3);
  });

  it('dos mensajes a la vez abren una sola tarea y no pierden ninguno', async () => {
    const phone = newPhone();
    await receive(a, press(phone, 'dxa:reception'));
    await Promise.all(
      ['uno', 'dos', 'tres', 'cuatro'].map((t) => receive(a, text(phone, t))),
    );
    const open = await tasks(a, phone);
    expect(open).toHaveLength(1);
    expect(open[0].contactMessage!.split('\n').sort()).toEqual([
      'cuatro',
      'dos',
      'tres',
      'uno',
    ]);
  });

  it('dos primeros mensajes a la vez comparten la conversación', async () => {
    const phone = newPhone();
    await Promise.all([
      receive(a, press(phone, 'dxa:reception')),
      receive(a, press(phone, 'dxa:reception')),
    ]);
    expect(await tasks(a, phone)).toHaveLength(1);
  });

  it('idempotente: el mismo wamid repetido (también a la vez) se atiende una vez', async () => {
    const phone = newPhone();
    const message = text(phone, 'Hola');
    await Promise.all([receive(a, message), receive(a, message)]);
    await receive(a, message);
    expect(provider.interactive).toHaveLength(1);
  });

  it('límite por número: pasado el tope no contesta, y a otro número sí', async () => {
    const phone = newPhone();
    for (let i = 0; i < RATE_LIMIT + 3; i += 1) {
      await receive(a, text(phone, 'Hola'));
    }
    expect(provider.interactive).toHaveLength(RATE_LIMIT);
    await receive(a, text(newPhone(), 'Hola'));
    expect(provider.interactive).toHaveLength(RATE_LIMIT + 1);
  });

  it('si el envío falla, lo pedido queda hecho y el fallo registrado', async () => {
    const phone = newPhone();
    const { id: patientId } = await patient(a, phone);
    const { id } = await appointment(a, patientId);
    provider.failNext(new MessagingProviderError('131026', 'x', true));
    await expect(receive(a, press(phone, 'dxa:confirm'))).resolves.toBe('OK');
    const row = await owner.appointment.findUniqueOrThrow({ where: { id } });
    expect(row.status).toBe('CONFIRMED');
    const failed = await owner.outboundMessage.findFirstOrThrow({
      where: {
        tenantId: a.tenantId,
        template: 'assistant',
        recipientHash: cipher.hashPhone(phone, a.tenantId),
      },
    });
    expect(failed.status).toBe('FAILED');
  });

  it('«BAJA» sigue siendo la baja: el asistente no contesta', async () => {
    const phone = newPhone();
    await patient(a, phone);
    await receive(a, text(phone, 'BAJA'));
    expect(provider.interactive).toHaveLength(0);
  });

  it('RLS: el mismo móvil en otra clínica no ve sus pacientes ni sus citas', async () => {
    const phone = newPhone();
    const { id: patientId } = await patient(a, phone);
    const { id } = await appointment(a, patientId);
    await receive(b, press(phone, 'dxa:confirm'));
    expect(last().body).toBe(TEXTS.noAppointment);
    await receive(b, press(phone, `dxa:confirm:a:${id}`));
    const row = await owner.appointment.findUniqueOrThrow({ where: { id } });
    expect(row.status).toBe('SCHEDULED');
    // La sede de A tampoco existe para B.
    await receive(b, press(phone, `dxa:reception:s:${a.locationId}`));
    expect(await tasks(a, phone)).toHaveLength(0);
    expect((await tasks(b, phone))[0]).toMatchObject({
      locationId: b.locationId,
      patientId: null,
    });
    const repo = moduleRef.get<WhatsappAssistantRepository>(
      WHATSAPP_ASSISTANT_REPOSITORY,
    );
    const active = await moduleRef
      .get(TenantContextService)
      .run(b.tenantId, () => repo.activeLocationIds());
    expect(active).toEqual([b.locationId]);
  });

  it('suprimir a un paciente borra el contacto de sus tareas, también de las que quedaron sin paciente', async () => {
    const phone = newPhone();
    const other = newPhone();
    const one = await patient(a, phone, 'Ana');
    // Mismo nombre de pila: el asistente no sabe quién escribe.
    await patient(a, phone, 'Ana');
    const { id: alone } = await patient(a, other);
    await receive(a, press(phone, 'dxa:confirm'));
    await receive(a, text(phone, 'Soy Ana, me duele'));
    await receive(a, press(other, 'dxa:reception'));
    const [ambiguous] = await tasks(a, phone);
    const [linked] = await tasks(a, other);
    expect(ambiguous).toMatchObject({
      title: HANDOFF_TITLES.AMBIGUOUS,
      patientId: null,
      contactMessage: 'Soy Ana, me duele',
    });
    expect(linked.patientId).toBe(alone);

    await suppress(one.id);
    const read = (id: string) =>
      owner.staffTask.findUniqueOrThrow({ where: { id } });
    const erased = {
      contactPhone: null,
      contactMessage: null,
      suppressedAt: expect.any(Date) as Date,
    };
    expect(await read(ambiguous.id)).toMatchObject(erased);
    // La de otro número, intacta hasta que se suprime a su paciente.
    expect(await read(linked.id)).toMatchObject({ contactPhone: other });
    await suppress(alone);
    expect(await read(linked.id)).toMatchObject(erased);
  });

  it('suprimir a un menor retira la tarea que abrió su responsable sin saberse de qué hijo era', async () => {
    const mom = newPhone();
    const child = async () => {
      const { id } = await owner.patient.create({
        data: {
          tenantId: a.tenantId,
          firstName: 'Sofía',
          lastName: 'Apellidosecreto',
          birthDate: new Date('2018-03-01'),
        },
      });
      await owner.patientResponsibleParty.create({
        data: {
          tenantId: a.tenantId,
          patientId: id,
          fullName: 'María González',
          phone: mom,
          phoneE164: mom,
          relationship: 'MOTHER',
          isPayer: true,
        },
      });
      return id;
    };
    const first = await child();
    await child();
    await receive(a, press(mom, 'dxa:confirm'));
    const [task] = await tasks(a, mom);
    expect(task).toMatchObject({
      title: HANDOFF_TITLES.AMBIGUOUS,
      patientId: null,
    });
    await suppress(first);
    expect(
      await owner.staffTask.findUniqueOrThrow({ where: { id: task.id } }),
    ).toMatchObject({
      contactPhone: null,
      suppressedAt: expect.any(Date) as Date,
    });
  });

  it('apagado: nadie contesta', async () => {
    const where = { tenantId: b.tenantId };
    await owner.locationWhatsappAssistantSettings.updateMany({
      where,
      data: { enabled: false },
    });
    await receive(b, text(newPhone(), 'Hola'));
    expect(provider.interactive).toHaveLength(0);
    await owner.locationWhatsappAssistantSettings.updateMany({
      where,
      data: { enabled: true },
    });
  });
});
