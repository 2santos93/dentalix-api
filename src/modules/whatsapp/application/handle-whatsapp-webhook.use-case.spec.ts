import { randomBytes } from 'node:crypto';
import { TenantContextService } from '../../../shared/tenancy/tenant-context.service';
import type {
  ChannelResponseOutcome,
  RespondConfirmationByChannelUseCase,
} from '../../appointment-confirmations/application/use-cases/respond-confirmation-by-channel.use-case';
import type { OptOutByMessageUseCase } from '../../reminders/application/use-cases/reminder-opt-out.use-cases';
import { signWebhookBody } from '../domain/whatsapp-webhook-signature';
import { WhatsappCipher } from '../infrastructure/whatsapp-cipher';
import { InMemoryWhatsappRepository } from './__fixtures__/in-memory-whatsapp.repository';
import type { AnswerWhatsappAssistantUseCase } from './answer-whatsapp-assistant.use-case';
import { HandleWhatsappWebhookUseCase } from './handle-whatsapp-webhook.use-case';

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '44444444-4444-4444-8444-444444444444';
const PHONE_A = '1065403522';
const PHONE_B = '2065403522';
const SECRET_A = 'a'.repeat(32);
const SECRET_B = 'b'.repeat(32);
const REQUEST = { requestId: 'r1', ip: null, userAgent: null };

function body(phoneNumberId: string, value: Record<string, unknown>) {
  return {
    object: 'whatsapp_business_account',
    entry: [
      {
        id: 'waba',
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

const button = (
  payload: string,
  id = 'wamid.IN1',
  contextId = 'wamid.OUT',
) => ({
  messages: [
    {
      from: '584141234567',
      id,
      type: 'button',
      button: { payload, text: payload },
      context: { id: contextId },
    },
  ],
});

describe('webhook de WhatsApp (DX-126)', () => {
  let repo: InMemoryWhatsappRepository;
  let cipher: WhatsappCipher;
  let responses: {
    confirmationId: string;
    response: string;
    tenant: string | undefined;
  }[];
  let outcome: ChannelResponseOutcome;
  let optOuts: { tenantId: string; fromPhone: string; text: string }[];
  let patientOptOuts: { tenantId: string; patientId: string }[];
  let groupOptOuts: { tenantId: string; patientIds: readonly string[] }[];
  let calls: string[];
  let useCase: HandleWhatsappWebhookUseCase;
  /** DX-575: ¿lo atiende el asistente?, y lo que le llegó. */
  let assistantActive: boolean;
  let answered: { text: string; tenant: string | undefined }[];
  const tenantContext = new TenantContextService();

  function send(b: unknown, secret = SECRET_A) {
    const raw = Buffer.from(JSON.stringify(b));
    return useCase.receive(raw, signWebhookBody(raw, secret), b, REQUEST);
  }

  beforeEach(() => {
    repo = new InMemoryWhatsappRepository();
    cipher = new WhatsappCipher(randomBytes(32));
    repo.tenantsByPhone.set(PHONE_A, TENANT_A).set(PHONE_B, TENANT_B);
    repo.appSecrets
      .set(TENANT_A, cipher.encryptSecret(SECRET_A, TENANT_A, 'appSecret'))
      .set(TENANT_B, cipher.encryptSecret(SECRET_B, TENANT_B, 'appSecret'));
    repo.outbound.push({
      id: 'out-1',
      appointmentId: 'appt-A',
      locationId: 'loc',
      leadHours: 48,
      start: new Date(),
      status: 'SENT',
      payload: null,
      providerMessageId: 'wamid.OUT',
      confirmationId: 'conf-A',
      attempts: 1,
      lastError: null,
      recipientHash: cipher.hashPhone('+584141234567', TENANT_A),
      recipientKind: 'PATIENT',
      sendingUntil: null,
      createdAt: new Date(),
    });
    repo.patientOf.set('appt-A', 'patient-A');
    responses = [];
    optOuts = [];
    patientOptOuts = [];
    groupOptOuts = [];
    calls = [];
    outcome = 'OK';
    assistantActive = false;
    answered = [];
    const assistant = {
      shouldAnswer: () => Promise.resolve(assistantActive),
      answer: (_tenantId: string, _event: unknown, text: string) => {
        answered.push({ text, tenant: tenantContext.getTenantId() });
        return Promise.resolve();
      },
    } as unknown as AnswerWhatsappAssistantUseCase;
    const respond = {
      execute: (input: { confirmationId: string; response: string }) => {
        responses.push({ ...input, tenant: tenantContext.getTenantId() });
        return Promise.resolve(outcome);
      },
    } as unknown as RespondConfirmationByChannelUseCase;
    const optOut = {
      execute: (reply: {
        tenantId: string;
        fromPhone: string;
        text: string;
      }) => {
        optOuts.push(reply);
        calls.push('execute');
        return Promise.resolve({ isOptOut: true, optedOut: [] });
      },
      optOutPatients: (input: {
        tenantId: string;
        patientIds: readonly string[];
      }) => {
        if (input.patientIds.length > 0) {
          groupOptOuts.push({
            tenantId: input.tenantId,
            patientIds: input.patientIds,
          });
        }
        return Promise.resolve([...input.patientIds]);
      },
      optOutPatient: (input: { tenantId: string; patientId: string }) => {
        patientOptOuts.push({
          tenantId: input.tenantId,
          patientId: input.patientId,
        });
        return Promise.resolve(true);
      },
    } as unknown as OptOutByMessageUseCase;
    useCase = new HandleWhatsappWebhookUseCase(
      repo,
      cipher,
      tenantContext,
      respond,
      optOut,
      { now: () => new Date() },
      assistant,
    );
  });

  describe('DX-575: el asistente', () => {
    const text = (b: string, id = 'wamid.AS') =>
      body(PHONE_A, {
        messages: [
          { from: '584141234567', id, type: 'text', text: { body: b } },
        ],
      });

    beforeEach(() => {
      assistantActive = true;
    });

    it('atiende el texto bajo su clínica, una vez por wamid, y no marca la cita', async () => {
      await send(text('Hola'));
      await send(text('Hola'));
      expect(answered).toEqual([{ text: 'Hola', tenant: TENANT_A }]);
      expect(repo.textReplies).toEqual([]);
    });

    it('«BAJA» sigue siendo la baja, no un mensaje para el asistente', async () => {
      await send(text('BAJA'));
      expect(answered).toEqual([]);
      expect(optOuts).toHaveLength(1);
    });

    it('los botones del recordatorio siguen respondiendo su enlace', async () => {
      await send(body(PHONE_A, button('CONFIRM')));
      expect(answered).toEqual([]);
      expect(responses).toHaveLength(1);
    });

    it('si falla, el wamid queda libre para el reintento de Meta', async () => {
      const assistant = useCase['assistant'] as unknown as {
        answer: () => Promise<void>;
      };
      assistant.answer = () => Promise.reject(new Error('BD caída'));
      await expect(send(text('Hola'))).rejects.toThrow('BD caída');
      expect(repo.inbound.size).toBe(0);
    });
  });

  it.each([
    ['CONFIRM', 'CONFIRM'],
    ['CANCEL', 'CANCEL'],
    ['CALL_ME', 'CALL_ME'],
  ])(
    'el botón %s responde el enlace de la cita bajo SU clínica',
    async (payload, response) => {
      await expect(send(body(PHONE_A, button(payload)))).resolves.toBe('OK');
      expect(responses).toEqual([
        {
          confirmationId: 'conf-A',
          response,
          now: expect.any(Date) as Date,
          request: REQUEST,
          tenant: TENANT_A,
        },
      ]);
    },
  );

  it('firma inválida (otro secreto) o ausente: 401 y nada cambia', async () => {
    await expect(
      send(body(PHONE_A, button('CONFIRM')), SECRET_B),
    ).resolves.toBe('UNAUTHORIZED');
    const b = body(PHONE_A, button('CONFIRM'));
    await expect(
      useCase.receive(Buffer.from(JSON.stringify(b)), undefined, b, REQUEST),
    ).resolves.toBe('UNAUTHORIZED');
    expect(responses).toHaveLength(0);
    expect(repo.inbound.size).toBe(0);
  });

  it('un número que no es de ninguna clínica: 401', async () => {
    await expect(send(body('9999999999', button('CONFIRM')))).resolves.toBe(
      'UNAUTHORIZED',
    );
  });

  it('la clínica sale del número de destino: con el número de B, el wamid de A no se encuentra', async () => {
    // B firma con SU secreto un cuerpo que apunta al recordatorio de A.
    await expect(
      send(body(PHONE_B, button('CONFIRM')), SECRET_B),
    ).resolves.toBe('OK');
    // El repositorio en memoria no tiene RLS: lo que se comprueba es que el
    // caso de uso corre bajo B (el int-spec prueba la RLS real).
    expect(responses.every((r) => r.tenant === TENANT_B)).toBe(true);
  });

  it('idempotente: el mismo wamid entrante dos veces responde una sola vez', async () => {
    await send(body(PHONE_A, button('CONFIRM')));
    await send(body(PHONE_A, button('CONFIRM')));
    expect(responses).toHaveLength(1);
  });

  it('un texto libre marca «Respondió por WhatsApp» con el texto', async () => {
    await send(
      body(PHONE_A, {
        messages: [
          {
            from: '584141234567',
            id: 'wamid.T',
            type: 'text',
            text: { body: 'Llego 10 min tarde' },
          },
        ],
      }),
    );
    expect(repo.textReplies).toEqual([
      { appointmentId: 'appt-A', text: 'Llego 10 min tarde' },
    ]);
    expect(responses).toHaveLength(0);
  });

  it('«BAJA» es la baja de DX-128 con el móvil del remitente', async () => {
    await send(
      body(PHONE_A, {
        messages: [
          {
            from: '584141234567',
            id: 'wamid.B',
            type: 'text',
            text: { body: 'BAJA' },
          },
        ],
      }),
    );
    expect(optOuts).toEqual([
      {
        tenantId: TENANT_A,
        fromPhone: '+584141234567',
        text: 'BAJA',
        requestId: 'r1',
      },
    ]);
    // Al propio paciente: la búsqueda por teléfono basta.
    expect(patientOptOuts).toEqual([]);
  });

  it('DX-126-bis: «BAJA» desde el móvil del RESPONSABLE da de baja al paciente de esa cita', async () => {
    const mom = '+584249876543';
    repo.outbound.push({
      ...repo.outbound[0],
      id: 'out-2',
      appointmentId: 'appt-minor',
      providerMessageId: 'wamid.MINOR',
      recipientHash: cipher.hashPhone(mom, TENANT_A),
      recipientKind: 'RESPONSIBLE',
    });
    repo.patientOf.set('appt-minor', 'patient-minor');
    await send(
      body(PHONE_A, {
        messages: [
          {
            from: '584249876543',
            id: 'wamid.BAJA.MOM',
            type: 'text',
            text: { body: 'BAJA' },
          },
        ],
      }),
    );
    expect(optOuts).toHaveLength(1);
    expect(patientOptOuts).toEqual([
      { tenantId: TENANT_A, patientId: 'patient-minor' },
    ]);
  });

  it('DX-126-ter: «BAJA» del responsable da de baja a TODOS los pacientes cuyos avisos van a su móvil', async () => {
    const mom = '+584249876543';
    const notice = (birthDate: string, own: string | null) => ({
      patient: {
        firstName: 'Niño',
        birthDate: new Date(birthDate),
        emergencyContactName: null,
        mobileE164: own,
      },
      responsibles: [
        {
          id: 'r-mom',
          name: 'María González',
          email: null,
          mobileE164: mom,
          isPayer: true,
          receivesNotices: true,
          optedOut: false,
          createdAt: new Date('2020-01-01T00:00:00Z'),
        },
      ],
      majorityAge: 18,
      today: '2026-12-15',
      timeZone: 'America/Caracas',
      majorityReview: null,
    });
    repo.dependentsByMobile.set(mom, [
      { patientId: 'sofia', notice: notice('2016-03-01', null) },
      { patientId: 'luis', notice: notice('2018-07-09', '+584141110001') },
      // Adulto con su propio móvil: sus avisos no van a la madre.
      { patientId: 'adulto', notice: notice('1990-01-01', '+584121234500') },
    ]);
    const original = repo.responsibleDependents.bind(repo);
    repo.responsibleDependents = (m: string) => {
      calls.push('dependents');
      return original(m);
    };
    await send(
      body(PHONE_A, {
        messages: [
          {
            from: '584249876543',
            id: 'wamid.BAJA.MOM.ALL',
            type: 'text',
            text: { body: 'BAJA' },
          },
        ],
      }),
    );
    expect(groupOptOuts).toEqual([
      { tenantId: TENANT_A, patientIds: ['sofia', 'luis'] },
    ]);
    // La regla se lee ANTES de la baja por teléfono (que podría sacar al
    // responsable que es paciente de la regla).
    expect(calls).toEqual(['dependents', 'execute']);
  });

  it('DX-126-ter: «BAJA» de un móvil que no es responsable de nadie no da de baja a nadie más', async () => {
    await send(
      body(PHONE_A, {
        messages: [
          {
            from: '584160000000',
            id: 'wamid.BAJA.NADIE',
            type: 'text',
            text: { body: 'BAJA' },
          },
        ],
      }),
    );
    expect(optOuts).toHaveLength(1);
    expect(groupOptOuts).toEqual([]);
  });

  it('DX-126-bis: un texto libre desde el móvil del responsable se ata al recordatorio del menor', async () => {
    repo.outbound.push({
      ...repo.outbound[0],
      id: 'out-3',
      appointmentId: 'appt-minor',
      providerMessageId: 'wamid.MINOR2',
      recipientHash: cipher.hashPhone('+584249876543', TENANT_A),
      recipientKind: 'RESPONSIBLE',
    });
    await send(
      body(PHONE_A, {
        messages: [
          {
            from: '584249876543',
            id: 'wamid.TXT.MOM',
            type: 'text',
            text: { body: 'Llegamos 10 min tarde' },
          },
        ],
      }),
    );
    expect(repo.textReplies).toEqual([
      { appointmentId: 'appt-minor', text: 'Llegamos 10 min tarde' },
    ]);
  });

  it('Cancelar fuera de plazo (pide aceptar la política): queda para recepción', async () => {
    outcome = 'ACK_REQUIRED';
    await send(body(PHONE_A, button('CANCEL')));
    expect(repo.textReplies).toEqual([
      {
        appointmentId: 'appt-A',
        text: expect.stringContaining(
          'Pulsó «Cancelar» en WhatsApp con menos aviso',
        ) as string,
      },
    ]);
  });

  it('un error al aplicar libera el wamid para que el reintento de Meta lo procese', async () => {
    const respond = useCase['respond'] as unknown as {
      execute: () => Promise<unknown>;
    };
    respond.execute = () => Promise.reject(new Error('BD caída'));
    await expect(send(body(PHONE_A, button('CONFIRM')))).rejects.toThrow(
      'BD caída',
    );
    expect(repo.inbound.size).toBe(0);
  });

  it('estados: pasa el motivo del fallo en español', async () => {
    await send(
      body(PHONE_A, {
        statuses: [
          { id: 'wamid.OUT', status: 'delivered', timestamp: '1765900000' },
          { id: 'wamid.OUT', status: 'failed', errors: [{ code: 131026 }] },
        ],
      }),
    );
    expect(repo.statusCalls).toEqual([
      {
        id: 'wamid.OUT',
        status: 'delivered',
        reason: null,
        callbackId: null,
      },
      {
        id: 'wamid.OUT',
        status: 'failed',
        reason:
          'El número del paciente no tiene WhatsApp o no puede recibir el mensaje.',
        callbackId: null,
      },
    ]);
  });

  it('DX-126-bis: un estado con nuestro id de fila reconoce un envío sin confirmar', async () => {
    const id = '0f8fad5b-d9cb-469f-a165-70867728950e';
    repo.outbound.push({
      ...repo.outbound[0],
      id,
      status: 'SENDING',
      providerMessageId: null,
      sendingUntil: new Date(Date.now() + 60_000),
    });
    await send(
      body(PHONE_A, {
        statuses: [
          {
            id: 'wamid.LATE',
            status: 'delivered',
            timestamp: '1765900000',
            biz_opaque_callback_data: id,
          },
        ],
      }),
    );
    expect(repo.outbound.find((o) => o.id === id)).toMatchObject({
      status: 'DELIVERED',
      providerMessageId: 'wamid.LATE',
      sendingUntil: null,
    });
  });

  it('verificación GET: solo con subscribe, un challenge simple y un token conocido', async () => {
    const hash = cipher.hashVerifyToken('token-de-verificacion-A');
    repo.tenantByVerifyTokenHash = (h: string) =>
      Promise.resolve(h === hash ? TENANT_A : null);
    await expect(
      useCase.verifySubscription(
        'subscribe',
        'token-de-verificacion-A',
        '1158201444',
      ),
    ).resolves.toBe('1158201444');
    await expect(
      useCase.verifySubscription('subscribe', 'otro', '1158201444'),
    ).resolves.toBeNull();
    await expect(
      useCase.verifySubscription('unsubscribe', 'token-de-verificacion-A', '1'),
    ).resolves.toBeNull();
    await expect(
      useCase.verifySubscription(
        'subscribe',
        'token-de-verificacion-A',
        '<script>',
      ),
    ).resolves.toBeNull();
  });
});
