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
  bookedText,
  confirmedText,
  defaultWelcome,
  movedText,
  outOfHoursText,
  requestedText,
  timeLabels,
  type AttentionHours,
  type HandoffReason,
  type TimeLabels,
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
/** Horas que se ofrecen para cambiar o pedir una cita. */
export const MAX_SLOTS = 5;
/** Filas de una lista de Meta. */
const MAX_ROWS = 10;
/** Topes de leads."fullName" e "interestReason". */
const MAX_LEAD_NAME = 120;
const MAX_LEAD_REASON = 60;

/** Lo que el asistente acaba de preguntar a un número desconocido. */
export type Awaiting = 'NAME' | 'REASON';

export interface AssistantSession {
  locationId: string | null;
  misses: number;
  lastSeenAt: Date | null;
  pausedUntil: Date | null;
  awaiting: Awaiting | null;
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

export interface AssistantAppointment extends TimeLabels {
  id: string;
  patientId: string;
  locationId: string;
  status: 'SCHEDULED' | 'CONFIRMED';
  start: Date;
  /** Ya no llega al aviso que pide la política de su sede (DX-279). */
  lateChange: boolean;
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
  /** El número vale para un prospecto y la clínica aún no tiene uno con él. */
  canCreateLead: boolean;
}

/** A quién, dónde y qué se pide. */
export interface AssistantBooking {
  patientId: string;
  location: AssistantLocation;
}

export type AssistantInput =
  | { kind: 'CHOICE'; id: string }
  /** `media`: imagen, audio…; `text` solo dice qué era. */
  | { kind: 'TEXT'; text: string; media?: boolean };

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
  /** Ofrecer horas para cambiar la cita: se contesta `slotsReply`. */
  | { kind: 'OFFER_SLOTS'; appointmentId: string; location: AssistantLocation }
  /** Moverla a esa hora, si sigue libre: `movedReply` o se ofrecen otras. */
  | {
      kind: 'MOVE';
      appointmentId: string;
      start: Date;
      location: AssistantLocation;
    }
  /** Pedir cita: los tipos de la reserva online (`typesReply`). */
  | ({ kind: 'OFFER_TYPES' } & AssistantBooking)
  /** Sus horas libres (`bookSlotsReply`). */
  | ({ kind: 'OFFER_BOOK_SLOTS'; typeId: string } & AssistantBooking)
  /** Reservarla, si sigue libre: `bookedReply` o se ofrecen otras. */
  | ({ kind: 'BOOK'; typeId: string; start: Date } & AssistantBooking)
  /** Un número desconocido dio su nombre: queda como prospecto. */
  | { kind: 'CREATE_LEAD'; locationId: string; fullName: string }
  /** …y después el motivo. */
  | { kind: 'LEAD_REASON'; reason: string }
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
  /** null = en pausa, o lo contesta quien aplica el efecto (los huecos). */
  reply: AssistantReply | null;
  effect: AssistantEffect;
}

const PREFIX = 'dxa:';
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const CHOICE_ID = new RegExp(
  `^${PREFIX}(menu|confirm|move|reception)(?::([pas]):(${UUID}))?$`,
);
/** Pedir cita: paciente, sede, tipo y hora, según se van eligiendo. */
const BOOK_ID = new RegExp(
  `^${PREFIX}book(?::p(${UUID}))?(?::s(${UUID}))?(?::t(${UUID}))?(?::m([0-9]{1,8}))?$`,
);
/** La cita y la hora elegida, en minutos desde la época. */
// Ocho cifras de minutos llegan al año 2160: más allá la fecha no es válida.
const SLOT_ID = new RegExp(`^${PREFIX}slot:(${UUID}):([0-9]{1,8})$`);

export const isAssistantChoiceId = (id: string): boolean =>
  id.startsWith(PREFIX);

export function assistantInput(
  content: InboundContent,
  text: string,
): AssistantInput {
  return content.type === 'BUTTON' && isAssistantChoiceId(content.payload)
    ? { kind: 'CHOICE', id: content.payload }
    : { kind: 'TEXT', text, media: content.type === 'OTHER' };
}

const ACTION = { CONFIRM: 'confirm', RESCHEDULE: 'move' } as const;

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
const MOVE_WORDS = new Set([
  normalizeText(OPTION_TITLES.RESCHEDULE),
  'cambiar',
  'cambiar cita',
  'cambiar la cita',
  'reagendar',
  'reprogramar',
]);
const BOOK_WORDS = new Set([
  normalizeText(OPTION_TITLES.BOOK),
  'pedir cita',
  'quiero una cita',
  'quiero pedir una cita',
  'necesito una cita',
  'agendar',
  'agendar cita',
  'agendar una cita',
  'reservar',
  'reservar cita',
  'reservar una cita',
]);
const RECEPTION_WORDS = new Set([
  normalizeText(OPTION_TITLES.RECEPTION),
  'recepcion',
]);

type Intent =
  | { kind: 'MENU' }
  | {
      kind: 'CONFIRM' | 'RESCHEDULE';
      patientId?: string;
      appointmentId?: string;
    }
  | { kind: 'SLOT'; appointmentId: string; start: Date }
  | {
      kind: 'BOOK';
      patientId?: string;
      locationId?: string;
      typeId?: string;
      start?: Date;
    }
  | { kind: 'RECEPTION'; locationId?: string }
  | { kind: 'UNKNOWN' };

function intentOf(input: AssistantInput): Intent {
  if (input.kind === 'CHOICE') {
    const slot = SLOT_ID.exec(input.id);
    if (slot) {
      return {
        kind: 'SLOT',
        appointmentId: slot[1],
        start: new Date(Number(slot[2]) * 60_000),
      };
    }
    const book = BOOK_ID.exec(input.id);
    if (book) {
      const [, patientId, locationId, typeId, minutes] = book;
      return {
        kind: 'BOOK',
        patientId,
        locationId,
        typeId,
        start: minutes ? new Date(Number(minutes) * 60_000) : undefined,
      };
    }
    const [, action, type, id] = CHOICE_ID.exec(input.id) ?? [];
    if (action === 'confirm' || action === 'move') {
      return {
        kind: action === 'confirm' ? 'CONFIRM' : 'RESCHEDULE',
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
  if (MOVE_WORDS.has(text)) return { kind: 'RESCHEDULE' };
  if (BOOK_WORDS.has(text)) return { kind: 'BOOK' };
  if (RECEPTION_WORDS.has(text)) return { kind: 'RECEPTION' };
  return { kind: 'UNKNOWN' };
}

const cut = (text: string, max: number): string => {
  const chars = [...text];
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : text;
};

/** Lo que un número desconocido escribe como nombre; null si no lo parece. */
export function leadName(text: string): string | null {
  const name = text
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^(me llamo|mi nombre es|soy)\s+/iu, '');
  return /^\p{L}[\p{L}\p{M}'’.\- ]*$/u.test(name) &&
    [...name].length >= 2 &&
    [...name].length <= MAX_LEAD_NAME
    ? name
    : null;
}

/** El motivo, en una línea y recortado; null si no dice nada. */
export function leadReason(text: string): string | null {
  const reason = text.replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim();
  return (reason.match(/\p{L}/gu)?.length ?? 0) >= 2
    ? cut(reason, MAX_LEAD_REASON)
    : null;
}

const bookId = (b: {
  patientId?: string;
  locationId?: string;
  typeId?: string;
  start?: Date;
}): string =>
  [
    `${PREFIX}book`,
    ...(b.patientId ? [`p${b.patientId}`] : []),
    ...(b.locationId ? [`s${b.locationId}`] : []),
    ...(b.typeId ? [`t${b.typeId}`] : []),
    ...(b.start ? [`m${b.start.getTime() / 60_000}`] : []),
  ].join(':');

/** Una fila con el nombre entero en la descripción si no cabe en el título. */
const named = (id: string, name: string): AssistantChoice => ({
  id,
  title: cut(name, 24),
  ...([...name].length > 24 ? { description: cut(name, 72) } : {}),
});

/** Los tipos de cita que se pueden pedir (el resto, con recepción). */
export const typesReply = (
  { patientId, location }: AssistantBooking,
  types: readonly { id: string; name: string }[],
): AssistantReply =>
  types.length === 0
    ? { body: TEXTS.noTypes, choices: [RECEPTION_CHOICE, MENU_CHOICE] }
    : {
        body: TEXTS.pickType,
        choices: [
          ...types
            .slice(0, MAX_ROWS - 1)
            .map((t) =>
              named(
                bookId({ patientId, locationId: location.id, typeId: t.id }),
                t.name,
              ),
            ),
          RECEPTION_CHOICE,
        ],
      };

/** Las horas libres para pedir una cita (como mucho `MAX_SLOTS`). */
export const bookSlotsReply = (
  { patientId, location, typeId }: AssistantBooking & { typeId: string },
  starts: readonly Date[],
  gone = false,
): AssistantReply =>
  timesReply(
    (start) => bookId({ patientId, locationId: location.id, typeId, start }),
    starts,
    location,
    { gone, none: TEXTS.noBookSlots },
  );

export const bookedReply = (
  start: Date,
  location: AssistantLocation,
  status: 'BOOKED' | 'REQUESTED',
): AssistantReply => ({
  body: (status === 'BOOKED' ? bookedText : requestedText)({
    ...timeLabels(start, location),
    place: location.name,
  }),
  choices: [MENU_CHOICE],
});

/** Las horas libres para cambiar una cita (como mucho `MAX_SLOTS`). */
export const slotsReply = (
  appointmentId: string,
  starts: readonly Date[],
  location: AssistantLocation,
  gone = false,
): AssistantReply =>
  timesReply(
    (start) => `${PREFIX}slot:${appointmentId}:${start.getTime() / 60_000}`,
    starts,
    location,
    { gone, none: TEXTS.noSlots },
  );

function timesReply(
  idOf: (start: Date) => string,
  starts: readonly Date[],
  location: AssistantLocation,
  { gone, none }: { gone: boolean; none: string },
): AssistantReply {
  if (starts.length === 0) {
    return { body: none, choices: [RECEPTION_CHOICE, MENU_CHOICE] };
  }
  return {
    body: gone ? TEXTS.slotGone : TEXTS.pickSlot,
    choices: [
      ...starts.slice(0, MAX_SLOTS).map((start) => {
        const t = timeLabels(start, location);
        return {
          id: idOf(start),
          title: cut(`${t.shortDateLabel}, ${t.timeLabel}`, 24),
          description: cut(`${t.dateLabel}, ${t.timeLabel}`, 72),
        };
      }),
      RECEPTION_CHOICE,
    ],
  };
}

export const movedReply = (
  start: Date,
  location: AssistantLocation,
): AssistantReply => ({
  body: movedText({ ...timeLabels(start, location), place: location.name }),
  choices: [MENU_CHOICE],
});

/** La cita cambió entre medias (cancelada, ya empezó…). */
export const notMovedReply = (): AssistantReply => ({
  body: TEXTS.notMoved,
  choices: [RECEPTION_CHOICE, MENU_CHOICE],
});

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
  const alive =
    previous.lastSeenAt !== null &&
    now.getTime() - previous.lastSeenAt.getTime() <= SESSION_IDLE_MS;
  const session: AssistantSession = {
    locationId: byId(previous.locationId)?.id ?? null,
    misses: alive ? previous.misses : 0,
    lastSeenAt: now,
    pausedUntil: null,
    awaiting: null,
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
    about?: AssistantAppointment,
  ): AssistantDecision => {
    const inHours = isWithinAttention(chosen.attention, chosen.timeZone, now);
    const appointment =
      about ??
      (nextAppointment?.locationId === chosen.id ? nextAppointment : null);
    const body =
      reason === 'LATE_CHANGE'
        ? `${TEXTS.lateChange}\n\n${TEXTS.handoff}`
        : TEXTS.handoff;
    return {
      session: {
        ...session,
        misses: 0,
        locationId: chosen.id,
        pausedUntil: new Date(now.getTime() + PAUSE_MS),
      },
      reply: {
        body: inHours
          ? body
          : `${body}\n\n${outOfHoursText(chosen.attention, chosen.locale, chosen.hourCycle)}`,
        choices: [],
      },
      effect: {
        kind: 'HANDOFF',
        reason,
        locationId: chosen.id,
        patientId: about?.patientId ?? patient?.id ?? null,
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

  const offered = (option: AssistantOption) =>
    (location ? [location] : [...locations]).some((l) =>
      l.options.includes(option),
    );
  /** El aviso de que recepción está fuera de su horario, si lo está. */
  const closed = (l: AssistantLocation): string =>
    isWithinAttention(l.attention, l.timeZone, now)
      ? ''
      : `\n\n${outOfHoursText(l.attention, l.locale, l.hourCycle)}`;
  /** Las sedes en las que se puede pedir cita, sea cual sea la suya. */
  const bookable = locations.filter((l) => l.options.includes('BOOK'));
  const menu = (): AssistantDecision => {
    const greeting = location?.welcomeText ?? defaultWelcome(ctx.clinicName);
    return respond(`${greeting}${location ? closed(location) : ''}`, [
      ...(offered('CONFIRM')
        ? [{ id: `${PREFIX}confirm`, title: OPTION_TITLES.CONFIRM }]
        : []),
      ...(offered('RESCHEDULE')
        ? [{ id: `${PREFIX}move`, title: OPTION_TITLES.RESCHEDULE }]
        : []),
      ...(bookable.length > 0
        ? [{ id: bookId({}), title: OPTION_TITLES.BOOK }]
        : []),
      RECEPTION_CHOICE,
    ]);
  };

  /** Lo contesta quien aplica el efecto. */
  const later = (effect: AssistantEffect): AssistantDecision => ({
    session: { ...session, misses: 0 },
    reply: null,
    effect,
  });

  const describe = (a: AssistantAppointment) => ({
    dateLabel: a.dateLabel,
    timeLabel: a.timeLabel,
    place: byId(a.locationId)?.name ?? ctx.clinicName,
  });

  /**
   * Quién es: el único de ese teléfono, el elegido (`pickedId`) o la pregunta
   * (null = nadie). Solo nombres de pila, y de TODOS: ni quién tiene cita ni
   * apellidos.
   */
  const whoIs = (
    pickedId: string | undefined,
    idOf: (patientId: string) => string,
  ): string | null | AssistantDecision => {
    const who = patient?.id ?? ctx.patients.find((p) => p.id === pickedId)?.id;
    if (who || ctx.patients.length === 0) return who ?? null;
    const titles = ctx.patients.map((p) => cut(p.firstName, 24));
    const repeated = new Set(titles.map(normalizeText)).size < titles.length;
    if (repeated || ctx.patients.length >= MAX_ROWS) {
      return handoff('AMBIGUOUS', location ?? locations[0]);
    }
    return respond(TEXTS.pickPatient, [
      ...ctx.patients.map((p, i) => ({ id: idOf(p.id), title: titles[i] })),
      RECEPTION_CHOICE,
    ]);
  };

  /**
   * Sus citas para confirmar o cambiar (al menos una), o lo que hay que
   * contestar antes: quién es, que no hay ninguna o que lo ve recepción.
   */
  const appointmentsFor = (
    option: 'CONFIRM' | 'RESCHEDULE',
    picked: { patientId?: string; appointmentId?: string },
  ): AssistantAppointment[] | AssistantDecision => {
    const available = ctx.appointments.filter((a) =>
      byId(a.locationId)?.options.includes(option),
    );
    const one = available.find((a) => a.id === picked.appointmentId);
    if (one) return [one];
    const who = whoIs(
      picked.patientId,
      (id) => `${PREFIX}${ACTION[option]}:p:${id}`,
    );
    if (who !== null && typeof who !== 'string') return who;
    const own = available.filter((a) => a.patientId === who);
    return own.length > 0
      ? own
      : respond(TEXTS.noAppointment, [RECEPTION_CHOICE, MENU_CHOICE]);
  };

  const pickAppointment = (
    option: 'CONFIRM' | 'RESCHEDULE',
    body: string,
    own: readonly AssistantAppointment[],
  ): AssistantDecision =>
    respond(body, [
      ...own.slice(0, MAX_ROWS - 1).map((a) => ({
        id: `${PREFIX}${ACTION[option]}:a:${a.id}`,
        title: cut(`${a.shortDateLabel}, ${a.timeLabel}`, 24),
        description: cut(describe(a).place, 72),
      })),
      RECEPTION_CHOICE,
    ]);

  /**
   * Pedir cita: quién, dónde y, si es paciente, qué tipo y a qué hora. Un
   * número desconocido deja su nombre y el motivo (prospecto, DX-556); si ya
   * los dejó o su número no vale para uno, lo atiende recepción.
   */
  const book = (
    picked: Extract<Intent, { kind: 'BOOK' }>,
  ): AssistantDecision => {
    if (bookable.length === 0) return menu();
    const who = whoIs(picked.patientId, (id) => bookId({ patientId: id }));
    if (who !== null && typeof who !== 'string') return who;
    const chosen =
      bookable.find((l) => l.id === picked.locationId) ??
      (bookable.length === 1 ? bookable[0] : null);
    if (!chosen) {
      return respond(
        TEXTS.pickBookLocation,
        bookable
          .slice(0, MAX_ROWS)
          .map((l) =>
            named(
              bookId({ patientId: who ?? undefined, locationId: l.id }),
              l.name,
            ),
          ),
      );
    }
    if (who === null) {
      if (!ctx.canCreateLead) return handoff('BOOK', chosen);
      const asked = respond(TEXTS.askName, []);
      return {
        ...asked,
        session: { ...asked.session, locationId: chosen.id, awaiting: 'NAME' },
      };
    }
    const target = { patientId: who, location: chosen };
    const { typeId, start } = picked;
    if (!typeId) return later({ kind: 'OFFER_TYPES', ...target });
    if (!start) return later({ kind: 'OFFER_BOOK_SLOTS', typeId, ...target });
    // Pulsó dos veces la misma hora: ya está hecho.
    const done = ctx.appointments.some(
      (a) =>
        a.patientId === who &&
        a.locationId === chosen.id &&
        a.start.getTime() === start.getTime(),
    );
    if (done) {
      const { body, choices } = bookedReply(start, chosen, 'BOOKED');
      return respond(body, choices);
    }
    return later({ kind: 'BOOK', typeId, start, ...target });
  };

  /** La respuesta de un número desconocido a lo que se le preguntó. */
  const answered = (
    awaiting: Awaiting,
    written: string,
    chosen: AssistantLocation,
  ): AssistantDecision => {
    const again = (body: string): AssistantDecision => {
      const misses = session.misses + 1;
      if (misses >= MAX_MISSES) return handoff('BOOK', chosen);
      const asked = respond(body, []);
      return { ...asked, session: { ...asked.session, misses, awaiting } };
    };
    if (awaiting === 'REASON') {
      const reason = leadReason(written);
      return reason
        ? respond(`${TEXTS.leadTaken}${closed(chosen)}`, [MENU_CHOICE], {
            kind: 'LEAD_REASON',
            reason,
          })
        : again(TEXTS.reasonAgain);
    }
    // Entre medias recepción lo dio de alta.
    if (!ctx.canCreateLead) return handoff('BOOK', chosen);
    const fullName = leadName(written);
    if (!fullName) return again(TEXTS.nameAgain);
    const asked = respond(TEXTS.askReason, [], {
      kind: 'CREATE_LEAD',
      locationId: chosen.id,
      fullName,
    });
    return { ...asked, session: { ...asked.session, awaiting: 'REASON' } };
  };

  const intent = intentOf(input);
  switch (intent.kind) {
    case 'MENU':
      return menu();

    case 'BOOK':
      return book(intent);

    case 'UNKNOWN': {
      const asking = alive ? previous.awaiting : null;
      const chosen = bookable.find((l) => l.id === previous.locationId);
      if (asking && chosen && text !== null && ctx.patients.length === 0) {
        const media = input.kind === 'TEXT' && input.media;
        return answered(asking, media ? '' : text, chosen);
      }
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
        locations
          .slice(0, MAX_ROWS)
          .map((l) => named(`${PREFIX}reception:s:${l.id}`, l.name)),
      );
    }

    case 'CONFIRM': {
      if (!offered('CONFIRM')) return menu();
      const own = appointmentsFor('CONFIRM', intent);
      if (!Array.isArray(own)) return own;
      const pending = own.filter((a) => a.status === 'SCHEDULED');
      if (pending.length === 0) {
        return respond(alreadyConfirmedText(describe(own[0])), [MENU_CHOICE]);
      }
      if (pending.length > 1) {
        return pickAppointment('CONFIRM', TEXTS.pickAppointment, pending);
      }
      return respond(confirmedText(describe(pending[0])), [MENU_CHOICE], {
        kind: 'CONFIRM',
        appointmentId: pending[0].id,
        fallback: {
          body: TEXTS.notConfirmed,
          choices: [RECEPTION_CHOICE, MENU_CHOICE],
        },
      });
    }

    case 'RESCHEDULE': {
      if (!offered('RESCHEDULE')) return menu();
      const own = appointmentsFor('RESCHEDULE', intent);
      if (!Array.isArray(own)) return own;
      if (own.length > 1) {
        return pickAppointment('RESCHEDULE', TEXTS.pickAppointmentToMove, own);
      }
      const chosen = byId(own[0].locationId)!;
      if (own[0].lateChange) return handoff('LATE_CHANGE', chosen, own[0]);
      return later({
        kind: 'OFFER_SLOTS',
        appointmentId: own[0].id,
        location: chosen,
      });
    }

    case 'SLOT': {
      // Una cita de ese teléfono, en una sede que deja cambiarlas.
      const target = ctx.appointments.find(
        (a) =>
          a.id === intent.appointmentId &&
          byId(a.locationId)?.options.includes('RESCHEDULE'),
      );
      if (!target) {
        const { body, choices } = notMovedReply();
        return respond(body, choices);
      }
      const chosen = byId(target.locationId)!;
      if (target.lateChange) return handoff('LATE_CHANGE', chosen, target);
      return later({
        kind: 'MOVE',
        appointmentId: target.id,
        start: intent.start,
        location: chosen,
      });
    }
  }
}
