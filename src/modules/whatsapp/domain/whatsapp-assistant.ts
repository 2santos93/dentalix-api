import type { HourCycle } from '../../../shared/format/regional-format';
import {
  civilDateIn,
  civilWeekday,
  wallMillisOfDay,
} from '../../../shared/time/civil-day';
import {
  OPTION_TITLES,
  TEXTS,
  alreadyConfirmedText,
  confirmedText,
  defaultWelcome,
  outOfHoursText,
  type AttentionHours,
  type HandoffReason,
} from './whatsapp-assistant-texts';
import type { InboundContent } from './whatsapp-webhook-payload';

/**
 * DX-575: el asistente de WhatsApp, sin IA. Función pura: con la conversación,
 * lo que llegó y lo que la clínica sabe de ese teléfono, decide qué contestar
 * y qué efecto pedir. No lee la base ni envía nada.
 *
 * Los ids de los botones son autocontenidos (`dxa:…`) y NUNCA se creen: lo
 * que nombran se busca en el contexto de ese teléfono, así que un id
 * inventado o viejo no da acceso a nada.
 */

export const ASSISTANT_OPTIONS = ['CONFIRM', 'RESCHEDULE', 'BOOK'] as const;
export type AssistantOption = (typeof ASSISTANT_OPTIONS)[number];

/** Con más silencio que esto, la conversación empieza de nuevo. */
export const SESSION_IDLE_MS = 30 * 60_000;
/** Tras pasar a recepción, sin respuestas automáticas. */
export const PAUSE_MS = 24 * 60 * 60_000;
/** Al segundo mensaje seguido que no se entiende, recepción. */
export const MAX_MISSES = 2;
/** Límite por número: mensajes atendidos por ventana. */
export const RATE_LIMIT = 20;
export const RATE_WINDOW_MS = 10 * 60_000;
/** Filas de una lista de Meta. */
const MAX_ROWS = 10;

export interface AssistantSession {
  locationId: string | null;
  misses: number;
  lastSeenAt: Date | null;
  pausedUntil: Date | null;
}

export interface AssistantLocation {
  id: string;
  name: string;
  timeZone: string;
  locale: string;
  hourCycle: HourCycle;
  welcomeText: string | null;
  options: readonly AssistantOption[];
  attention: AttentionHours;
}

export interface AssistantAppointment {
  id: string;
  patientId: string;
  locationId: string;
  status: 'SCHEDULED' | 'CONFIRMED';
  /** «martes 20 de octubre», en la zona de la sede. */
  dateLabel: string;
  /** «mar 20 oct», para el título de una fila (24 caracteres). */
  shortDateLabel: string;
  timeLabel: string;
}

export interface AssistantContext {
  now: Date;
  clinicName: string;
  /** Sedes con el asistente activo, en orden estable. */
  locations: readonly AssistantLocation[];
  /** Pacientes de ese teléfono (suyos o de quien recibe sus avisos). */
  patients: readonly { id: string; firstName: string }[];
  /** Sus citas próximas en sedes con el asistente, por fecha. */
  appointments: readonly AssistantAppointment[];
}

export type AssistantInput =
  { kind: 'CHOICE'; id: string } | { kind: 'TEXT'; text: string };

export interface AssistantChoice {
  id: string;
  title: string;
  description?: string;
}

export interface AssistantReply {
  body: string;
  choices: AssistantChoice[];
}

export type AssistantEffect =
  | { kind: 'NONE' }
  /** Si la cita ya no se puede confirmar se contesta `fallback`. */
  | { kind: 'CONFIRM'; appointmentId: string; fallback: AssistantReply }
  | {
      kind: 'HANDOFF';
      reason: HandoffReason;
      locationId: string;
      patientId: string | null;
      appointmentId: string | null;
      /** Lo que escribió, para recepción (nunca el título de un botón). */
      message: string | null;
    };

export interface AssistantDecision {
  session: AssistantSession;
  /** null = no se contesta (en pausa). */
  reply: AssistantReply | null;
  effect: AssistantEffect;
}

const PREFIX = 'dxa:';
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const CHOICE_ID = new RegExp(
  `^${PREFIX}(menu|confirm|reception)(?::([pas]):(${UUID}))?$`,
);

export const isAssistantChoiceId = (id: string): boolean =>
  id.startsWith(PREFIX);

export function assistantInput(
  content: InboundContent,
  text: string,
): AssistantInput {
  return content.type === 'BUTTON' && isAssistantChoiceId(content.payload)
    ? { kind: 'CHOICE', id: content.payload }
    : { kind: 'TEXT', text };
}

const MENU_CHOICE: AssistantChoice = {
  id: `${PREFIX}menu`,
  title: OPTION_TITLES.MENU,
};
const RECEPTION_CHOICE: AssistantChoice = {
  id: `${PREFIX}reception`,
  title: OPTION_TITLES.RECEPTION,
};

/** Sin mayúsculas, acentos ni signos: para comparar lo que se escribe. */
export function normalizeText(text: string): string {
  return text
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

const GREETINGS = new Set([
  'hola',
  'holaa',
  'hola buenas',
  'hola buenos dias',
  'hola buenas tardes',
  'hola buenas noches',
  'buenas',
  'buenos dias',
  'buen dia',
  'buenas tardes',
  'buenas noches',
  'menu',
  'inicio',
  'ayuda',
  normalizeText(OPTION_TITLES.MENU),
]);
const CONFIRM_WORDS = new Set([
  normalizeText(OPTION_TITLES.CONFIRM),
  'confirmar',
  'confirmo',
  'confirmar cita',
]);
const RECEPTION_WORDS = new Set([
  normalizeText(OPTION_TITLES.RECEPTION),
  'recepcion',
]);

type Intent =
  | { kind: 'MENU' }
  | { kind: 'CONFIRM'; patientId?: string; appointmentId?: string }
  | { kind: 'RECEPTION'; locationId?: string }
  | { kind: 'UNKNOWN' };

function intentOf(input: AssistantInput): Intent {
  if (input.kind === 'CHOICE') {
    const [, action, type, id] = CHOICE_ID.exec(input.id) ?? [];
    if (action === 'confirm') {
      return {
        kind: 'CONFIRM',
        ...(type === 'p' ? { patientId: id } : {}),
        ...(type === 'a' ? { appointmentId: id } : {}),
      };
    }
    if (action === 'reception') {
      return { kind: 'RECEPTION', ...(type === 's' ? { locationId: id } : {}) };
    }
    // Un botón propio que ya no existe: se vuelve al menú.
    return { kind: 'MENU' };
  }
  const text = normalizeText(input.text);
  if (GREETINGS.has(text)) return { kind: 'MENU' };
  if (CONFIRM_WORDS.has(text)) return { kind: 'CONFIRM' };
  if (RECEPTION_WORDS.has(text)) return { kind: 'RECEPTION' };
  return { kind: 'UNKNOWN' };
}

const cut = (text: string, max: number): string => {
  const chars = [...text];
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : text;
};

export function isWithinAttention(
  hours: AttentionHours,
  timeZone: string,
  now: Date,
): boolean {
  if (!hours.days.includes(civilWeekday(civilDateIn(now, timeZone)))) {
    return false;
  }
  const minute = Math.floor(wallMillisOfDay(now, timeZone) / 60_000);
  return minute >= hours.fromMinute && minute < hours.untilMinute;
}

/** El límite por número: la ventana siguiente y si este mensaje pasa. */
export function nextRateWindow(
  window: { startedAt: Date | null; count: number },
  now: Date,
): { startedAt: Date; count: number; allowed: boolean } {
  const current =
    window.startedAt !== null &&
    now.getTime() - window.startedAt.getTime() < RATE_WINDOW_MS;
  const startedAt = current ? window.startedAt! : now;
  // El contador se queda en el tope + 1: no crece sin fin.
  const count = Math.min((current ? window.count : 0) + 1, RATE_LIMIT + 1);
  return { startedAt, count, allowed: count <= RATE_LIMIT };
}

export function decideAssistant(
  previous: AssistantSession,
  input: AssistantInput,
  ctx: AssistantContext,
): AssistantDecision {
  const { now, locations } = ctx;
  const byId = (id: string | null | undefined) =>
    locations.find((l) => l.id === id) ?? null;
  const patient = ctx.patients.length === 1 ? ctx.patients[0] : null;
  const nextAppointment = patient
    ? (ctx.appointments.find((a) => a.patientId === patient.id) ?? null)
    : null;
  /** La sede de su cita, la que eligió o la única; null = hay que preguntar. */
  const location =
    byId(nextAppointment?.locationId) ??
    byId(previous.locationId) ??
    (locations.length === 1 ? locations[0] : null);
  const session: AssistantSession = {
    locationId: byId(previous.locationId)?.id ?? null,
    misses:
      previous.lastSeenAt &&
      now.getTime() - previous.lastSeenAt.getTime() <= SESSION_IDLE_MS
        ? previous.misses
        : 0,
    lastSeenAt: now,
    pausedUntil: null,
  };
  const text = input.kind === 'TEXT' ? input.text : null;

  const respond = (
    body: string,
    choices: AssistantChoice[],
    effect: AssistantEffect = { kind: 'NONE' },
  ): AssistantDecision => ({
    session: { ...session, misses: 0 },
    reply: { body, choices },
    effect,
  });

  const handoff = (
    reason: HandoffReason,
    chosen: AssistantLocation,
  ): AssistantDecision => {
    const inHours = isWithinAttention(chosen.attention, chosen.timeZone, now);
    const appointment =
      nextAppointment?.locationId === chosen.id ? nextAppointment : null;
    return {
      session: {
        ...session,
        misses: 0,
        locationId: chosen.id,
        pausedUntil: new Date(now.getTime() + PAUSE_MS),
      },
      reply: {
        body: inHours
          ? TEXTS.handoff
          : `${TEXTS.handoff}\n\n${outOfHoursText(chosen.attention, chosen.locale, chosen.hourCycle)}`,
        choices: [],
      },
      effect: {
        kind: 'HANDOFF',
        reason,
        locationId: chosen.id,
        patientId: patient?.id ?? null,
        appointmentId: appointment?.id ?? null,
        message: reason === 'REQUESTED' ? null : text,
      },
    };
  };

  // En pausa: recepción ya tiene la conversación. Lo que escriba le llega.
  if (previous.pausedUntil && previous.pausedUntil > now) {
    const chosen = location ?? locations[0];
    return {
      session: { ...session, pausedUntil: previous.pausedUntil },
      reply: null,
      effect:
        text === null
          ? { kind: 'NONE' }
          : {
              kind: 'HANDOFF',
              reason: 'REQUESTED',
              locationId: chosen.id,
              patientId: patient?.id ?? null,
              appointmentId:
                nextAppointment?.locationId === chosen.id
                  ? nextAppointment.id
                  : null,
              message: text,
            },
    };
  }

  const confirmOffered = (location ? [location] : [...locations]).some((l) =>
    l.options.includes('CONFIRM'),
  );
  const menu = (): AssistantDecision => {
    const greeting = location?.welcomeText ?? defaultWelcome(ctx.clinicName);
    const closed =
      location && !isWithinAttention(location.attention, location.timeZone, now)
        ? `\n\n${outOfHoursText(location.attention, location.locale, location.hourCycle)}`
        : '';
    return respond(`${greeting}${closed}`, [
      ...(confirmOffered
        ? [{ id: `${PREFIX}confirm`, title: OPTION_TITLES.CONFIRM }]
        : []),
      RECEPTION_CHOICE,
    ]);
  };

  const intent = intentOf(input);
  switch (intent.kind) {
    case 'MENU':
      return menu();

    case 'UNKNOWN': {
      const misses = session.misses + 1;
      if (misses >= MAX_MISSES) {
        return handoff('NOT_UNDERSTOOD', location ?? locations[0]);
      }
      const shown = menu();
      return { ...shown, session: { ...shown.session, misses } };
    }

    case 'RECEPTION': {
      const chosen = byId(intent.locationId) ?? location;
      if (chosen) return handoff('REQUESTED', chosen);
      return respond(
        TEXTS.pickLocation,
        locations.slice(0, MAX_ROWS).map((l) => ({
          id: `${PREFIX}reception:s:${l.id}`,
          title: cut(l.name, 24),
          // El nombre entero si no cabe en el título.
          ...([...l.name].length > 24 ? { description: cut(l.name, 72) } : {}),
        })),
      );
    }

    case 'CONFIRM': {
      if (!confirmOffered) return menu();
      const picked = ctx.appointments.find(
        (a) => a.id === intent.appointmentId,
      );
      const who = picked
        ? picked.patientId
        : (patient?.id ??
          ctx.patients.find((p) => p.id === intent.patientId)?.id);
      if (!who && ctx.patients.length > 1) {
        // Solo nombres de pila, y de TODOS: ni quién tiene cita ni apellidos.
        const titles = ctx.patients.map((p) => cut(p.firstName, 24));
        const repeated =
          new Set(titles.map(normalizeText)).size < titles.length;
        if (repeated || ctx.patients.length >= MAX_ROWS) {
          return handoff('AMBIGUOUS', location ?? locations[0]);
        }
        return respond(TEXTS.pickPatient, [
          ...ctx.patients.map((p, i) => ({
            id: `${PREFIX}confirm:p:${p.id}`,
            title: titles[i],
          })),
          RECEPTION_CHOICE,
        ]);
      }
      const describe = (a: AssistantAppointment) => ({
        dateLabel: a.dateLabel,
        timeLabel: a.timeLabel,
        place: byId(a.locationId)?.name ?? ctx.clinicName,
      });
      const own = picked
        ? [picked]
        : ctx.appointments.filter(
            (a) =>
              a.patientId === who &&
              byId(a.locationId)?.options.includes('CONFIRM'),
          );
      if (own.length === 0) {
        return respond(TEXTS.noAppointment, [RECEPTION_CHOICE, MENU_CHOICE]);
      }
      const pending = own.filter((a) => a.status === 'SCHEDULED');
      if (pending.length === 0) {
        return respond(alreadyConfirmedText(describe(own[0])), [MENU_CHOICE]);
      }
      if (pending.length === 1) {
        return respond(confirmedText(describe(pending[0])), [MENU_CHOICE], {
          kind: 'CONFIRM',
          appointmentId: pending[0].id,
          fallback: {
            body: TEXTS.notConfirmed,
            choices: [RECEPTION_CHOICE, MENU_CHOICE],
          },
        });
      }
      return respond(TEXTS.pickAppointment, [
        ...pending.slice(0, MAX_ROWS - 1).map((a) => ({
          id: `${PREFIX}confirm:a:${a.id}`,
          title: cut(`${a.shortDateLabel}, ${a.timeLabel}`, 24),
          description: cut(describe(a).place, 72),
        })),
        RECEPTION_CHOICE,
      ]);
    }
  }
}
