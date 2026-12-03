import {
  decideWhatsappReminder,
  isSameDayReminder,
  monthlyCapReached,
  sedeMonthRange,
  whatsappRecipient,
  whatsappReminderIdempotencyKey,
  type WhatsappDecisionInput,
} from './whatsapp-reminder-decision';

const HOUR = 3_600_000;
const TZ = 'America/Caracas';
// Jueves 17 de diciembre de 2026, 10:00 en Caracas.
const START = new Date('2026-12-17T14:00:00.000Z');

function input(
  over: Partial<WhatsappDecisionInput> = {},
): WhatsappDecisionInput {
  return {
    appointment: { status: 'SCHEDULED', start: START, deleted: false },
    expectedStart: START,
    leadHours: 48,
    settings: { whatsappEnabled: true, whatsappLeadHours: [48, 2] },
    channelConfigured: true,
    contact: {
      contactChannel: 'WHATSAPP',
      whatsappOptInAt: new Date('2026-01-01T00:00:00Z'),
      reminderOptOutAt: null,
      mobileE164: '+584141234567',
    },
    timeZone: TZ,
    // Justo a la hora del de 48 h.
    now: new Date(START.getTime() - 48 * HOUR),
    ...over,
  };
}

describe('revisión justo antes de enviar por WhatsApp (DX-126)', () => {
  it('una cita agendada, a 48 h, con canal, opt-in y móvil: se envía', () => {
    expect(decideWhatsappReminder(input())).toEqual({ action: 'SEND' });
  });

  it.each([
    ['CANCELLED', 'CANCELLED'],
    ['COMPLETED', 'COMPLETED'],
    ['NO_SHOW', 'NO_SHOW'],
    ['ARRIVED', 'IN_CLINIC'],
    ['IN_CHAIR', 'IN_CLINIC'],
  ] as const)('una cita %s no recibe nada (%s)', (status, reason) => {
    expect(
      decideWhatsappReminder(
        input({ appointment: { status, start: START, deleted: false } }),
      ),
    ).toEqual({ action: 'SKIP', reason });
  });

  it('una cita borrada no recibe nada', () => {
    expect(
      decideWhatsappReminder(
        input({
          appointment: { status: 'SCHEDULED', start: START, deleted: true },
        }),
      ),
    ).toEqual({ action: 'SKIP', reason: 'DELETED' });
  });

  it('reprogramada después de encolarlo: no sale el de la hora vieja', () => {
    const moved = new Date(START.getTime() + 24 * HOUR);
    expect(
      decideWhatsappReminder(
        input({
          appointment: { status: 'SCHEDULED', start: moved, deleted: false },
        }),
      ),
    ).toEqual({ action: 'SKIP', reason: 'RESCHEDULED' });
  });

  it('confirmada: no recibe el de 48 h, pero sí el del mismo día (2 h)', () => {
    const confirmed = {
      status: 'CONFIRMED' as const,
      start: START,
      deleted: false,
    };
    expect(decideWhatsappReminder(input({ appointment: confirmed }))).toEqual({
      action: 'SKIP',
      reason: 'CONFIRMED',
    });
    expect(
      decideWhatsappReminder(
        input({
          appointment: confirmed,
          leadHours: 2,
          now: new Date(START.getTime() - 2 * HOUR),
        }),
      ),
    ).toEqual({ action: 'SEND' });
  });

  it('pasada o fuera del margen de recuperación: no sale', () => {
    expect(
      decideWhatsappReminder(input({ now: new Date(START.getTime() + 1000) })),
    ).toEqual({
      action: 'SKIP',
      reason: 'TOO_LATE',
    });
    expect(
      decideWhatsappReminder(
        input({ now: new Date(START.getTime() - 46 * HOUR) }),
      ),
    ).toEqual({ action: 'SKIP', reason: 'TOO_LATE' });
  });

  it('sin canal en la clínica, con la sede apagada o sin esa antelación: no sale', () => {
    expect(decideWhatsappReminder(input({ channelConfigured: false }))).toEqual(
      {
        action: 'SKIP',
        reason: 'NOT_CONFIGURED',
      },
    );
    expect(decideWhatsappReminder(input({ settings: null }))).toEqual({
      action: 'SKIP',
      reason: 'DISABLED',
    });
    expect(
      decideWhatsappReminder(
        input({ settings: { whatsappEnabled: true, whatsappLeadHours: [24] } }),
      ),
    ).toEqual({ action: 'SKIP', reason: 'DISABLED' });
  });

  it('respeta la baja (DX-128), el canal, el opt-in y exige un móvil', () => {
    const contact = input().contact;
    expect(
      decideWhatsappReminder(
        input({ contact: { ...contact, reminderOptOutAt: new Date() } }),
      ),
    ).toEqual({ action: 'SKIP', reason: 'OPTED_OUT' });
    expect(
      decideWhatsappReminder(
        input({ contact: { ...contact, contactChannel: 'EMAIL' } }),
      ),
    ).toEqual({ action: 'SKIP', reason: 'CHANNEL_NOT_WHATSAPP' });
    expect(
      decideWhatsappReminder(
        input({ contact: { ...contact, whatsappOptInAt: null } }),
      ),
    ).toEqual({ action: 'SKIP', reason: 'NO_OPT_IN' });
    expect(
      decideWhatsappReminder(
        input({ contact: { ...contact, mobileE164: null } }),
      ),
    ).toEqual({ action: 'SKIP', reason: 'NO_MOBILE' });
  });

  it('«el mismo día» es el día civil de la sede', () => {
    expect(isSameDayReminder(START, 2, TZ)).toBe(true);
    expect(isSameDayReminder(START, 48, TZ)).toBe(false);
    // 10:00 en Caracas menos 11 h = 23:00 del día anterior.
    expect(isSameDayReminder(START, 11, TZ)).toBe(false);
  });
});

describe('cálculo de envíos e idempotencia (DX-126)', () => {
  it('una clave por (cita, antelación, hora de inicio), distinta del email', () => {
    const key = whatsappReminderIdempotencyKey('a1', 48, START);
    expect(key).toBe(`whatsapp-reminder:a1:48h:${START.toISOString()}`);
    expect(whatsappReminderIdempotencyKey('a1', 48, START)).toBe(key);
    expect(whatsappReminderIdempotencyKey('a1', 2, START)).not.toBe(key);
    expect(
      whatsappReminderIdempotencyKey(
        'a1',
        48,
        new Date(START.getTime() + HOUR),
      ),
    ).not.toBe(key);
  });
});

describe('tope mensual por sede (DX-126)', () => {
  it('se llega con `used >= cap`; sin tope, nunca', () => {
    expect(monthlyCapReached(9, 10)).toBe(false);
    expect(monthlyCapReached(10, 10)).toBe(true);
    expect(monthlyCapReached(11, 10)).toBe(true);
    expect(monthlyCapReached(1_000_000, null)).toBe(false);
  });

  it('el mes es el civil de la sede, en su zona', () => {
    // 1 de enero 02:00 UTC = 31 de diciembre 22:00 en Caracas: aún diciembre.
    const range = sedeMonthRange(new Date('2027-01-01T02:00:00.000Z'), TZ);
    expect(range.month).toBe('2026-12');
    expect(range.from.toISOString()).toBe('2026-12-01T04:00:00.000Z');
    expect(range.to.toISOString()).toBe('2027-01-01T04:00:00.000Z');
  });
});

describe('DX-126-bis · destinatario del WhatsApp (regla de DX-203)', () => {
  const MOM = '+584249876543';
  const OWN = '+584141234567';
  const base = {
    majorityAge: 18,
    today: '2026-12-15',
    timeZone: 'America/Caracas',
    majorityReview: null,
    automatic: true,
  };
  const resp = (over: Record<string, unknown> = {}) => ({
    id: 'r1',
    name: 'María González',
    email: 'maria@example.com',
    mobileE164: MOM,
    isPayer: false,
    receivesNotices: true,
    optedOut: false,
    createdAt: new Date('2020-01-01T00:00:00Z'),
    ...over,
  });
  const patient = (birthDate: string, mobileE164: string | null) => ({
    firstName: 'Sofía',
    birthDate: new Date(birthDate),
    emergencyContactName: null,
    mobileE164,
  });

  it('menor → móvil del responsable de avisos (primero el pagador)', () => {
    expect(
      whatsappRecipient({
        ...base,
        patient: patient('2015-01-01', OWN),
        responsibles: [
          resp(),
          resp({ id: 'r2', mobileE164: '+584121112233', isPayer: true }),
        ],
      }),
    ).toEqual({
      kind: 'RESPONSIBLE',
      mobileE164: '+584121112233',
      responsibleWithoutMobile: false,
    });
  });

  it('menor con responsable sin móvil (aunque tenga email): no al móvil del menor', () => {
    expect(
      whatsappRecipient({
        ...base,
        patient: patient('2015-01-01', OWN),
        responsibles: [resp({ mobileE164: null })],
      }),
    ).toEqual({
      kind: 'RESPONSIBLE',
      mobileE164: null,
      responsibleWithoutMobile: true,
    });
  });

  it('adulto con móvil → el suyo; sin móvil → el del responsable', () => {
    expect(
      whatsappRecipient({
        ...base,
        patient: patient('1980-01-01', OWN),
        responsibles: [resp()],
      }).mobileE164,
    ).toBe(OWN);
    expect(
      whatsappRecipient({
        ...base,
        patient: patient('1980-01-01', null),
        responsibles: [resp()],
      }),
    ).toMatchObject({ kind: 'RESPONSIBLE', mobileE164: MOM });
  });

  it('decide RESPONSIBLE_NO_MOBILE después del canal y el consentimiento del paciente', () => {
    const input = {
      appointment: {
        status: 'SCHEDULED' as const,
        start: new Date('2026-12-17T14:00:00Z'),
        deleted: false,
      },
      expectedStart: new Date('2026-12-17T14:00:00Z'),
      leadHours: 48,
      settings: { whatsappEnabled: true, whatsappLeadHours: [48] },
      channelConfigured: true,
      timeZone: 'America/Caracas',
      now: new Date('2026-12-15T14:00:00Z'),
    };
    const contact = {
      contactChannel: 'WHATSAPP' as const,
      whatsappOptInAt: new Date('2026-01-01'),
      reminderOptOutAt: null,
      mobileE164: null,
      responsibleWithoutMobile: true,
    };
    expect(decideWhatsappReminder({ ...input, contact })).toEqual({
      action: 'SKIP',
      reason: 'RESPONSIBLE_NO_MOBILE',
    });
    expect(
      decideWhatsappReminder({
        ...input,
        contact: { ...contact, whatsappOptInAt: null },
      }),
    ).toEqual({ action: 'SKIP', reason: 'NO_OPT_IN' });
  });
});
