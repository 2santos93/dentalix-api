import type { AttachOutboundMessage } from '../../notifications/outbound/application/outbound-messages.service';
import type { Prisma } from '@prisma/client';
import type { ReminderSendContext } from '../domain/ports/reminder-repository.port';
import { FakeReminderRepository } from './__fixtures__/fake-reminder.repository';
import { SendAppointmentReminder } from './send-appointment-reminder';
import type { ReminderClock } from './reminder-clock';
import { regionalFormat } from '../../../shared/format/regional-format';

const HOUR = 3_600_000;
const NOW = new Date('2026-10-20T11:00:00.000Z');
const APPT = '5a1c7d2e-0000-4000-8000-000000000001';
const TENANT = '9f3a1b2c-0000-4000-8000-0000000000aa';
const START = new Date(NOW.getTime() + 2 * HOUR);
const PATIENT = '5a1c7d2e-0000-4000-8000-000000000101';

function context(over: Partial<ReminderSendContext> = {}): ReminderSendContext {
  return {
    appointment: {
      id: APPT,
      start: START,
      status: 'SCHEDULED',
      deleted: false,
    },
    majorityAge: 18,
    locationTimeZone: 'America/Caracas',
    // Ajustes explícitos de la sede: el reloj sale de aquí, nunca del país.
    locationFormat: regionalFormat({ locale: 'es-VE', hourCycle: 'h12' }),
    patientId: PATIENT,
    preferredLanguage: null,
    contact: {
      contactChannel: 'EMAIL',
      reminderOptOutAt: null,
      email: 'ana@example.com',
    },
    recipient: {
      firstName: 'Ana',
      birthDate: new Date('1990-05-01'),
      email: 'ana@example.com',
      emergencyContactName: null,
    },
    responsibles: [],
    majorityReview: null,
    settings: { enabled: true, leadHours: [48, 2], sendAnamnesis: false },
    locationId: '00000000-0000-4000-8000-0000000000aa',
    cancellationPolicy: null,
    preVisitInstructions: {},
    ...over,
  };
}

describe('SendAppointmentReminder (DX-026)', () => {
  let repo: FakeReminderRepository;
  let createLink: { execute: jest.Mock };
  let outbound: { record: jest.Mock; settle: jest.Mock };
  let email: { enqueue: jest.Mock };
  let links: { forTenant: jest.Mock };
  let optOutLinks: { issue: jest.Mock };
  let handler: SendAppointmentReminder;
  const payload = {
    appointmentId: APPT,
    leadHours: 2,
    start: START.toISOString(),
  };

  beforeEach(() => {
    repo = new FakeReminderRepository();
    createLink = {
      execute: jest.fn().mockResolvedValue({
        token: 'tok_123',
        appointment: {
          patientFirstName: 'Ana',
          start: START,
          end: new Date(START.getTime() + HOUR),
          providerName: 'Dra. Gómez',
          locationName: 'Sede Norte',
          locationAddress: 'Av. Francisco de Miranda 93',
        },
      }),
    };
    outbound = {
      record: jest.fn(
        async (_input: unknown, attach?: AttachOutboundMessage) => {
          await attach?.('out-1', {} as Prisma.TransactionClient);
          return { id: 'out-1' };
        },
      ),
      settle: jest.fn().mockResolvedValue(true),
    };
    email = {
      enqueue: jest.fn((input: { referenceId: string }) => {
        repo.queuedEmails.add(input.referenceId);
        return Promise.resolve({ id: 'mail-1' });
      }),
    };
    // SEC-033: el host de plataforma de la clínica, sin petición.
    links = {
      forTenant: jest.fn().mockResolvedValue('https://demo.dentalix.app'),
    };
    // DX-128: enlace de baja propio de cada email.
    optOutLinks = { issue: jest.fn().mockResolvedValue('opt_tok') };
    const clock: ReminderClock = { now: () => NOW };
    const tenantContext = { getTenantId: () => TENANT };
    handler = new SendAppointmentReminder(
      repo,
      createLink as never,
      outbound as never,
      email as never,
      links as never,
      clock,
      tenantContext as never,
      optOutLinks as never,
    );
  });

  it('deja el email en el outbox con fecha en la zona de la sede, sede, profesional y enlace DX-005', async () => {
    repo.contexts.set(APPT, context());
    await handler.handle(payload);

    expect(createLink.execute).toHaveBeenCalledWith({
      appointmentId: APPT,
      automatic: true,
    });
    expect(outbound.record).toHaveBeenCalledWith(
      {
        channel: 'EMAIL',
        template: 'appointment-reminder',
        recipient: 'ana@example.com',
        recipientKind: 'PATIENT',
        appointmentId: APPT,
        language: 'es',
        languageFallbackFrom: null,
      },
      expect.any(Function),
    );
    expect(email.enqueue).toHaveBeenCalledWith({
      tenantId: TENANT,
      to: 'ana@example.com',
      template: 'appointment-reminder',
      referenceId: 'out-1',
      locale: 'es',
      vars: {
        patientName: 'Ana',
        guardianName: null,
        startsAtLabel: 'martes 20 de octubre de 2026 a las 9:00 a. m.',
        locationName: 'Sede Norte',
        locationAddress: 'Av. Francisco de Miranda 93',
        providerName: 'Dra. Gómez',
        confirmUrl: 'https://demo.dentalix.app/confirmar/tok_123',
        unsubscribeUrl: 'https://demo.dentalix.app/baja/opt_tok',
        // DX-469: «Añadir a mi calendario» por el mismo host.
        calendar: {
          icsUrl:
            'https://demo.dentalix.app/api/v1/public/appointment-confirmations/tok_123/calendar.ics',
          start: '2026-10-20T13:00:00.000Z',
          end: '2026-10-20T14:00:00.000Z',
        },
        cancellationPolicy: null,
      },
    });
    expect(optOutLinks.issue).toHaveBeenCalledWith(PATIENT);
    expect(outbound.settle).toHaveBeenCalledWith('out-1', { status: 'QUEUED' });
    expect(repo.reminders).toEqual([
      expect.objectContaining({
        status: 'SENT',
        outboundMessageId: 'out-1',
        sentAt: NOW,
      }),
    ]);
  });

  it('DX-291: lleva la política vigente de la sede ({politica_cancelacion}) y deja constancia de la versión enviada', async () => {
    repo.contexts.set(
      APPT,
      context({
        cancellationPolicy: {
          id: 'pol-v3',
          version: 3,
          noticeHours: 24,
          patientText: 'Avísanos con tiempo.',
          suggestedFee: 50000,
          currency: 'USD',
        },
      }),
    );
    await handler.handle(payload);

    const call = email.enqueue.mock.calls[0] as [
      { vars: { cancellationPolicy: unknown } },
    ];
    expect(call[0].vars.cancellationPolicy).toEqual({
      noticeHours: 24,
      text: 'Avísanos con tiempo.',
      feeLabel: expect.stringMatching(/50\.000.*USD|USD.*50\.000/) as unknown,
    });
    expect(repo.reminders[0]).toMatchObject({
      status: 'SENT',
      policyVersionId: 'pol-v3',
    });
    expect(repo.appointmentPolicyVersions.get(APPT)).toBe('pol-v3');
  });

  it('DX-291: sin política en la sede no hay bloque ni versión', async () => {
    repo.contexts.set(APPT, context());
    await handler.handle(payload);
    expect(repo.reminders[0].policyVersionId).toBeUndefined();
    expect(repo.appointmentPolicyVersions.size).toBe(0);
  });

  const mother = {
    id: 'resp-1',
    name: 'María José Pérez',
    email: 'maria@example.com',
    isPayer: true,
    receivesNotices: true,
    optedOut: false,
    createdAt: new Date('2026-10-01T12:00:00.000Z'),
  };
  const minorWithoutEmail = {
    firstName: 'Ana',
    birthDate: new Date('2016-02-01'),
    email: null,
    emergencyContactName: null,
  };

  it('DX-350: hora y cargo con el formato y el reloj de la sede de la cita', async () => {
    repo.contexts.set(
      APPT,
      context({
        locationTimeZone: 'Asia/Tokyo',
        locationFormat: regionalFormat({ locale: 'ja-JP', hourCycle: 'h23' }),
        cancellationPolicy: {
          id: 'pol-v1',
          version: 1,
          noticeHours: 24,
          patientText: 'Avísanos con tiempo.',
          suggestedFee: 3000,
          currency: 'JPY',
        },
      }),
    );
    await handler.handle(payload);

    const call = email.enqueue.mock.calls[0] as [
      {
        vars: {
          startsAtLabel: string;
          cancellationPolicy: { feeLabel: string | null };
        };
      },
    ];
    // 13:00 UTC del 20 = 22:00 del 20 en Tokio, en 24 h y en español.
    expect(call[0].vars.startsAtLabel).toBe(
      'martes 20 de octubre de 2026 a las 22:00',
    );
    expect(call[0].vars.cancellationPolicy.feeLabel).toBe('JPY\u00a03,000');
  });

  it('un menor sin email con responsable que recibe avisos: sale al email del responsable y queda «enviado al responsable» (DX-203)', async () => {
    repo.contexts.set(
      APPT,
      context({
        contact: {
          contactChannel: 'EMAIL',
          reminderOptOutAt: null,
          email: null,
        },
        recipient: minorWithoutEmail,
        responsibles: [mother],
      }),
    );
    await handler.handle(payload);
    expect(outbound.record).toHaveBeenCalledWith(
      expect.objectContaining({
        recipient: 'maria@example.com',
        recipientKind: 'RESPONSIBLE',
      }),
      expect.any(Function),
    );
    const [input] = email.enqueue.mock.calls[0] as [
      {
        to: string;
        vars: { patientName: string; guardianName: string | null };
      },
    ];
    expect(input.to).toBe('maria@example.com');
    // Saluda al responsable y nombra al paciente.
    expect(input.vars.patientName).toBe('Ana');
    expect(input.vars.guardianName).toBe('María');
    // La baja del email es la del PACIENTE de la cita.
    expect(optOutLinks.issue).toHaveBeenCalledWith(PATIENT);
    expect(repo.reminders[0]).toMatchObject({ status: 'SENT' });
  });

  it('reminder recipient uses the clinic majorityAge', async () => {
    // 17 años el 2026-10-20, con email propio y un responsable con email.
    repo.contexts.set(
      APPT,
      context({
        majorityAge: 16,
        recipient: {
          firstName: 'Ana',
          birthDate: new Date('2009-03-01'),
          email: 'ana@example.com',
          emergencyContactName: null,
        },
        responsibles: [mother],
      }),
    );
    await handler.handle(payload);
    expect(outbound.record).toHaveBeenCalledWith(
      expect.objectContaining({
        recipient: 'ana@example.com',
        recipientKind: 'PATIENT',
      }),
      expect.any(Function),
    );
  });

  it('un menor sin email cuyo responsable no recibe avisos (o se dio de baja): NO_EMAIL', async () => {
    for (const responsible of [
      { ...mother, receivesNotices: false },
      { ...mother, optedOut: true },
    ]) {
      repo.reminders.length = 0;
      repo.contexts.set(
        APPT,
        context({
          contact: {
            contactChannel: 'EMAIL',
            reminderOptOutAt: null,
            email: null,
          },
          recipient: minorWithoutEmail,
          responsibles: [responsible],
        }),
      );
      await handler.handle(payload);
      expect(repo.reminders[0]).toMatchObject({
        status: 'SKIPPED',
        skipReason: 'NO_EMAIL',
      });
    }
    expect(email.enqueue).not.toHaveBeenCalled();
  });

  it('DX-342: came of age with a responsible from childhood and without email: skipped NO_EMAIL, never the responsible', async () => {
    repo.contexts.set(
      APPT,
      context({
        contact: {
          contactChannel: 'EMAIL',
          reminderOptOutAt: null,
          email: null,
        },
        // Cumplió 18 el 2026-10-01; la madre, dada de alta en 2016.
        recipient: { ...minorWithoutEmail, birthDate: new Date('2008-10-01') },
        responsibles: [
          { ...mother, createdAt: new Date('2016-02-10T12:00:00.000Z') },
        ],
      }),
    );
    await handler.handle(payload);
    expect(repo.reminders[0]).toMatchObject({ skipReason: 'NO_EMAIL' });
    expect(email.enqueue).not.toHaveBeenCalled();
  });

  it('DX-342: reviewed KEEP_RESPONSIBLE: the reminder goes to the responsible again', async () => {
    repo.contexts.set(
      APPT,
      context({
        contact: {
          contactChannel: 'EMAIL',
          reminderOptOutAt: null,
          email: null,
        },
        recipient: { ...minorWithoutEmail, birthDate: new Date('2008-10-01') },
        responsibles: [
          { ...mother, createdAt: new Date('2016-02-10T12:00:00.000Z') },
        ],
        majorityReview: {
          decision: 'KEEP_RESPONSIBLE',
          majorityDate: '2026-10-01',
        },
      }),
    );
    await handler.handle(payload);
    const [input] = email.enqueue.mock.calls[0] as [{ to: string }];
    expect(input.to).toBe('maria@example.com');
  });

  it('la baja del propio paciente gana aunque tenga responsable (DX-128)', async () => {
    repo.contexts.set(
      APPT,
      context({
        contact: {
          contactChannel: 'EMAIL',
          reminderOptOutAt: new Date(NOW.getTime() - 60_000),
          email: null,
        },
        recipient: minorWithoutEmail,
        responsibles: [mother],
      }),
    );
    await handler.handle(payload);
    expect(repo.reminders[0]).toMatchObject({ skipReason: 'OPTED_OUT' });
    expect(email.enqueue).not.toHaveBeenCalled();
  });

  it('un menor con email y responsable sin email: va al email de la ficha saludando al responsable (DX-128)', async () => {
    repo.contexts.set(
      APPT,
      context({
        recipient: { ...minorWithoutEmail, email: 'familia@example.com' },
        contact: {
          contactChannel: 'EMAIL',
          reminderOptOutAt: null,
          email: 'familia@example.com',
        },
        responsibles: [{ ...mother, email: null }],
      }),
    );
    await handler.handle(payload);
    const [input] = email.enqueue.mock.calls[0] as [
      { to: string; vars: { guardianName: string | null } },
    ];
    expect(input.to).toBe('familia@example.com');
    expect(input.vars.guardianName).toBe('María');
    expect(outbound.record).toHaveBeenCalledWith(
      expect.objectContaining({ recipientKind: 'PATIENT' }),
      expect.any(Function),
    );
  });

  it('arma el enlace con el host de plataforma de la clínica del trabajo (SEC-033)', async () => {
    repo.contexts.set(APPT, context());
    await handler.handle(payload);
    expect(links.forTenant).toHaveBeenCalledWith(TENANT);
  });

  it('sin host seguro para la clínica, el email sale sin enlaces', async () => {
    repo.contexts.set(APPT, context());
    links.forTenant.mockResolvedValue(null);
    await handler.handle(payload);
    const [input] = email.enqueue.mock.calls[0] as [
      { vars: { confirmUrl: string | null; unsubscribeUrl: string | null } },
    ];
    expect(input.vars.confirmUrl).toBeNull();
    expect(input.vars.unsubscribeUrl).toBeNull();
    expect(optOutLinks.issue).not.toHaveBeenCalled();
  });

  it('ejecutarse dos veces no manda dos emails', async () => {
    repo.contexts.set(APPT, context());
    await handler.handle(payload);
    await handler.handle(payload);
    expect(email.enqueue).toHaveBeenCalledTimes(1);
    expect(repo.reminders).toHaveLength(1);
  });

  it('un reintento tras caerse a mitad no vuelve a encolar si el email ya salió al outbox', async () => {
    repo.contexts.set(APPT, context());
    const claim = await repo.claim(APPT, 2, START);
    await repo.attachOutbound(claim.id, 'out-0');
    repo.queuedEmails.add('out-0');

    await handler.handle(payload);
    expect(email.enqueue).not.toHaveBeenCalled();
    expect(outbound.settle).toHaveBeenCalledWith('out-0', { status: 'QUEUED' });
    expect(repo.reminders[0]).toMatchObject({ status: 'SENT' });
  });

  describe('DX-272 · reserva perdida y clave estable', () => {
    const jobContext = (signal: AbortSignal, attempt = 1) => ({
      jobId: 'job-1',
      attempt,
      maxAttempts: 5,
      tenantId: TENANT,
      signal,
    });

    it('con la señal ya abortada no reclama, ni emite enlace, ni encola, ni marca FAILED en el último intento', async () => {
      repo.contexts.set(APPT, context());
      const lease = new AbortController();
      lease.abort();
      await expect(
        handler.handle(payload, jobContext(lease.signal, 5)),
      ).rejects.toThrow('Intento abortado');
      expect(repo.reminders).toHaveLength(0);
      expect(createLink.execute).not.toHaveBeenCalled();
      expect(outbound.record).not.toHaveBeenCalled();
      expect(email.enqueue).not.toHaveBeenCalled();
    });

    it('si la reserva se pierde mientras se prepara el email, no lo encola', async () => {
      repo.contexts.set(APPT, context());
      const lease = new AbortController();
      optOutLinks.issue.mockImplementation(() => {
        lease.abort();
        return Promise.resolve('opt_tok');
      });
      await expect(
        handler.handle(payload, jobContext(lease.signal)),
      ).rejects.toThrow('Intento abortado');
      expect(email.enqueue).not.toHaveBeenCalled();
      // El recordatorio queda SENDING: el worker que retoma lo termina.
      expect(repo.reminders[0]).toMatchObject({ status: 'SENDING' });
    });

    it('la clave del email es el mensaje saliente de la ventana: la misma ventana la repite, otra hora de inicio usa otra', async () => {
      let n = 0;
      outbound.record.mockImplementation(
        async (_input: unknown, attach?: AttachOutboundMessage) => {
          const id = `out-${++n}`;
          await attach?.(id, {} as Prisma.TransactionClient);
          return { id };
        },
      );
      repo.contexts.set(APPT, context());
      await handler.handle(payload);
      await handler.handle(payload);
      const moved = new Date(START.getTime() + 24 * HOUR);
      repo.contexts.set(
        APPT,
        context({
          appointment: {
            id: APPT,
            start: moved,
            status: 'SCHEDULED',
            deleted: false,
          },
        }),
      );
      await handler.handle({ ...payload, start: moved.toISOString() });
      expect(
        email.enqueue.mock.calls.map(
          ([input]: [{ referenceId: string }]) => input.referenceId,
        ),
      ).toEqual(['out-1', 'out-2']);
    });
  });

  it.each([1, 5])(
    'DX-160: intento %i fallido conserva SENDING hasta agotar los cinco',
    async (attempt) => {
      repo.contexts.set(APPT, context());
      const error = Object.assign(new Error('private ana@example.com'), {
        code: 'ECONNRESET',
      });
      email.enqueue.mockRejectedValueOnce(error);
      await expect(
        handler.handle(payload, {
          jobId: 'job-1',
          attempt,
          maxAttempts: 5,
          tenantId: TENANT,
          signal: new AbortController().signal,
        }),
      ).rejects.toBe(error);
      expect(repo.reminders[0]).toMatchObject(
        attempt === 5
          ? {
              status: 'FAILED',
              failureReason: 'Error ECONNRESET',
              outboundMessageId: 'out-1',
            }
          : { status: 'SENDING' },
      );
    },
  );

  it('DX-160 fix I2: último fallo anterior al claim registra FAILED sin destinatario', async () => {
    repo.contexts.set(APPT, context());
    const error = Object.assign(new Error('private ana@example.com'), {
      code: 'ECONNRESET',
    });
    jest.spyOn(repo, 'loadSendContext').mockRejectedValueOnce(error);
    await expect(
      handler.handle(payload, {
        jobId: 'job-1',
        attempt: 5,
        maxAttempts: 5,
        tenantId: TENANT,
        signal: new AbortController().signal,
      }),
    ).rejects.toBe(error);
    expect(repo.reminders).toEqual([
      expect.objectContaining({
        status: 'FAILED',
        failureReason: 'Error ECONNRESET',
        outboundMessageId: null,
      }),
    ]);
    expect(outbound.record).not.toHaveBeenCalled();
  });

  it('DX-160: fallo al cerrar después del outbox se recupera SENT en el último intento', async () => {
    repo.contexts.set(APPT, context());
    outbound.settle.mockRejectedValueOnce(new Error('transient'));
    await expect(
      handler.handle(payload, {
        jobId: 'job-1',
        attempt: 5,
        maxAttempts: 5,
        tenantId: TENANT,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow('transient');
    expect(repo.reminders[0]).toMatchObject({ status: 'SENT', sentAt: NOW });
    expect(email.enqueue).toHaveBeenCalledTimes(1);
  });

  it.each([
    [
      'sin email',
      context({
        contact: {
          contactChannel: 'EMAIL',
          reminderOptOutAt: null,
          email: null,
        },
      }),
      'NO_EMAIL',
    ],
    // DX-128: se dio de baja (o cambió de canal) después de encolarse.
    [
      'con baja',
      context({
        contact: {
          contactChannel: 'EMAIL',
          reminderOptOutAt: new Date(NOW.getTime() - 60_000),
          email: 'ana@example.com',
        },
      }),
      'OPTED_OUT',
    ],
    [
      'canal NONE',
      context({
        contact: {
          contactChannel: 'NONE',
          reminderOptOutAt: null,
          email: 'ana@example.com',
        },
      }),
      'CHANNEL_NONE',
    ],
    [
      'canal WHATSAPP',
      context({
        contact: {
          contactChannel: 'WHATSAPP',
          reminderOptOutAt: null,
          email: 'ana@example.com',
        },
      }),
      'CHANNEL_WHATSAPP',
    ],
    [
      'cancelada',
      context({
        appointment: {
          id: APPT,
          start: START,
          status: 'CANCELLED',
          deleted: false,
        },
      }),
      'CANCELLED',
    ],
    [
      'reprogramada',
      context({
        appointment: {
          id: APPT,
          start: new Date(START.getTime() + 24 * HOUR),
          status: 'SCHEDULED',
          deleted: false,
        },
      }),
      'RESCHEDULED',
    ],
    [
      'sede desactivada',
      context({
        settings: { enabled: false, leadHours: [2], sendAnamnesis: false },
      }),
      'DISABLED',
    ],
  ])(
    'omite (%s) y registra el motivo sin tocar el outbox',
    async (_, ctx, reason) => {
      repo.contexts.set(APPT, ctx);
      await handler.handle(payload);
      expect(email.enqueue).not.toHaveBeenCalled();
      expect(createLink.execute).not.toHaveBeenCalled();
      expect(optOutLinks.issue).not.toHaveBeenCalled();
      expect(repo.reminders).toEqual([
        expect.objectContaining({ status: 'SKIPPED', skipReason: reason }),
      ]);
    },
  );

  it('una cita que no es de la clínica del trabajo (o no existe) no hace nada', async () => {
    await handler.handle(payload);
    expect(createLink.execute).not.toHaveBeenCalled();
    expect(email.enqueue).not.toHaveBeenCalled();
    expect(repo.reminders).toEqual([]);
  });

  it('rechaza un payload mal formado sin leer nada', async () => {
    await expect(
      handler.handle({ appointmentId: 'x', leadHours: 2, start: 'no' }),
    ).rejects.toThrow('payload');
  });

  describe('DX-497: idioma del paciente', () => {
    it('un paciente con en recibe el email en inglés, con la fecha en el formato de la sede', async () => {
      repo.contexts.set(APPT, context({ preferredLanguage: 'en' }));
      await handler.handle(payload);
      expect(outbound.record).toHaveBeenCalledWith(
        expect.objectContaining({ language: 'en', languageFallbackFrom: null }),
        expect.any(Function),
      );
      const [[call]] = email.enqueue.mock.calls as [
        [{ locale: string; vars: { startsAtLabel: string } }],
      ];
      expect(call.locale).toBe('en');
      // DX-315: la fecha y la hora no cambian con el idioma.
      expect(call.vars.startsAtLabel).toBe(
        'martes 20 de octubre de 2026 a las 9:00 a. m.',
      );
    });

    it('un paciente con ca sin catálogo recibe el de la clínica y el registro dice ca → es', async () => {
      repo.contexts.set(APPT, context({ preferredLanguage: 'ca' }));
      await handler.handle(payload);
      expect(outbound.record).toHaveBeenCalledWith(
        expect.objectContaining({ language: 'es', languageFallbackFrom: 'ca' }),
        expect.any(Function),
      );
      expect(email.enqueue).toHaveBeenCalledWith(
        expect.objectContaining({ locale: 'es' }),
      );
    });
  });

  describe('DX-564: indicaciones previas del tipo de cita', () => {
    const vars = () =>
      (
        email.enqueue.mock.calls as [
          [{ locale: string; vars: Record<string, unknown> }],
        ]
      )[0][0].vars;

    it('van en el idioma del paciente', async () => {
      repo.contexts.set(
        APPT,
        context({
          preferredLanguage: 'en',
          preVisitInstructions: {
            es: 'Ven en ayunas.',
            en: 'Come fasting.',
          },
        }),
      );
      await handler.handle(payload);
      expect(vars().preVisitInstructions).toBe('Come fasting.');
    });

    it('paciente en inglés y texto solo en español: va el español', async () => {
      repo.contexts.set(
        APPT,
        context({
          preferredLanguage: 'en',
          preVisitInstructions: {
            es: 'Ven en ayunas.\nTrae tus radiografías.',
          },
        }),
      );
      await handler.handle(payload);
      expect(vars().preVisitInstructions).toBe(
        'Ven en ayunas.\nTrae tus radiografías.',
      );
    });

    it('un tipo sin indicaciones no añade la clave (el email no cambia)', async () => {
      repo.contexts.set(APPT, context());
      await handler.handle(payload);
      expect(vars()).not.toHaveProperty('preVisitInstructions');
    });

    it('sin texto en español ni en el idioma del paciente, nada', async () => {
      repo.contexts.set(
        APPT,
        context({
          preferredLanguage: 'pt',
          preVisitInstructions: { en: 'Come fasting.' },
        }),
      );
      await handler.handle(payload);
      expect(vars()).not.toHaveProperty('preVisitInstructions');
    });
  });

  describe('DX-563: el recordatorio único del grupo familiar', () => {
    const CHILD = '5a1c7d2e-0000-4000-8000-000000000002';
    const CHILD_PATIENT = '5a1c7d2e-0000-4000-8000-000000000102';
    const CHILD_START = new Date(START.getTime() + HOUR / 2);
    const BLOCK = '5a1c7d2e-0000-4000-8000-0000000000bb';

    const mother = (over: Partial<ReminderSendContext> = {}) =>
      context({ familyBlockId: BLOCK, ...over });
    const child = (over: Partial<ReminderSendContext> = {}) =>
      context({
        familyBlockId: BLOCK,
        appointment: {
          id: CHILD,
          start: CHILD_START,
          status: 'SCHEDULED',
          deleted: false,
        },
        patientId: CHILD_PATIENT,
        contact: {
          contactChannel: 'EMAIL',
          reminderOptOutAt: null,
          email: null,
        },
        recipient: {
          firstName: 'Luis',
          birthDate: new Date('2018-05-01'),
          email: null,
          emergencyContactName: null,
        },
        responsibles: [
          {
            id: 'resp-1',
            name: 'Ana Pérez',
            email: 'ana@example.com',
            isPayer: true,
            receivesNotices: true,
            optedOut: false,
            createdAt: new Date('2024-01-01'),
            patientId: PATIENT,
          },
        ],
        ...over,
      });
    const childPayload = {
      appointmentId: CHILD,
      leadHours: 2,
      start: CHILD_START.toISOString(),
    };

    beforeEach(() => {
      createLink.execute.mockImplementation(
        ({ appointmentId }: { appointmentId: string }) => {
          const ctx = repo.contexts.get(appointmentId)!;
          return Promise.resolve({
            token: `tok_${ctx.recipient.firstName}`,
            appointment: {
              patientFirstName: ctx.recipient.firstName,
              start: ctx.appointment.start,
              end: new Date(ctx.appointment.start.getTime() + HOUR / 2),
              providerName: 'Dra. Gómez',
              locationName: 'Sede Norte',
              locationAddress: null,
            },
          });
        },
      );
    });

    it('la responsable recibe uno solo con los horarios de todos; el trabajo del otro ya no envía', async () => {
      repo.contexts.set(APPT, mother());
      repo.contexts.set(CHILD, child());
      await handler.handle(childPayload);
      await handler.handle(payload);

      expect(email.enqueue).toHaveBeenCalledTimes(1);
      const [sent] = email.enqueue.mock.calls[0] as [
        {
          to: string;
          vars: { guardianName: string | null; family: unknown };
        },
      ];
      expect(sent.to).toBe('ana@example.com');
      expect(sent.vars.guardianName).toBe('Ana');
      expect(sent.vars.family).toEqual([
        {
          firstName: 'Ana',
          startsAtLabel: 'martes 20 de octubre de 2026 a las 9:00 a. m.',
          providerName: 'Dra. Gómez',
          confirmUrl: 'https://demo.dentalix.app/confirmar/tok_Ana',
          unsubscribeUrl: 'https://demo.dentalix.app/baja/opt_tok',
          anamnesisUrl: null,
        },
        {
          firstName: 'Luis',
          startsAtLabel: 'martes 20 de octubre de 2026 a las 9:30 a. m.',
          providerName: 'Dra. Gómez',
          confirmUrl: 'https://demo.dentalix.app/confirmar/tok_Luis',
          unsubscribeUrl: 'https://demo.dentalix.app/baja/opt_tok',
          anamnesisUrl: null,
        },
      ]);
      expect(outbound.record).toHaveBeenCalledTimes(1);
      expect(
        repo.reminders.map((r) => [
          r.appointmentId,
          r.status,
          r.outboundMessageId,
        ]),
      ).toEqual(
        expect.arrayContaining([
          [APPT, 'SENT', 'out-1'],
          [CHILD, 'SENT', 'out-1'],
        ]),
      );
    });

    describe('una cita con indicaciones previas (DX-564) sale sola, con su texto', () => {
      const SISTER = '5a1c7d2e-0000-4000-8000-000000000003';
      const SISTER_START = new Date(START.getTime() + HOUR);
      const FASTING = { preVisitInstructions: { es: 'Ven en ayunas.' } };
      const sister = () =>
        child({
          appointment: {
            id: SISTER,
            start: SISTER_START,
            status: 'SCHEDULED',
            deleted: false,
          },
          patientId: '5a1c7d2e-0000-4000-8000-000000000103',
          recipient: {
            firstName: 'Marta',
            birthDate: new Date('2016-05-01'),
            email: null,
            emergencyContactName: null,
          },
        });
      const sisterPayload = {
        appointmentId: SISTER,
        leadHours: 2,
        start: SISTER_START.toISOString(),
      };
      /** Cada email: los nombres del grupo (o el de la cita sola) y su texto. */
      const sent = () =>
        email.enqueue.mock.calls.map((c) => {
          const [{ referenceId, vars }] = c as [
            {
              referenceId: string;
              vars: {
                patientName: string;
                family?: { firstName: string }[];
                preVisitInstructions?: string;
              };
            },
          ];
          return {
            referenceId,
            names: vars.family?.map((m) => m.firstName) ?? vars.patientName,
            instructions: vars.preVisitInstructions ?? null,
          };
        });

      beforeEach(() => {
        let n = 0;
        outbound.record.mockImplementation(
          async (_input: unknown, attach?: AttachOutboundMessage) => {
            const id = `out-${++n}`;
            await attach?.(id, {} as Prisma.TransactionClient);
            return { id };
          },
        );
      });

      it('la propia: no se agrupa y las otras dos van juntas', async () => {
        repo.contexts.set(APPT, mother(FASTING));
        repo.contexts.set(CHILD, child());
        repo.contexts.set(SISTER, sister());
        await handler.handle(payload);
        await handler.handle(childPayload);
        await handler.handle(sisterPayload);
        expect(sent()).toEqual([
          {
            referenceId: 'out-1',
            names: 'Ana',
            instructions: 'Ven en ayunas.',
          },
          {
            referenceId: 'out-2',
            names: ['Luis', 'Marta'],
            instructions: null,
          },
        ]);
      });

      it('una hermana entre tres: las otras dos se agrupan y ella sale sola', async () => {
        repo.contexts.set(APPT, mother());
        repo.contexts.set(CHILD, child(FASTING));
        repo.contexts.set(SISTER, sister());
        await handler.handle(payload);
        await handler.handle(childPayload);
        await handler.handle(sisterPayload);
        expect(sent()).toEqual([
          { referenceId: 'out-1', names: ['Ana', 'Marta'], instructions: null },
          {
            referenceId: 'out-2',
            names: 'Luis',
            instructions: 'Ven en ayunas.',
          },
        ]);
      });

      it('si solo queda una cita, cada una sale con su recordatorio de siempre', async () => {
        repo.contexts.set(APPT, mother());
        repo.contexts.set(CHILD, child(FASTING));
        await handler.handle(payload);
        await handler.handle(childPayload);
        expect(sent()).toEqual([
          { referenceId: 'out-1', names: 'Ana', instructions: null },
          {
            referenceId: 'out-2',
            names: 'Luis',
            instructions: 'Ven en ayunas.',
          },
        ]);
      });

      it('indicaciones que no llegarían a ese paciente (otro idioma) no la sacan del grupo', async () => {
        repo.contexts.set(APPT, mother());
        repo.contexts.set(
          CHILD,
          child({ preVisitInstructions: { en: 'Come fasting.' } }),
        );
        await handler.handle(payload);
        expect(sent()).toEqual([
          { referenceId: 'out-1', names: ['Ana', 'Luis'], instructions: null },
        ]);
      });

      it('al retomar un intento caído, la que ahora las tiene suelta el mensaje y se envía aparte', async () => {
        repo.contexts.set(APPT, mother());
        repo.contexts.set(CHILD, child());
        repo.contexts.set(SISTER, sister());
        email.enqueue.mockRejectedValueOnce(new Error('caída'));
        await expect(handler.handle(payload)).rejects.toThrow('caída');
        email.enqueue.mockClear();
        repo.contexts.set(CHILD, child(FASTING));
        await handler.handle(payload);
        await handler.handle(childPayload);
        await handler.handle(sisterPayload);
        expect(sent()).toEqual([
          { referenceId: 'out-1', names: ['Ana', 'Marta'], instructions: null },
          {
            referenceId: 'out-2',
            names: 'Luis',
            instructions: 'Ven en ayunas.',
          },
        ]);
        expect(
          Object.fromEntries(
            repo.reminders.map((r) => [
              r.appointmentId,
              [r.status, r.outboundMessageId],
            ]),
          ),
        ).toEqual({
          [APPT]: ['SENT', 'out-1'],
          [CHILD]: ['SENT', 'out-2'],
          [SISTER]: ['SENT', 'out-1'],
        });
      });

      it('al retomar, si la propia es la que ahora las tiene, suelta a las demás', async () => {
        repo.contexts.set(APPT, mother());
        repo.contexts.set(CHILD, child());
        repo.contexts.set(SISTER, sister());
        email.enqueue.mockRejectedValueOnce(new Error('caída'));
        await expect(handler.handle(payload)).rejects.toThrow('caída');
        email.enqueue.mockClear();
        repo.contexts.set(APPT, mother(FASTING));
        await handler.handle(payload);
        await handler.handle(childPayload);
        await handler.handle(sisterPayload);
        expect(sent()).toEqual([
          {
            referenceId: 'out-1',
            names: 'Ana',
            instructions: 'Ven en ayunas.',
          },
          {
            referenceId: 'out-2',
            names: ['Luis', 'Marta'],
            instructions: null,
          },
        ]);
      });
    });

    it('una cita cancelada del bloque no sale y el otro recibe su recordatorio de siempre', async () => {
      repo.contexts.set(APPT, mother());
      repo.contexts.set(
        CHILD,
        child({
          appointment: {
            id: CHILD,
            start: CHILD_START,
            status: 'CANCELLED',
            deleted: false,
          },
        }),
      );
      await handler.handle(payload);
      const sent = (email.enqueue.mock.calls[0] as [{ vars: object }])[0];
      expect(sent.vars).not.toHaveProperty('family');
      expect(repo.reminders).toHaveLength(1);
    });

    it('un adulto con email propio recibe el suyo', async () => {
      repo.contexts.set(APPT, mother());
      repo.contexts.set(
        CHILD,
        child({
          contact: {
            contactChannel: 'EMAIL',
            reminderOptOutAt: null,
            email: 'luis@example.com',
          },
          recipient: {
            firstName: 'Luis',
            birthDate: new Date('2000-05-01'),
            email: 'luis@example.com',
            emergencyContactName: null,
          },
        }),
      );
      await handler.handle(payload);
      await handler.handle(childPayload);
      expect(
        email.enqueue.mock.calls.map((c) => (c as [{ to: string }])[0].to),
      ).toEqual(['ana@example.com', 'luis@example.com']);
    });

    it('un intento caído tras asociar el mensaje lo retoma cualquiera de los dos, sin otro mensaje', async () => {
      repo.contexts.set(APPT, mother());
      repo.contexts.set(CHILD, child());
      email.enqueue.mockRejectedValueOnce(new Error('caída'));
      await expect(handler.handle(payload)).rejects.toThrow('caída');
      await handler.handle(childPayload);
      await handler.handle(payload);
      expect(outbound.record).toHaveBeenCalledTimes(1);
      expect(email.enqueue).toHaveBeenCalledTimes(2);
      expect(repo.reminders.map((r) => r.status)).toEqual(['SENT', 'SENT']);
    });

    it('al retomar, una cita que ya no va en el mensaje lo suelta y no queda como enviada', async () => {
      repo.contexts.set(APPT, mother());
      repo.contexts.set(CHILD, child());
      email.enqueue.mockRejectedValueOnce(new Error('caída'));
      await expect(handler.handle(payload)).rejects.toThrow('caída');
      repo.contexts.set(
        CHILD,
        child({
          appointment: {
            id: CHILD,
            start: CHILD_START,
            status: 'CANCELLED',
            deleted: false,
          },
        }),
      );
      await handler.handle(payload);
      await handler.handle(childPayload);
      const sent = (email.enqueue.mock.calls[1] as [{ vars: object }])[0];
      expect(sent.vars).not.toHaveProperty('family');
      expect(
        Object.fromEntries(
          repo.reminders.map((r) => [r.appointmentId, r.status]),
        ),
      ).toEqual({ [APPT]: 'SENT', [CHILD]: 'SKIPPED' });
    });
  });
});

describe('SendAppointmentReminder · anamnesis con el recordatorio (DX-290)', () => {
  const payload = {
    appointmentId: APPT,
    leadHours: 2,
    start: START.toISOString(),
  };

  function build(
    linkBase: string | null,
    anamnesisLinks: { issueFor: jest.Mock },
  ) {
    const repo = new FakeReminderRepository();
    const email = {
      enqueue: jest.fn(
        (input: { referenceId: string; vars: Record<string, unknown> }) => {
          repo.queuedEmails.add(input.referenceId);
          return Promise.resolve({ id: 'mail-1' });
        },
      ),
    };
    const handler = new SendAppointmentReminder(
      repo,
      {
        execute: jest.fn().mockResolvedValue({
          token: 'tok_123',
          appointment: {
            patientFirstName: 'Ana',
            start: START,
            end: new Date(START.getTime() + HOUR),
            providerName: 'Dra. Gómez',
            locationName: 'Sede Norte',
            locationAddress: 'Av. Francisco de Miranda 93',
          },
        }),
      } as never,
      {
        record: jest.fn().mockResolvedValue({ id: 'out-1' }),
        settle: jest.fn().mockResolvedValue(true),
      } as never,
      email as never,
      { forTenant: jest.fn().mockResolvedValue(linkBase) } as never,
      { now: () => NOW },
      { getTenantId: () => TENANT } as never,
      { issue: jest.fn().mockResolvedValue('opt_tok') } as never,
      undefined,
      anamnesisLinks as never,
    );
    return { repo, email, handler };
  }

  const withSetting = (sendAnamnesis: boolean) =>
    context({ settings: { enabled: true, leadHours: [2], sendAnamnesis } });

  it('con el ajuste y un paciente que toca, el email lleva el enlace por el host de la clínica', async () => {
    const anamnesisLinks = {
      issueFor: jest.fn().mockResolvedValue({
        issued: true,
        submissionId: 'sub-1',
        token: 'anam_tok',
        expiresAt: START,
      }),
    };
    const { repo, email, handler } = build(
      'https://demo.dentalix.app',
      anamnesisLinks,
    );
    repo.contexts.set(APPT, withSetting(true));
    await handler.handle(payload);

    expect(anamnesisLinks.issueFor).toHaveBeenCalledWith(
      {
        id: APPT,
        patientId: PATIENT,
        locationId: '00000000-0000-4000-8000-0000000000aa',
        start: START,
        timeZone: 'America/Caracas',
      },
      { kind: 'REMINDER' },
      NOW,
    );
    const vars = email.enqueue.mock.calls[0][0].vars;
    expect(vars.anamnesisUrl).toBe(
      'https://demo.dentalix.app/anamnesis/anam_tok',
    );
  });

  it('si no toca (vigente, por revisar…), el email sale sin la clave', async () => {
    const anamnesisLinks = {
      issueFor: jest
        .fn()
        .mockResolvedValue({ issued: false, reason: 'CURRENT' }),
    };
    const { repo, email, handler } = build(
      'https://demo.dentalix.app',
      anamnesisLinks,
    );
    repo.contexts.set(APPT, withSetting(true));
    await handler.handle(payload);
    expect(email.enqueue.mock.calls[0][0].vars).not.toHaveProperty(
      'anamnesisUrl',
    );
  });

  it('si ya tiene un enlace vivo, no se emite otro: el email solo lo recuerda', async () => {
    const anamnesisLinks = {
      issueFor: jest
        .fn()
        .mockResolvedValue({ issued: false, reason: 'LIVE_LINK' }),
    };
    const { repo, email, handler } = build(
      'https://demo.dentalix.app',
      anamnesisLinks,
    );
    repo.contexts.set(APPT, withSetting(true));
    await handler.handle(payload);
    const vars = email.enqueue.mock.calls[0][0].vars;
    expect(vars).not.toHaveProperty('anamnesisUrl');
    expect(vars.anamnesisPending).toBe(true);
  });

  it('con el ajuste apagado no se emite nada', async () => {
    const anamnesisLinks = { issueFor: jest.fn() };
    const { repo, email, handler } = build(
      'https://demo.dentalix.app',
      anamnesisLinks,
    );
    repo.contexts.set(APPT, withSetting(false));
    await handler.handle(payload);
    expect(anamnesisLinks.issueFor).not.toHaveBeenCalled();
    expect(email.enqueue).toHaveBeenCalledTimes(1);
  });

  it('sin host seguro de la clínica no hay enlaces: tampoco el de anamnesis', async () => {
    const anamnesisLinks = { issueFor: jest.fn() };
    const { repo, handler } = build(null, anamnesisLinks);
    repo.contexts.set(APPT, withSetting(true));
    await handler.handle(payload);
    expect(anamnesisLinks.issueFor).not.toHaveBeenCalled();
  });
});
