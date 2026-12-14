import {
  computeNps,
  decideSurvey,
  isDetractor,
  npsCategory,
  responseRate,
  surveyLinkExpiry,
  withinMinInterval,
  type SurveyContactFacts,
  type SurveyScheduleSettings,
} from './survey-rules';

// Reloj fijo: la sede está en Caracas (UTC−4, sin horario de verano). Las
// 10:00 de Caracas son las 14:00 UTC.
const CARACAS = 'America/Caracas';
const at = (iso: string) => new Date(iso);

const SETTINGS: SurveyScheduleSettings = {
  delayHours: 2,
  minIntervalDays: 30,
  sendFromHour: 9,
  sendUntilHour: 19,
  emailEnabled: true,
  whatsappEnabled: true,
  timeZone: CARACAS,
};

const CONTACT: SurveyContactFacts = {
  contactChannel: 'EMAIL',
  reminderOptOutAt: null,
  consentRevoked: false,
  email: 'maria.perez@example.com',
  whatsappDigits: '584121234567',
};

function decide(
  overrides: {
    now?: Date;
    completedAt?: Date;
    settings?: Partial<SurveyScheduleSettings>;
    contact?: Partial<SurveyContactFacts>;
    lastSurveyAt?: Date | null;
  } = {},
) {
  return decideSurvey({
    // Completada a las 10:00 de Caracas; ahora, las 12:30 (2 h 30 después).
    now: overrides.now ?? at('2026-10-20T16:30:00Z'),
    completedAt: overrides.completedAt ?? at('2026-10-20T14:00:00Z'),
    settings: { ...SETTINGS, ...overrides.settings },
    contact: { ...CONTACT, ...overrides.contact },
    lastSurveyAt: overrides.lastSurveyAt ?? null,
  });
}

describe('DX-171 · NPS', () => {
  it('5 promotores, 3 pasivos y 2 detractores dan NPS 30', () => {
    const scores = [10, 9, 9, 10, 9, 8, 7, 7, 6, 2];
    expect(computeNps(scores)).toEqual({
      responses: 10,
      promoters: 5,
      passives: 3,
      detractors: 2,
      nps: 30,
    });
  });

  it('sin respuestas no hay NPS (null, no 0)', () => {
    expect(computeNps([]).nps).toBeNull();
  });

  it('los extremos: todo promotores 100, todo detractores −100', () => {
    expect(computeNps([9, 10, 10]).nps).toBe(100);
    expect(computeNps([0, 3, 6]).nps).toBe(-100);
  });

  it('las categorías: 0–6 detractor, 7–8 pasivo, 9–10 promotor', () => {
    expect([0, 6, 7, 8, 9, 10].map(npsCategory)).toEqual([
      'DETRACTOR',
      'DETRACTOR',
      'PASSIVE',
      'PASSIVE',
      'PROMOTER',
      'PROMOTER',
    ]);
    expect(isDetractor(6)).toBe(true);
    expect(isDetractor(7)).toBe(false);
  });

  it('tasa de respuesta con una decimal; sin envíos, null', () => {
    expect(responseRate(3, 1)).toBe(33.3);
    expect(responseRate(10, 10)).toBe(100);
    expect(responseRate(0, 0)).toBeNull();
  });
});

describe('DX-171 · intervalo mínimo por paciente', () => {
  const now = at('2026-10-20T16:30:00Z');

  it('dentro del intervalo (29 días) no sale otra; en el día 30, sí', () => {
    expect(withinMinInterval(at('2026-09-21T16:30:00Z'), 30, now)).toBe(true);
    expect(withinMinInterval(at('2026-09-20T16:30:00Z'), 30, now)).toBe(false);
  });

  it('con 0 días o sin encuesta previa, siempre sale', () => {
    expect(withinMinInterval(at('2026-10-20T16:00:00Z'), 0, now)).toBe(false);
    expect(withinMinInterval(null, 30, now)).toBe(false);
  });

  it('un segundo COMPLETED dentro del intervalo se omite como RECENT_SURVEY', () => {
    expect(decide({ lastSurveyAt: at('2026-10-05T15:00:00Z') })).toEqual({
      kind: 'SKIP',
      reason: 'RECENT_SURVEY',
    });
  });
});

describe('DX-171 · franja horaria de la sede', () => {
  it('antes de las horas de espera, espera (NOT_DUE)', () => {
    expect(decide({ now: at('2026-10-20T15:59:00Z') })).toEqual({
      kind: 'WAIT',
      why: 'NOT_DUE',
    });
  });

  it('fuera de la franja (20:00 de Caracas), espera a la siguiente pasada dentro', () => {
    expect(
      decide({
        completedAt: at('2026-10-20T21:00:00Z'),
        now: at('2026-10-21T00:00:00Z'),
      }),
    ).toEqual({ kind: 'WAIT', why: 'OUTSIDE_WINDOW' });
  });

  it('a las 9:00 de Caracas del día siguiente, sale', () => {
    expect(
      decide({
        completedAt: at('2026-10-20T21:00:00Z'),
        now: at('2026-10-21T13:00:00Z'),
      }),
    ).toEqual({ kind: 'SEND', channel: 'EMAIL' });
  });

  it('el final de la franja no se incluye (19:00 de Caracas ya está fuera)', () => {
    expect(decide({ now: at('2026-10-20T23:00:00Z') })).toEqual({
      kind: 'WAIT',
      why: 'OUTSIDE_WINDOW',
    });
  });

  it('más de 48 h tarde ya no sale ni se registra (TOO_LATE)', () => {
    expect(
      decide({
        completedAt: at('2026-10-17T14:00:00Z'),
        now: at('2026-10-20T16:30:00Z'),
      }),
    ).toEqual({ kind: 'WAIT', why: 'TOO_LATE' });
  });
});

describe('DX-171 · canal, baja y consentimiento', () => {
  it('baja de avisos (DX-128): omitida OPTED_OUT, aunque tenga email', () => {
    expect(decide({ contact: { reminderOptOutAt: at('2026-01-01') } })).toEqual(
      { kind: 'SKIP', reason: 'OPTED_OUT' },
    );
  });

  it('canal NONE: omitida CHANNEL_NONE', () => {
    expect(decide({ contact: { contactChannel: 'NONE' } })).toEqual({
      kind: 'SKIP',
      reason: 'CHANNEL_NONE',
    });
  });

  it('consentimiento revocado: omitida NO_CONSENT', () => {
    expect(decide({ contact: { consentRevoked: true } })).toEqual({
      kind: 'SKIP',
      reason: 'NO_CONSENT',
    });
  });

  it('prefiere WhatsApp: sale por WhatsApp; sin móvil, NO_PHONE; apagado en la sede, CHANNEL_DISABLED', () => {
    expect(decide({ contact: { contactChannel: 'WHATSAPP' } })).toEqual({
      kind: 'SEND',
      channel: 'WHATSAPP',
    });
    expect(
      decide({ contact: { contactChannel: 'WHATSAPP', whatsappDigits: null } }),
    ).toEqual({ kind: 'SKIP', reason: 'NO_PHONE' });
    expect(
      decide({
        contact: { contactChannel: 'WHATSAPP' },
        settings: { whatsappEnabled: false },
      }),
    ).toEqual({ kind: 'SKIP', reason: 'CHANNEL_DISABLED' });
  });

  it('nunca cambia de canal: quien prefiere email no recibe WhatsApp aunque el email esté apagado', () => {
    expect(decide({ settings: { emailEnabled: false } })).toEqual({
      kind: 'SKIP',
      reason: 'CHANNEL_DISABLED',
    });
    expect(decide({ contact: { email: null } })).toEqual({
      kind: 'SKIP',
      reason: 'NO_EMAIL',
    });
  });

  it('el enlace caduca 7 días después del envío', () => {
    expect(surveyLinkExpiry(at('2026-10-20T16:30:00Z')).toISOString()).toBe(
      '2026-10-27T16:30:00.000Z',
    );
  });
});
