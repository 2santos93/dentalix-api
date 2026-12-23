import { regionalFormat } from '../../../shared/format/regional-format';
import {
  MAX_MISSES,
  PAUSE_MS,
  RATE_LIMIT,
  RATE_WINDOW_MS,
  SESSION_IDLE_MS,
  assistantInput,
  decideAssistant,
  isWithinAttention,
  nextRateWindow,
  type AssistantAppointment,
  type AssistantContext,
  type AssistantInput,
  type AssistantLocation,
  type AssistantSession,
} from './whatsapp-assistant';
import {
  ASSISTANT_FOOTER,
  HANDOFF_TITLES,
  LIST_BUTTON,
  OPTION_TITLES,
  TEXTS,
  attentionDaysText,
} from './whatsapp-assistant-texts';

// Miércoles 7 de octubre de 2026, 10:00 en Caracas (UTC−4).
const NOW = new Date('2026-10-07T14:00:00.000Z');
const id = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const SEDE = id(1);
const SEDE_2 = id(2);
const ANA = id(11);
const LUIS = id(12);
const CITA = id(21);
const CITA_2 = id(22);

const location = (
  over: Partial<AssistantLocation> = {},
): AssistantLocation => ({
  id: SEDE,
  name: 'Altamira',
  timeZone: 'America/Caracas',
  locale: 'es-VE',
  hourCycle: 'h12',
  welcomeText: null,
  options: ['CONFIRM'],
  attention: { days: [1, 2, 3, 4, 5], fromMinute: 540, untilMinute: 1080 },
  ...over,
});
const appointment = (
  over: Partial<AssistantAppointment> = {},
): AssistantAppointment => ({
  id: CITA,
  patientId: ANA,
  locationId: SEDE,
  status: 'SCHEDULED',
  dateLabel: 'jueves 8 de octubre',
  shortDateLabel: 'jue 8 oct',
  timeLabel: '3:00 p. m.',
  ...over,
});
const ctx = (over: Partial<AssistantContext> = {}): AssistantContext => ({
  now: NOW,
  clinicName: 'Clínica Sonrisa',
  locations: [location()],
  patients: [{ id: ANA, firstName: 'Ana' }],
  appointments: [appointment()],
  ...over,
});
const fresh: AssistantSession = {
  locationId: null,
  misses: 0,
  lastSeenAt: null,
  pausedUntil: null,
};
const says = (text: string): AssistantInput => ({ kind: 'TEXT', text });
const taps = (choice: string): AssistantInput => ({
  kind: 'CHOICE',
  id: choice,
});
const titles = (d: ReturnType<typeof decideAssistant>) =>
  d.reply?.choices.map((c) => c.title);

describe('asistente de WhatsApp (DX-575)', () => {
  it('un saludo muestra la bienvenida y el menú, sin contar fallo', () => {
    const d = decideAssistant(fresh, says('¡Hola!'), ctx());
    expect(d.reply?.body).toContain('Clínica Sonrisa');
    expect(titles(d)).toEqual(['Confirmar mi cita', 'Hablar con recepción']);
    expect(d.session).toMatchObject({ misses: 0, lastSeenAt: NOW });
    expect(d.effect).toEqual({ kind: 'NONE' });
  });

  it('usa la bienvenida de la sede y avisa fuera de horario', () => {
    const d = decideAssistant(
      fresh,
      says('Buenas'),
      ctx({
        now: new Date('2026-10-10T14:00:00.000Z'), // sábado
        locations: [location({ welcomeText: 'Bienvenido a Altamira' })],
      }),
    );
    expect(d.reply?.body).toMatch(/^Bienvenido a Altamira\n\n/);
    expect(d.reply?.body).toContain('de lunes a viernes, de 9:00');
  });

  it('sin la opción de confirmar, el menú solo ofrece recepción', () => {
    const context = ctx({ locations: [location({ options: [] })] });
    expect(titles(decideAssistant(fresh, says('hola'), context))).toEqual([
      'Hablar con recepción',
    ]);
    const stale = decideAssistant(fresh, taps('dxa:confirm'), context);
    expect(stale.effect.kind).toBe('NONE');
    expect(titles(stale)).toEqual(['Hablar con recepción']);
  });

  describe('confirmar', () => {
    it.each([taps('dxa:confirm'), says('Confirmar mi cita'), says('CONFIRMO')])(
      'con una sola cita pendiente la confirma (%j)',
      (input) => {
        const d = decideAssistant(fresh, input, ctx());
        expect(d.effect).toMatchObject({
          kind: 'CONFIRM',
          appointmentId: CITA,
          fallback: { body: TEXTS.notConfirmed },
        });
        expect(d.reply?.body).toContain(
          'jueves 8 de octubre, 3:00 p. m., en Altamira',
        );
      },
    );

    it('una cita ya confirmada solo lo dice', () => {
      const d = decideAssistant(
        fresh,
        taps('dxa:confirm'),
        ctx({ appointments: [appointment({ status: 'CONFIRMED' })] }),
      );
      expect(d.effect.kind).toBe('NONE');
      expect(d.reply?.body).toContain('ya está confirmada');
    });

    it('con varias, deja elegir; el id elegido se busca en el contexto', () => {
      const context = ctx({
        appointments: [appointment(), appointment({ id: CITA_2 })],
      });
      const list = decideAssistant(fresh, taps('dxa:confirm'), context);
      expect(list.reply?.choices.map((c) => c.id)).toEqual([
        `dxa:confirm:a:${CITA}`,
        `dxa:confirm:a:${CITA_2}`,
        'dxa:reception',
      ]);
      const picked = decideAssistant(
        fresh,
        taps(`dxa:confirm:a:${CITA_2}`),
        context,
      );
      expect(picked.effect).toMatchObject({ appointmentId: CITA_2 });
    });

    it('un número desconocido recibe lo mismo que un paciente sin citas', () => {
      const unknown = decideAssistant(
        fresh,
        taps('dxa:confirm'),
        ctx({ patients: [], appointments: [] }),
      );
      const without = decideAssistant(
        fresh,
        taps('dxa:confirm'),
        ctx({ appointments: [] }),
      );
      expect(unknown.reply).toEqual(without.reply);
      expect(unknown.effect.kind).toBe('NONE');
    });

    it('una cita o un paciente que no son de ese teléfono no dan nada', () => {
      const none = ctx({ patients: [], appointments: [] });
      for (const choice of [`dxa:confirm:a:${CITA}`, `dxa:confirm:p:${ANA}`]) {
        const d = decideAssistant(fresh, taps(choice), none);
        expect(d.effect.kind).toBe('NONE');
        expect(d.reply?.body).toBe(TEXTS.noAppointment);
      }
    });
  });

  describe('teléfono compartido', () => {
    const shared = ctx({
      patients: [
        { id: ANA, firstName: 'Ana' },
        { id: LUIS, firstName: 'Luis' },
      ],
    });

    it('elige por nombre de pila, sin decir quién tiene cita', () => {
      const d = decideAssistant(fresh, taps('dxa:confirm'), shared);
      expect(titles(d)).toEqual(['Ana', 'Luis', 'Hablar con recepción']);
      expect(d.reply?.choices.every((c) => !c.description)).toBe(true);
      expect(d.reply?.body).not.toContain('octubre');
      expect(
        decideAssistant(fresh, taps(`dxa:confirm:p:${ANA}`), shared).effect,
      ).toMatchObject({ kind: 'CONFIRM', appointmentId: CITA });
      expect(
        decideAssistant(fresh, taps(`dxa:confirm:p:${LUIS}`), shared).reply
          ?.body,
      ).toBe(TEXTS.noAppointment);
    });

    it('dos nombres iguales pasan a recepción, sin paciente', () => {
      const d = decideAssistant(
        fresh,
        taps('dxa:confirm'),
        ctx({
          patients: [
            { id: ANA, firstName: 'Ana' },
            { id: LUIS, firstName: 'ANA' },
          ],
        }),
      );
      expect(d.effect).toMatchObject({
        kind: 'HANDOFF',
        reason: 'AMBIGUOUS',
        patientId: null,
        appointmentId: null,
      });
    });
  });

  describe('recepción', () => {
    it('para 24 h y deja la tarea con el paciente y su cita', () => {
      const d = decideAssistant(fresh, taps('dxa:reception'), ctx());
      expect(d.effect).toEqual({
        kind: 'HANDOFF',
        reason: 'REQUESTED',
        locationId: SEDE,
        patientId: ANA,
        appointmentId: CITA,
        message: null,
      });
      expect(d.session.pausedUntil).toEqual(new Date(NOW.getTime() + PAUSE_MS));
      expect(d.reply?.body).toBe(TEXTS.handoff);
    });

    it('fuera de horario lo avisa', () => {
      const d = decideAssistant(
        fresh,
        taps('dxa:reception'),
        ctx({ now: new Date('2026-10-07T23:00:00.000Z') }), // 19:00
      );
      expect(d.reply?.body).toContain('fuera de su horario');
    });

    it('en pausa no contesta y lo escrito llega a recepción', () => {
      const paused = { ...fresh, pausedUntil: new Date(NOW.getTime() + 1) };
      const d = decideAssistant(paused, says('Necesito cambiar'), ctx());
      expect(d.reply).toBeNull();
      expect(d.session.pausedUntil).toEqual(paused.pausedUntil);
      expect(d.effect).toMatchObject({
        kind: 'HANDOFF',
        message: 'Necesito cambiar',
      });
      const tapped = decideAssistant(paused, taps('dxa:confirm'), ctx());
      expect(tapped.reply).toBeNull();
      expect(tapped.effect.kind).toBe('NONE');
    });

    it('al acabar la pausa vuelve a contestar', () => {
      const d = decideAssistant(
        { ...fresh, pausedUntil: NOW },
        says('hola'),
        ctx(),
      );
      expect(d.reply).not.toBeNull();
      expect(d.session.pausedUntil).toBeNull();
    });

    it('con varias sedes y sin cita, pregunta; la elegida manda', () => {
      const several = ctx({
        locations: [location(), location({ id: SEDE_2, name: 'Chacao' })],
        patients: [],
        appointments: [],
      });
      const ask = decideAssistant(fresh, taps('dxa:reception'), several);
      expect(titles(ask)).toEqual(['Altamira', 'Chacao']);
      const picked = decideAssistant(
        fresh,
        taps(`dxa:reception:s:${SEDE_2}`),
        several,
      );
      expect(picked.effect).toMatchObject({ locationId: SEDE_2 });
      expect(picked.session.locationId).toBe(SEDE_2);
    });
  });

  describe('lo que no se entiende', () => {
    it('la primera vez repite el menú; la segunda, recepción con el texto', () => {
      const first = decideAssistant(fresh, says('¿aceptan seguro?'), ctx());
      expect(first.session.misses).toBe(1);
      expect(titles(first)).toContain('Hablar con recepción');
      const second = decideAssistant(first.session, says('¿seguro?'), ctx());
      expect(MAX_MISSES).toBe(2);
      expect(second.effect).toMatchObject({
        kind: 'HANDOFF',
        reason: 'NOT_UNDERSTOOD',
        message: '¿seguro?',
      });
    });

    it('una acción entre medias o el silencio ponen la cuenta a cero', () => {
      const one = { ...fresh, misses: 1, lastSeenAt: NOW };
      expect(decideAssistant(one, taps('dxa:menu'), ctx()).session.misses).toBe(
        0,
      );
      const later = new Date(NOW.getTime() + SESSION_IDLE_MS + 1);
      expect(
        decideAssistant(one, says('zzz'), ctx({ now: later })).session.misses,
      ).toBe(1);
    });

    it('un botón propio que ya no existe vuelve al menú', () => {
      const d = decideAssistant(fresh, taps('dxa:otra-cosa'), ctx());
      expect(titles(d)).toContain('Confirmar mi cita');
    });
  });

  it('solo un botón con su prefijo es una elección', () => {
    const button = (payload: string) =>
      assistantInput({ type: 'BUTTON', payload, text: 'x' }, 'x').kind;
    expect(button('dxa:menu')).toBe('CHOICE');
    expect(button('OTRO')).toBe('TEXT');
    expect(
      assistantInput({ type: 'TEXT', text: 'dxa:menu' }, 'dxa:menu').kind,
    ).toBe('TEXT');
  });

  it('limita los mensajes por número y abre otra ventana al vencer', () => {
    let window: { startedAt: Date | null; count: number } = {
      startedAt: null,
      count: 0,
    };
    for (let i = 0; i < RATE_LIMIT; i += 1) {
      const next = nextRateWindow(window, NOW);
      expect(next.allowed).toBe(true);
      window = next;
    }
    expect(nextRateWindow(window, NOW).allowed).toBe(false);
    expect(
      nextRateWindow(window, new Date(NOW.getTime() + RATE_WINDOW_MS)),
    ).toMatchObject({ allowed: true, count: 1 });
  });

  it('el horario es de pared de la sede y no incluye el minuto final', () => {
    const { attention, timeZone } = location();
    const at = (iso: string) =>
      isWithinAttention(attention, timeZone, new Date(iso));
    expect(at('2026-10-07T13:00:00Z')).toBe(true); // 9:00
    expect(at('2026-10-07T12:59:59Z')).toBe(false);
    expect(at('2026-10-07T22:00:00Z')).toBe(false); // 18:00
  });

  it.each([
    [[1, 2, 3, 4, 5], 'de lunes a viernes'],
    [[0, 1, 2, 3, 4, 5, 6], 'todos los días'],
    [[0, 5, 6], 'de viernes a domingo'],
    [[5, 1, 3], 'lunes, miércoles y viernes'],
    [[6], 'sábado'],
  ])('días %j → %s', (days, text) => {
    const fmt = regionalFormat({ locale: 'es-VE', hourCycle: 'h12' });
    expect(attentionDaysText(days, fmt)).toBe(text);
  });

  it('los textos caben en los límites de Meta y de la tarea', () => {
    for (const title of Object.values(OPTION_TITLES)) {
      expect([...title].length).toBeLessThanOrEqual(20);
    }
    expect([...LIST_BUTTON].length).toBeLessThanOrEqual(20);
    expect([...ASSISTANT_FOOTER].length).toBeLessThanOrEqual(60);
    for (const title of Object.values(HANDOFF_TITLES)) {
      expect([...title].length).toBeLessThanOrEqual(120);
    }
  });
});
