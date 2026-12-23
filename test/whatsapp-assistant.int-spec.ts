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
        options: ['CONFIRM', 'RESCHEDULE'],
        attentionDays: [0, 1, 2, 3, 4, 5, 6],
        attentionFromMinute: 0,
        attentionUntilMinute: 1440,
      },
    });
    // Abierta siempre: las horas libres no dependen de cuándo corre la prueba.
    const schedule = await owner.locationSchedule.create({
      data: { tenantId: tenant.id, locationId: location.id },
    });
    await owner.locationScheduleRange.createMany({
      data: [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({
        tenantId: tenant.id,
        scheduleId: schedule.id,
        weekday,
        startMinute: 0,
        endMinute: 1440,
      })),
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
      'dxa:move',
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

  describe('cambiar la cita', () => {
    const read = (id: string) =>
      owner.appointment.findUniqueOrThrow({ where: { id } });
    const offered = () =>
      last().choices.filter((c) => c.id.startsWith('dxa:slot:'));
    const startOf = (choice: string) =>
      new Date(Number(choice.split(':').pop()) * 60_000);

    async function booked() {
      const phone = newPhone();
      const { id: patientId } = await patient(a, phone);
      return { phone, ...(await appointment(a, patientId)) };
    }

    it('ofrece cinco horas y mueve la cita con el mismo profesional, auditado con origen ASSISTANT', async () => {
      const { phone, id, start, end, providerId } = await booked();
      await receive(a, press(phone, 'dxa:move'));
      expect(last().body).toBe(TEXTS.pickSlot);
      expect(offered()).toHaveLength(5);
      const chosen = offered()[2].id;
      await receive(a, press(phone, chosen));
      expect(last().body).toMatch(/queda cambiada: .*Sede Altamira/);
      const after = await read(id);
      expect(after.start).toEqual(startOf(chosen));
      expect(after.end.getTime() - after.start.getTime()).toBe(
        end.getTime() - start.getTime(),
      );
      expect(after).toMatchObject({ providerId, status: 'SCHEDULED' });
      expect(after.whatsappAssistantAt).not.toBeNull();
      const events = await owner.auditEvent.findMany({
        where: { resourceId: id, action: 'UPDATE' },
      });
      expect(events).toHaveLength(1);
      expect(events[0].actorUserId).toBeNull();
      expect(events[0].metadata).toMatchObject({
        origin: 'ASSISTANT',
        reason: 'APPOINTMENT_MOVED',
        move: { from: { start: start.toISOString() } },
      });
      // Pulsar otra vez la misma hora no hace nada más.
      await receive(a, press(phone, chosen));
      expect(last().body).toContain('queda cambiada');
      expect(await owner.auditEvent.count({ where: { resourceId: id } })).toBe(
        1,
      );
    });

    it('dos pacientes a la vez por la misma hora: uno la consigue y al otro se le ofrecen otras', async () => {
      const one = await booked();
      const two = await booked();
      await receive(a, press(one.phone, 'dxa:move'));
      const minute = offered()[0].id.split(':').pop()!;
      await Promise.all(
        [one, two].map((p) =>
          receive(a, press(p.phone, `dxa:slot:${p.id}:${minute}`)),
        ),
      );
      const bodies = provider.interactive.slice(-2).map((m) => m.message.body);
      expect(bodies.filter((t) => t.includes('queda cambiada'))).toHaveLength(
        1,
      );
      expect(bodies.filter((t) => t === TEXTS.slotGone)).toHaveLength(1);
      const rows = await Promise.all([read(one.id), read(two.id)]);
      const target = startOf(minute).getTime();
      expect(rows.filter((r) => r.start.getTime() === target)).toHaveLength(1);
      const loser = rows[0].start.getTime() === target ? 1 : 0;
      expect(rows[loser].start).toEqual([one, two][loser].start);
    });

    it('una hora inventada (ocupada, pasada o fuera de alcance) no mueve la cita', async () => {
      const mine = await booked();
      const other = await booked();
      const minute = (d: Date) => Math.floor(d.getTime() / 60_000);
      const past = Math.floor(Date.now() / 60_000) - 600;
      for (const m of [minute(other.start), past, 99_999_999]) {
        await receive(a, press(mine.phone, `dxa:slot:${mine.id}:${m}`));
        expect(last().body).toBe(TEXTS.slotGone);
      }
      expect((await read(mine.id)).start).toEqual(mine.start);
    });

    it('la cita de otro teléfono, u otra clínica, no se mueve', async () => {
      const { phone, id, start } = await booked();
      await receive(a, press(phone, 'dxa:move'));
      const chosen = offered()[0].id;
      await receive(a, press(newPhone(), chosen));
      expect(last().body).toBe(TEXTS.notMoved);
      await receive(b, press(phone, chosen));
      expect(last().body).toBe(TEXTS.notMoved);
      expect((await read(id)).start).toEqual(start);
    });

    it('con sillones: solo donde quede uno libre, y se le asigna', async () => {
      const chair = await owner.chair.create({
        data: { tenantId: a.tenantId, locationId: a.locationId, name: 'Uno' },
      });
      const { phone, id } = await booked();
      await receive(a, press(phone, 'dxa:move'));
      await receive(a, press(phone, offered()[1].id));
      expect((await read(id)).chairId).toBe(chair.id);
      await owner.chair.update({
        where: { id: chair.id },
        data: { active: false },
      });
    });

    it('dentro del plazo de la política: no la mueve y avisa a recepción', async () => {
      const { phone, patientId, id, start } = await booked();
      await receive(a, press(phone, 'dxa:move'));
      const chosen = offered()[0].id;
      await owner.cancellationPolicyVersion.create({
        data: {
          tenantId: a.tenantId,
          locationId: a.locationId,
          version: 1,
          noticeHours: 168,
          createdById: a.providerId,
        },
      });
      await receive(a, press(phone, chosen));
      expect(last().body).toContain(TEXTS.lateChange);
      expect((await read(id)).start).toEqual(start);
      expect((await tasks(a, phone))[0]).toMatchObject({
        title: HANDOFF_TITLES.LATE_CHANGE,
        patientId,
        appointmentId: id,
      });
    });
  });

  describe('pedir cita', () => {
    let typeId: string;
    const offered = () => last().choices.filter((c) => /:m[0-9]+$/.test(c.id));
    const startOf = (choice: string) =>
      new Date(Number(choice.split(':m').pop()) * 60_000);
    const mode = (existingPatientMode: 'DIRECT' | 'REQUEST', enabled = true) =>
      owner.onlineBookingSettings.upsert({
        where: { tenantId: a.tenantId },
        create: { tenantId: a.tenantId, enabled, existingPatientMode },
        update: { enabled, existingPatientMode },
      });
    const events = (resourceId: string) =>
      owner.auditEvent.findMany({
        where: { tenantId: a.tenantId, resourceId },
        orderBy: { occurredAt: 'asc' },
      });

    /** Hasta la lista de horas; devuelve teléfono, paciente y horas. */
    async function untilTimes() {
      const phone = newPhone();
      const { id: patientId } = await patient(a, phone);
      await receive(a, text(phone, 'Pedir una cita'));
      expect(last().choices[0].title).toBe('Limpieza');
      await receive(a, press(phone, last().choices[0].id));
      expect(last().body).toBe(TEXTS.pickSlot);
      return { phone, patientId, times: offered() };
    }

    beforeAll(async () => {
      await owner.locationWhatsappAssistantSettings.updateMany({
        where: { tenantId: { in: [a.tenantId, b.tenantId] } },
        data: { options: ['CONFIRM', 'RESCHEDULE', 'BOOK'] },
      });
      const type = await owner.appointmentType.create({
        data: {
          tenantId: a.tenantId,
          name: 'Limpieza',
          durationMinutes: 30,
          color: '#2563EB',
        },
      });
      typeId = type.id;
      await owner.appointmentTypeOnlineSettings.create({
        data: {
          tenantId: a.tenantId,
          appointmentTypeId: typeId,
          visibleOnline: true,
        },
      });
    });

    it('reserva directa: crea la cita una vez, con su origen en la auditoría', async () => {
      await mode('DIRECT');
      const { phone, patientId, times } = await untilTimes();
      expect(times).toHaveLength(5);
      await receive(a, press(phone, times[1].id));
      expect(last().body).toContain('queda reservada');
      await receive(a, press(phone, times[1].id));
      expect(last().body).toContain('queda reservada');
      const own = await owner.appointment.findMany({ where: { patientId } });
      expect(own).toHaveLength(1);
      expect(own[0]).toMatchObject({
        start: startOf(times[1].id),
        appointmentTypeId: typeId,
        locationId: a.locationId,
        status: 'SCHEDULED',
      });
      expect(own[0].whatsappAssistantAt).not.toBeNull();
      const [request] = await owner.onlineBookingRequest.findMany({
        where: { patientId },
      });
      expect(request).toMatchObject({
        status: 'BOOKED',
        appointmentId: own[0].id,
      });
      for (const resourceId of [request.id, own[0].id]) {
        const [event] = await events(resourceId);
        expect(event).toMatchObject({ action: 'CREATE', actorUserId: null });
        expect(event.metadata).toMatchObject({
          origin: 'ASSISTANT',
          reason: 'ONLINE_BOOKING_BOOKED',
        });
      }
    });

    it('como solicitud: una sola en la bandeja y sin prometer la cita', async () => {
      await mode('REQUEST');
      const { phone, patientId, times } = await untilTimes();
      await receive(a, press(phone, times[2].id));
      expect(last().body).toContain('Aún no está reservada');
      await receive(a, press(phone, times[2].id));
      expect(last().body).toContain('Aún no está reservada');
      const requests = await owner.onlineBookingRequest.findMany({
        where: { patientId },
      });
      expect(requests).toHaveLength(1);
      expect(requests[0].status).toBe('PENDING');
      expect(await owner.appointment.count({ where: { patientId } })).toBe(0);
      expect((await events(requests[0].id))[0].metadata).toMatchObject({
        origin: 'ASSISTANT',
        reason: 'ONLINE_BOOKING_REQUESTED',
      });
    });

    it('dos pacientes a la vez por la misma hora: una cita y otras horas para el otro', async () => {
      await mode('DIRECT');
      const one = await untilTimes();
      const two = await untilTimes();
      const minute = one.times[0].id.split(':m').pop()!;
      await Promise.all(
        [one, two].map((p) =>
          receive(
            a,
            press(p.phone, p.times[0].id.replace(/:m[0-9]+$/, `:m${minute}`)),
          ),
        ),
      );
      const bodies = provider.interactive.slice(-2).map((m) => m.message.body);
      expect(bodies.filter((t) => t.includes('queda reservada'))).toHaveLength(
        1,
      );
      expect(bodies.filter((t) => t === TEXTS.slotGone)).toHaveLength(1);
      expect(
        await owner.appointment.count({
          where: { patientId: { in: [one.patientId, two.patientId] } },
        }),
      ).toBe(1);
    });

    it('con la reserva online apagada propone recepción y no reserva', async () => {
      await mode('DIRECT');
      const { phone, patientId, times } = await untilTimes();
      await mode('DIRECT', false);
      await receive(a, press(phone, times[0].id));
      expect(last().body).toBe(TEXTS.noTypes);
      expect(await owner.appointment.count({ where: { patientId } })).toBe(0);
    });

    it('un número desconocido queda como prospecto, una sola vez, con su motivo', async () => {
      const phone = newPhone();
      await receive(a, text(phone, 'Quiero una cita'));
      expect(last().body).toBe(TEXTS.askName);
      await Promise.all([
        receive(a, text(phone, 'Soy Carla Mejía')),
        receive(a, text(phone, 'Carla Mejía')),
      ]);
      const leads = await owner.lead.findMany({
        where: { tenantId: a.tenantId, phoneE164: phone },
      });
      expect(leads).toHaveLength(1);
      expect(leads[0]).toMatchObject({
        fullName: 'Carla Mejía',
        channel: 'WHATSAPP',
        stage: 'NEW',
        fromAssistant: true,
        createdById: null,
        ownerId: null,
        locationId: a.locationId,
      });
      const after = await events(leads[0].id);
      expect(after.map((e) => [e.action, e.actorUserId])).toEqual([
        ['CREATE', null],
        ['UPDATE', null],
      ]);
      expect(JSON.stringify(after)).not.toContain('Carla');
      // Vuelve a pedirla: ya está en la lista, lo lleva recepción.
      await receive(a, text(phone, 'Pedir una cita'));
      expect((await tasks(a, phone))[0].title).toBe(HANDOFF_TITLES.BOOK);
    });

    it('RLS: el prospecto de una clínica no impide el de otra', async () => {
      const phone = newPhone();
      for (const clinic of [a, b]) {
        await receive(clinic, text(phone, 'Pedir una cita'));
        await receive(clinic, text(phone, 'Luis Rojas'));
        await receive(clinic, text(phone, 'Revisión'));
        expect(last().body).toBe(TEXTS.leadTaken);
        const [lead] = await owner.lead.findMany({
          where: { tenantId: clinic.tenantId, phoneE164: phone },
        });
        expect(lead.interestReason).toBe('Revisión');
      }
    });

    it('la base no admite un prospecto sin autor que no sea del asistente', async () => {
      const phone = newPhone();
      await expect(
        owner.lead.create({
          data: {
            tenantId: a.tenantId,
            locationId: a.locationId,
            fullName: 'Sin autor',
            phone,
            phoneE164: phone,
            channel: 'WHATSAPP',
          },
        }),
      ).rejects.toThrow(/leads_author_check/);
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
