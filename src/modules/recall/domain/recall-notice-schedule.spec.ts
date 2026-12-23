import {
  decideRecallNotice,
  noticeStageDay,
  type RecallNoticeContact,
  type RecallNoticeFacts,
} from './recall-notice-schedule';
import {
  RECALL_NOTICE_DEFAULTS,
  RECALL_NOTICE_LIMITS,
  RECALL_NOTICE_WINDOW_MESSAGE,
  recallNoticeSettingsError,
  type RecallNoticeSettingsValues,
} from './recall-notice-settings';

const SETTINGS = { ...RECALL_NOTICE_DEFAULTS, enabled: true };
const FACTS: RecallNoticeFacts = {
  dueAt: '2026-06-15',
  active: true,
  disabledUntil: null,
  skipUntil: null,
  patientArchived: false,
  hasUpcomingAppointment: false,
  recorded: [],
  otherNoticeAt: null,
};
const CONTACT: RecallNoticeContact = {
  contactChannel: 'EMAIL',
  reminderOptOutAt: null,
  consentRevoked: false,
};

/** 10:00 en Caracas (UTC−4) del día dado, salvo otra hora UTC. */
function decide(
  day: string,
  over: {
    facts?: Partial<RecallNoticeFacts>;
    settings?: Partial<RecallNoticeSettingsValues>;
    contact?: Partial<RecallNoticeContact>;
    utc?: string;
  } = {},
) {
  return decideRecallNotice({
    now: new Date(`${day}T${over.utc ?? '14:00'}:00Z`),
    timeZone: 'America/Caracas',
    settings: { ...SETTINGS, ...over.settings },
    facts: { ...FACTS, ...over.facts },
    contact: { ...CONTACT, ...over.contact },
  });
}

describe('secuencia de avisos de recall (DX-391)', () => {
  it('coloca las etapas: previa, vencimiento y cada N días', () => {
    expect(
      [0, 1, 2, 3].map((s) => noticeStageDay('2026-06-15', s, SETTINGS)),
    ).toEqual(['2026-06-01', '2026-06-15', '2026-08-14', '2026-10-13']);
    expect(
      noticeStageDay('2026-06-15', 0, { ...SETTINGS, daysBefore: 0 }),
    ).toBeNull();
  });

  it('no sale antes de tiempo y sale el día de cada etapa', () => {
    expect(decide('2026-05-31')).toEqual({ kind: 'NOOP', why: 'NOTHING_DUE' });
    expect(decide('2026-06-01')).toEqual({
      kind: 'SEND',
      stage: 0,
    });
    expect(
      decide('2026-06-15', {
        facts: { recorded: [{ stage: 0, status: 'SENT' }] },
      }),
    ).toEqual({ kind: 'SEND', stage: 1 });
    expect(
      decide('2026-08-14', {
        facts: { recorded: [{ stage: 1, status: 'SENT' }] },
      }),
    ).toEqual({ kind: 'SEND', stage: 2 });
  });

  it('una etapa registrada no se repite', () => {
    expect(
      decide('2026-06-16', {
        facts: { recorded: [{ stage: 1, status: 'SENT' }] },
      }),
    ).toEqual({ kind: 'NOOP', why: 'NOTHING_DUE' });
  });

  it('sin aviso previo empieza el día del vencimiento', () => {
    const settings = { daysBefore: 0 };
    expect(decide('2026-06-10', { settings }).kind).toBe('NOOP');
    expect(decide('2026-06-15', { settings })).toEqual({
      kind: 'SEND',
      stage: 1,
    });
  });

  it('con varias etapas atrasadas sale solo la última', () => {
    expect(decide('2026-06-16')).toEqual({
      kind: 'SEND',
      stage: 1,
    });
  });

  it('al activar con un vencido antiguo no lo manda de golpe: espera su etapa', () => {
    expect(decide('2026-09-20')).toEqual({
      kind: 'NOOP',
      why: 'TOO_LATE',
    });
    expect(decide('2026-10-13')).toEqual({ kind: 'SEND', stage: 3 });
  });

  it('para al llegar al tope de avisos; los omitidos no lo gastan', () => {
    const sent = [0, 1, 2, 3, 4, 5].map((stage) => ({
      stage,
      status: stage === 3 ? ('MANUAL' as const) : ('SENT' as const),
    }));
    // Etapa 6: vencimiento + 300 días.
    expect(decide('2027-04-11', { facts: { recorded: sent } })).toEqual({
      kind: 'NOOP',
      why: 'CAP_REACHED',
    });
    const oneSkipped = sent.map((r) =>
      r.stage === 0 ? { ...r, status: 'SKIPPED' as const } : r,
    );
    expect(decide('2027-04-11', { facts: { recorded: oneSkipped } })).toEqual({
      kind: 'SEND',
      stage: 6,
    });
  });

  it('para al pasar los meses del tope aunque queden avisos', () => {
    const settings = { maxMonthsOverdue: 1 };
    expect(
      decide('2026-08-14', {
        settings,
        facts: { recorded: [{ stage: 1, status: 'SENT' }] },
      }),
    ).toEqual({ kind: 'NOOP', why: 'NOTHING_DUE' });
  });

  it.each<[string, Partial<RecallNoticeFacts>, string]>([
    ['cita futura de ese tipo', { hasUpcomingAppointment: true }, 'BOOKED'],
    ['«Rechaza» vigente', { skipUntil: '2026-12-15' }, 'DECLINED'],
    ['recall desactivado', { active: false }, 'INACTIVE'],
    ['pausa clínica', { disabledUntil: '2026-06-16' }, 'PAUSED'],
    ['paciente archivado (o fallecido)', { patientArchived: true }, 'ARCHIVED'],
  ])('se detiene con %s', (_name, facts, why) => {
    expect(decide('2026-06-15', { facts })).toEqual({ kind: 'NOOP', why });
  });

  it('sigue el día en que terminan la pausa y el «Rechaza»', () => {
    expect(
      decide('2026-06-15', {
        facts: { disabledUntil: '2026-06-15', skipUntil: '2026-06-15' },
      }).kind,
    ).toBe('SEND');
  });

  it('respeta la preferencia, la baja y el consentimiento', () => {
    const at = (contact: Partial<RecallNoticeContact>) =>
      decide('2026-06-01', { contact });
    expect(at({ contactChannel: 'WHATSAPP' })).toEqual({
      kind: 'MANUAL',
      stage: 0,
    });
    expect(at({ contactChannel: 'NONE' })).toMatchObject({
      reason: 'CHANNEL_NONE',
    });
    expect(at({ consentRevoked: true })).toMatchObject({
      reason: 'NO_CONSENT',
    });
    // La baja manda también sobre la tarea de WhatsApp.
    expect(
      at({ contactChannel: 'WHATSAPP', reminderOptOutAt: new Date(0) }),
    ).toMatchObject({ kind: 'SKIP', reason: 'OPTED_OUT' });
  });

  it('no manda dos avisos seguidos por dos recalls del mismo paciente', () => {
    const at = (otherNoticeAt: string) =>
      decide('2026-06-15', {
        facts: { otherNoticeAt: new Date(`${otherNoticeAt}T14:00:00Z`) },
      });
    expect(at('2026-06-09')).toEqual({
      kind: 'SKIP',
      stage: 1,
      reason: 'RECENT_NOTICE',
    });
    expect(at('2026-06-08').kind).toBe('SEND');
  });

  it('solo sale dentro de la franja, en la hora de la sede', () => {
    const noop = { kind: 'NOOP', why: 'OUTSIDE_WINDOW' };
    expect(decide('2026-06-01', { utc: '12:59' })).toEqual(noop);
    expect(decide('2026-06-01', { utc: '13:00' }).kind).toBe('SEND');
    expect(decide('2026-06-01', { utc: '22:59' }).kind).toBe('SEND');
    expect(decide('2026-06-01', { utc: '23:00' })).toEqual(noop);
  });

  it('apagado o sin ajustes no hace nada', () => {
    expect(decide('2026-06-15', { settings: { enabled: false } })).toEqual({
      kind: 'NOOP',
      why: 'DISABLED',
    });
  });
});

describe('ajustes de los avisos de recall (DX-391)', () => {
  it('nace apagado y con valores válidos', () => {
    expect(RECALL_NOTICE_DEFAULTS.enabled).toBe(false);
    expect(recallNoticeSettingsError(RECALL_NOTICE_DEFAULTS)).toBeNull();
  });

  it.each(
    Object.entries(RECALL_NOTICE_LIMITS).flatMap(([field, l]) =>
      [l.min - 1, l.max + 1, l.min + 0.5].map(
        (value) => [field, value, l.message] as const,
      ),
    ),
  )('rechaza %s = %s', (field, value, message) => {
    expect(
      recallNoticeSettingsError({ ...RECALL_NOTICE_DEFAULTS, [field]: value }),
    ).toBe(message);
  });

  it('rechaza una franja que no termina después de empezar', () => {
    expect(
      recallNoticeSettingsError({
        ...RECALL_NOTICE_DEFAULTS,
        sendFromHour: 12,
        sendUntilHour: 12,
      }),
    ).toBe(RECALL_NOTICE_WINDOW_MESSAGE);
  });
});
