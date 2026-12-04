import { randomBytes } from 'node:crypto';
import { TenantContextService } from '../../../shared/tenancy/tenant-context.service';
import type { CreateConfirmationLinkUseCase } from '../../appointment-confirmations/application/use-cases/create-confirmation-link.use-case';
import type { AppointmentConfirmationRepository } from '../../appointment-confirmations/domain/ports/appointment-confirmation-repository.port';
import type { JobContext } from '../../jobs/domain/job';
import { MessagingProviderError } from '../domain/messaging-provider.port';
import type { WhatsappSendContext } from '../domain/ports/whatsapp-repository.port';
import {
  MONTHLY_CAP_REASON,
  UNCONFIRMED_SEND_REASON,
  UNKNOWN_OUTCOME_REASON,
} from '../domain/whatsapp-failure';
import type { NoticeResponsible } from '../../patients/domain/communication/notice-recipient';
import { FakeMessagingProvider } from '../infrastructure/fake-messaging.provider';
import { WhatsappCipher } from '../infrastructure/whatsapp-cipher';
import type { WhatsappConfig } from '../infrastructure/whatsapp-config';
import { InMemoryWhatsappRepository } from './__fixtures__/in-memory-whatsapp.repository';
import {
  SENDING_LEASE_MS,
  SendWhatsappReminder,
} from './send-whatsapp-reminder';

const HOUR = 3_600_000;
const TENANT = '11111111-1111-4111-8111-111111111111';
const APPOINTMENT = '22222222-2222-4222-8222-222222222222';
const LOCATION = '33333333-3333-4333-8333-333333333333';
const START = new Date('2026-12-17T14:00:00.000Z');

describe('envío del recordatorio por WhatsApp (DX-126)', () => {
  let repo: InMemoryWhatsappRepository;
  let provider: FakeMessagingProvider;
  let cipher: WhatsappCipher;
  let now: Date;
  let links: number;
  let useCase: SendWhatsappReminder;
  const tenantContext = new TenantContextService();
  const config: WhatsappConfig = {
    transport: 'console',
    fileDir: null,
    graphBaseUrl: 'https://graph.example',
    platformUtilityRateUsd: 0.008,
    maxAttempts: 3,
    requestTimeoutMs: 1000,
  };

  function context(
    over: Partial<WhatsappSendContext> = {},
  ): WhatsappSendContext {
    return {
      appointment: {
        id: APPOINTMENT,
        status: 'SCHEDULED',
        start: START,
        deleted: false,
        locationId: LOCATION,
      },
      patientFirstName: 'Ana',
      notice: {
        patient: {
          firstName: 'Ana',
          birthDate: new Date('1990-05-10'),
          emergencyContactName: null,
        },
        responsibles: [],
        majorityAge: 18,
        majorityReview: null,
      },
      contact: {
        contactChannel: 'WHATSAPP',
        whatsappOptInAt: new Date('2026-01-01T00:00:00Z'),
        reminderOptOutAt: null,
        mobileE164: '+584141234567',
      },
      location: {
        name: 'Sede Altamira',
        timeZone: 'America/Caracas',
        locale: 'es-VE',
        hourCycle: 'h12',
      },
      settings: {
        whatsappEnabled: true,
        whatsappLeadHours: [48, 2],
        whatsappMonthlyCap: null,
      },
      channel: {
        phoneNumberId: '106540352242922',
        businessAccountId: null,
        displayPhone: null,
        accessTokenEnc: cipher.encryptSecret(
          'EAAG-token-de-prueba-123456',
          TENANT,
          'accessToken',
        ),
        appSecretEnc: cipher.encryptSecret('0'.repeat(32), TENANT, 'appSecret'),
        verifyTokenEnc: cipher.encryptSecret(
          'verify-token-de-prueba',
          TENANT,
          'verifyToken',
        ),
        accessTokenLast4: '3456',
        templateName: 'recordatorio_cita',
        templateLanguage: null,
        utilityRateUsd: null,
        updatedAt: new Date(),
      },
      ...over,
    };
  }

  const payload = (leadHours = 48) => ({
    appointmentId: APPOINTMENT,
    leadHours,
    start: START.toISOString(),
  });

  const job = (attempt: number, maxAttempts = 3): JobContext => ({
    jobId: 'j1',
    attempt,
    maxAttempts,
    tenantId: TENANT,
    signal: new AbortController().signal,
  });

  const run = (p = payload(), ctx?: JobContext) =>
    tenantContext.run(TENANT, () => useCase.handle(p, ctx));

  beforeEach(() => {
    repo = new InMemoryWhatsappRepository();
    provider = new FakeMessagingProvider('console');
    cipher = new WhatsappCipher(randomBytes(32));
    now = new Date(START.getTime() - 48 * HOUR);
    repo.now = now;
    repo.context = context();
    links = 0;
    const createLink = {
      execute: () => {
        links += 1;
        return Promise.resolve({ token: `token-${links}` });
      },
    } as unknown as CreateConfirmationLinkUseCase;
    const confirmations = {
      findByTokenHash: () =>
        Promise.resolve({ confirmation: { id: `confirmation-${links}` } }),
    } as unknown as AppointmentConfirmationRepository;
    const clock = { now: () => now };
    useCase = new SendWhatsappReminder(
      repo,
      provider,
      cipher,
      config,
      createLink,
      confirmations,
      tenantContext,
      clock,
    );
  });

  it('envía la plantilla, guarda el wamid, el enlace y el coste, y borra el payload', async () => {
    await run();
    expect(provider.sent).toHaveLength(1);
    expect(provider.sent[0].message).toMatchObject({
      to: '+584141234567',
      templateName: 'recordatorio_cita',
      languageCode: 'es',
      bodyParams: [
        'Ana',
        'jueves 17 de diciembre',
        expect.stringMatching(/^10:00/),
        'Sede Altamira',
      ],
      quickReplies: ['CONFIRM', 'CANCEL', 'CALL_ME'],
    });
    expect(repo.outbound).toHaveLength(1);
    expect(repo.outbound[0]).toMatchObject({
      status: 'SENT',
      providerMessageId: provider.sent[0].providerMessageId,
      confirmationId: 'confirmation-1',
      payload: null,
      attempts: 1,
    });
  });

  it('idempotente: correr el trabajo dos veces envía UNA vez', async () => {
    await run();
    await run();
    expect(provider.sent).toHaveLength(1);
    expect(repo.outbound).toHaveLength(1);
    expect(links).toBe(1);
  });

  it('cancelada o reprogramada antes de la hora: no envía nada', async () => {
    repo.context = context({
      appointment: { ...context().appointment, status: 'CANCELLED' },
    });
    await run();
    repo.context = context({
      appointment: {
        ...context().appointment,
        start: new Date(START.getTime() + HOUR),
      },
    });
    await run();
    expect(provider.sent).toHaveLength(0);
    expect(repo.outbound).toHaveLength(0);
  });

  it('un pendiente de un intento caído no sale si la cita se canceló entretanto', async () => {
    provider.failNext(
      new MessagingProviderError(
        '131000',
        'WhatsApp tuvo un error interno; se reintentará.',
        false,
      ),
    );
    await expect(run(payload(), job(1))).rejects.toThrow(
      MessagingProviderError,
    );
    expect(repo.outbound[0].status).toBe('PENDING');
    repo.context = context({
      appointment: { ...context().appointment, status: 'CANCELLED' },
    });
    await run(payload(), job(2));
    expect(provider.sent).toHaveLength(0);
    expect(repo.outbound[0]).toMatchObject({
      status: 'CANCELLED',
      payload: null,
      lastError: 'No se envió: la cita se canceló.',
    });
  });

  it('tope mensual: con la sede llena no envía y lo deja anotado', async () => {
    repo.context = context({
      settings: {
        whatsappEnabled: true,
        whatsappLeadHours: [48, 2],
        whatsappMonthlyCap: 1,
      },
    });
    await run(payload(48));
    expect(provider.sent).toHaveLength(1);
    await run(payload(2));
    expect(provider.sent).toHaveLength(1);
    expect(repo.outbound[1]).toMatchObject({
      leadHours: 2,
      status: 'CANCELLED',
      lastError: MONTHLY_CAP_REASON,
    });
  });

  it('fallo transitorio: reintenta y en el último intento queda FAILED con el motivo en español', async () => {
    provider.failNext(
      new MessagingProviderError(
        '130429',
        'Meta limitó los envíos por volumen; se reintentará.',
        false,
      ),
      3,
    );
    await expect(run(payload(), job(1))).rejects.toThrow(
      MessagingProviderError,
    );
    await expect(run(payload(), job(2))).rejects.toThrow(
      MessagingProviderError,
    );
    expect(repo.outbound[0]).toMatchObject({ status: 'PENDING', attempts: 2 });
    await run(payload(), job(3));
    expect(repo.outbound[0]).toMatchObject({
      status: 'FAILED',
      attempts: 3,
      payload: null,
      lastError: 'Meta limitó los envíos por volumen.',
    });
    expect(provider.sent).toHaveLength(0);
  });

  it('fallo permanente: FAILED a la primera, sin gastar más intentos', async () => {
    provider.failNext(
      new MessagingProviderError(
        '131026',
        'El número del paciente no tiene WhatsApp o no puede recibir el mensaje.',
        true,
      ),
    );
    await run(payload(), job(1));
    expect(repo.outbound[0]).toMatchObject({
      status: 'FAILED',
      attempts: 1,
      lastError:
        'El número del paciente no tiene WhatsApp o no puede recibir el mensaje.',
    });
  });

  it('el payload va cifrado con la clínica y el id: otro id no lo abre', async () => {
    provider.failNext(
      new MessagingProviderError('131000', 'x; se reintentará.', false),
    );
    await expect(run(payload(), job(1))).rejects.toThrow();
    const row = repo.outbound[0];
    expect(row.payload).not.toBeNull();
    expect(row.payload!.toString('utf8')).not.toContain('584141234567');
    expect(cipher.decryptPayload(row.payload!, TENANT, row.id)).toMatchObject({
      to: '+584141234567',
    });
    expect(() =>
      cipher.decryptPayload(row.payload!, TENANT, APPOINTMENT),
    ).toThrow();
  });

  it('payload manipulado (id inválido): lanza sin tocar nada', async () => {
    await expect(
      run({
        appointmentId: 'no-uuid',
        leadHours: 48,
        start: START.toISOString(),
      }),
    ).rejects.toThrow('payload inválido');
    expect(repo.outbound).toHaveLength(0);
  });

  describe('DX-126-bis · candado de envío por fila', () => {
    /** Un proveedor que tarda: los dos workers se solapan de verdad. */
    function slowProvider(ms: number) {
      const original = provider.sendTemplate.bind(provider);
      provider.sendTemplate = async (...args) => {
        await new Promise((r) => setTimeout(r, ms));
        return original(...args);
      };
    }

    it('dos workers con el mismo recordatorio a la vez: UN solo envío', async () => {
      slowProvider(20);
      await Promise.all([run(payload(), job(1)), run(payload(), job(1))]);
      expect(provider.sent).toHaveLength(1);
      expect(repo.outbound).toHaveLength(1);
      expect(repo.outbound[0]).toMatchObject({
        status: 'SENT',
        sendingUntil: null,
        payload: null,
      });
    });

    it('lleva el id de la fila como dato opaco para el webhook', async () => {
      await run();
      expect(provider.sent[0].message.callbackData).toBe(repo.outbound[0].id);
    });

    it('worker muerto a mitad (fila SENDING): otro intento NO reenvía; al vencer, «envío sin confirmar»', async () => {
      // Un primer intento reclama y gana el candado, y «muere» sin terminar.
      provider.failNext(
        new MessagingProviderError('X', 'x; se reintentará.', false),
      );
      await expect(run(payload(), job(1))).rejects.toThrow();
      const row = repo.outbound[0];
      await repo.beginSend(row.id, new Date(now.getTime() + SENDING_LEASE_MS));
      expect(row.status).toBe('SENDING');

      await run(payload(), job(2));
      expect(provider.sent).toHaveLength(0);
      expect(row.status).toBe('SENDING');

      now = new Date(now.getTime() + SENDING_LEASE_MS + 1);
      await run(payload(), job(3));
      expect(provider.sent).toHaveLength(0);
      expect(row).toMatchObject({
        status: 'FAILED',
        payload: null,
        sendingUntil: null,
        lastError: UNCONFIRMED_SEND_REASON,
      });
    });

    it('resultado desconocido del proveedor: no reintenta ni lanza; queda SENDING', async () => {
      provider.failNext(
        new MessagingProviderError(
          'TIMEOUT',
          UNKNOWN_OUTCOME_REASON,
          false,
          'UNKNOWN',
        ),
      );
      await expect(run(payload(), job(1))).resolves.toBeUndefined();
      expect(repo.outbound[0].status).toBe('SENDING');
      await run(payload(), job(2));
      expect(provider.sent).toHaveLength(0);
    });

    it('rechazo transitorio (no salió): la fila vuelve a PENDING y la cola reintenta', async () => {
      provider.failNext(
        new MessagingProviderError(
          '130429',
          'Meta limitó los envíos por volumen; se reintentará.',
          false,
        ),
      );
      await expect(run(payload(), job(1))).rejects.toThrow(
        MessagingProviderError,
      );
      expect(repo.outbound[0]).toMatchObject({
        status: 'PENDING',
        sendingUntil: null,
      });
      await run(payload(), job(2));
      expect(provider.sent).toHaveLength(1);
      expect(repo.outbound[0].status).toBe('SENT');
    });
  });

  describe('DX-126-ter · los «no enviados» quedan con su motivo', () => {
    it('sin consentimiento: fila CANCELLED sin teléfono, una sola aunque corra dos veces', async () => {
      repo.context = context({
        contact: { ...context().contact, whatsappOptInAt: null },
      });
      await run();
      await run();
      expect(provider.sent).toHaveLength(0);
      expect(repo.outbound).toHaveLength(1);
      expect(repo.outbound[0]).toMatchObject({
        status: 'CANCELLED',
        recipientKind: 'PATIENT',
        recipientHash: null,
        payload: null,
        lastError: 'No se envió: el paciente no aceptó recibir WhatsApp.',
      });
    });

    it('sin móvil válido (un fijo): fila CANCELLED con el motivo', async () => {
      repo.context = context({
        contact: { ...context().contact, mobileE164: null },
      });
      await run();
      expect(provider.sent).toHaveLength(0);
      expect(repo.outbound[0]).toMatchObject({
        status: 'CANCELLED',
        lastError: 'No se envió: el paciente no tiene un móvil válido.',
      });
    });

    it('la baja o el canal distinto no dejan fila: es decisión del paciente', async () => {
      repo.context = context({
        contact: { ...context().contact, reminderOptOutAt: new Date() },
      });
      await run();
      repo.context = context({
        contact: { ...context().contact, contactChannel: 'EMAIL' },
      });
      await run();
      expect(provider.sent).toHaveLength(0);
      expect(repo.outbound).toHaveLength(0);
    });
  });

  describe('DX-126-bis · responsable del menor', () => {
    const MOM = '+584249876543';
    const responsible = (
      over: Partial<NoticeResponsible> = {},
    ): NoticeResponsible => ({
      id: 'r-1',
      name: 'María González',
      email: null,
      mobileE164: MOM,
      isPayer: true,
      receivesNotices: true,
      optedOut: false,
      createdAt: new Date('2020-01-01T00:00:00Z'),
      ...over,
    });
    const minor = (responsibles: NoticeResponsible[]) =>
      context({
        notice: {
          patient: {
            firstName: 'Sofía',
            birthDate: new Date('2016-03-01'),
            emergencyContactName: null,
          },
          responsibles,
          majorityAge: 18,
          majorityReview: null,
        },
      });

    it('un menor con responsable de avisos: va al móvil del responsable', async () => {
      repo.context = minor([responsible()]);
      await run();
      expect(provider.sent).toHaveLength(1);
      expect(provider.sent[0].message.to).toBe(MOM);
      expect(repo.outbound[0]).toMatchObject({
        status: 'SENT',
        recipientKind: 'RESPONSIBLE',
        recipientHash: cipher.hashPhone(MOM, TENANT),
      });
    });

    it('el responsable sin móvil válido: no sale y queda el motivo', async () => {
      repo.context = minor([responsible({ mobileE164: null })]);
      await run();
      await run();
      expect(provider.sent).toHaveLength(0);
      expect(repo.outbound).toHaveLength(1);
      expect(repo.outbound[0]).toMatchObject({
        status: 'CANCELLED',
        recipientKind: 'RESPONSIBLE',
        recipientHash: null,
        lastError:
          'No se envió: el responsable que recibe los avisos del paciente no tiene un móvil válido.',
      });
    });

    it('la baja del responsable (paciente dado de baja) lo saca, como en el email: sin móvil del menor, no sale', async () => {
      repo.context = {
        ...minor([responsible({ optedOut: true })]),
        contact: { ...context().contact, mobileE164: null },
      };
      await run();
      expect(provider.sent).toHaveLength(0);
      // DX-126-ter: queda «no enviado» con el motivo (cifra del panel).
      expect(repo.outbound).toHaveLength(1);
      expect(repo.outbound[0]).toMatchObject({
        status: 'CANCELLED',
        recipientKind: 'PATIENT',
        recipientHash: null,
        lastError: 'No se envió: el paciente no tiene un móvil válido.',
      });
    });

    it('el canal y el consentimiento que cuentan son los del paciente', async () => {
      repo.context = {
        ...minor([responsible()]),
        contact: { ...context().contact, whatsappOptInAt: null },
      };
      await run();
      expect(provider.sent).toHaveLength(0);
      expect(repo.outbound).toHaveLength(1);
      expect(repo.outbound[0]).toMatchObject({
        status: 'CANCELLED',
        recipientKind: 'RESPONSIBLE',
        lastError: 'No se envió: el paciente no aceptó recibir WhatsApp.',
      });
    });

    it('un adulto con móvil propio lo recibe él aunque tenga responsable', async () => {
      repo.context = context({
        notice: { ...context().notice, responsibles: [responsible()] },
      });
      await run();
      expect(provider.sent[0].message.to).toBe('+584141234567');
      expect(repo.outbound[0].recipientKind).toBe('PATIENT');
    });

    it('un adulto sin móvil válido con responsable: al del responsable', async () => {
      repo.context = context({
        notice: { ...context().notice, responsibles: [responsible()] },
        contact: { ...context().contact, mobileE164: null },
      });
      await run();
      expect(provider.sent[0].message.to).toBe(MOM);
    });
  });
});
