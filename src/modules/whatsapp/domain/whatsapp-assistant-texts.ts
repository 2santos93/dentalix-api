import {
  regionalFormat,
  type HourCycle,
  type RegionalFormat,
} from '../../../shared/format/regional-format';
import { minuteText } from '../../../shared/format/minute-text';
import { civilDateIn, civilWeekday } from '../../../shared/time/civil-day';

/**
 * DX-575: todos los textos del asistente de WhatsApp, en un solo sitio. Nunca
 * llevan apellidos, importes ni datos clínicos: el teléfono no prueba quién
 * escribe.
 */

/** Pie de todos sus mensajes (Meta admite 60 caracteres). */
export const ASSISTANT_FOOTER = 'Asistente automático';
/** Botón que abre una lista (Meta admite 20 caracteres). */
export const LIST_BUTTON = 'Ver opciones';

export const OPTION_TITLES = {
  CONFIRM: 'Confirmar mi cita',
  RESCHEDULE: 'Cambiar mi cita',
  BOOK: 'Pedir una cita',
  RECEPTION: 'Hablar con recepción',
  MENU: 'Volver al menú',
} as const;

export const HANDOFF_TITLES = {
  REQUESTED: 'Contestar por WhatsApp: pide hablar con recepción',
  NOT_UNDERSTOOD: 'Contestar por WhatsApp: el asistente no entendió su mensaje',
  LATE_CHANGE: 'Contestar por WhatsApp: quiere cambiar su cita con poco aviso',
  AMBIGUOUS: 'Contestar por WhatsApp: el asistente no pudo saber quién escribe',
  BOOK: 'Contestar por WhatsApp: quiere pedir una cita',
} as const;
export type HandoffReason = keyof typeof HANDOFF_TITLES;

export const defaultWelcome = (clinicName: string): string =>
  `¡Hola! Soy el asistente automático de ${clinicName}. ¿En qué te ayudo?`;

export const TEXTS = {
  noAppointment:
    'No encuentro ninguna cita próxima con este número. Si crees que es un error, habla con recepción.',
  pickPatient: '¿Para quién es la cita?',
  pickAppointment: '¿Qué cita quieres confirmar?',
  pickAppointmentToMove: '¿Qué cita quieres cambiar?',
  pickSlot: 'Estas son las próximas horas libres. ¿Cuál te viene bien?',
  slotGone: 'Esa hora ya no está libre. Estas son las que quedan:',
  noSlots:
    'Ahora mismo no encuentro horas libres para cambiar tu cita. Recepción puede ayudarte.',
  notMoved:
    'No he podido cambiar tu cita porque acaba de cambiar. Recepción puede ayudarte.',
  lateChange:
    'Falta poco para tu cita y desde aquí ya no se puede cambiar. Tu cita sigue como estaba.',
  pickLocation: '¿Con qué sede quieres hablar?',
  pickBookLocation: '¿En qué sede quieres la cita?',
  pickType: '¿Qué tipo de cita necesitas?',
  noTypes:
    'Ahora mismo no puedo darte cita desde aquí. Recepción puede ayudarte.',
  noBookSlots:
    'Ahora mismo no encuentro horas libres para esa cita. Recepción puede ayudarte.',
  askName:
    'Para pedir tu cita, escríbeme tu nombre y apellido. Se los pasaré a recepción.',
  nameAgain: 'No he entendido el nombre. Escríbeme solo tu nombre y apellido.',
  askReason:
    'Gracias. ¿Cuál es el motivo de la cita? Escríbelo en pocas palabras.',
  reasonAgain: 'Escríbeme en pocas palabras el motivo de la cita.',
  leadTaken:
    'Listo, ya tenemos tu solicitud. Recepción te escribirá por WhatsApp para darte cita.',
  notConfirmed:
    'No he podido confirmar tu cita porque acaba de cambiar. Recepción puede ayudarte.',
  handoff:
    'Aviso a recepción: una persona te escribirá por WhatsApp en cuanto pueda. Si quieres, escribe aquí lo que necesitas y se lo hago llegar.',
} as const;

/** La hora de una cita como se le dice al paciente, en la zona de su sede. */
export interface TimeLabels {
  /** «martes 20 de octubre». */
  dateLabel: string;
  /** «mar 20 oct», para el título de una fila (24 caracteres). */
  shortDateLabel: string;
  timeLabel: string;
}

export function timeLabels(
  start: Date,
  sede: { timeZone: string; locale: string; hourCycle: HourCycle },
): TimeLabels {
  const fmt = regionalFormat(sede);
  const day = civilDateIn(start, sede.timeZone);
  const weekday = fmt.weekdayName(civilWeekday(day)).slice(0, 3);
  return {
    dateLabel: fmt.civilLongDate(day, { year: false }),
    shortDateLabel: `${weekday} ${fmt.dayMonth(start, sede.timeZone)}`,
    timeLabel: fmt.time(start, sede.timeZone),
  };
}

const when = (a: { dateLabel: string; timeLabel: string; place: string }) =>
  `${a.dateLabel}, ${a.timeLabel}, en ${a.place}`;

export const confirmedText = (a: Parameters<typeof when>[0]): string =>
  `Listo, tu cita queda confirmada: ${when(a)}. ¡Te esperamos!`;
export const alreadyConfirmedText = (a: Parameters<typeof when>[0]): string =>
  `Tu cita ya está confirmada: ${when(a)}. ¡Te esperamos!`;

export const movedText = (a: Parameters<typeof when>[0]): string =>
  `Listo, tu cita queda cambiada: ${when(a)}. ¡Te esperamos!`;

export const bookedText = (a: Parameters<typeof when>[0]): string =>
  `Listo, tu cita queda reservada: ${when(a)}. ¡Te esperamos!`;
export const requestedText = (a: Parameters<typeof when>[0]): string =>
  `Listo, hemos recibido tu solicitud de cita: ${when(a)}. Aún no está reservada: recepción te la confirmará.`;

/** Horario de atención de recepción: días 0 (domingo) a 6, minutos de pared. */
export interface AttentionHours {
  days: readonly number[];
  fromMinute: number;
  untilMinute: number;
}

/** «todos los días», «de lunes a viernes» o «lunes, miércoles y viernes». */
export function attentionDaysText(
  days: readonly number[],
  fmt: RegionalFormat,
): string {
  // La semana empieza en lunes.
  const order = [...new Set(days)]
    .map((d) => (d + 6) % 7)
    .sort((a, b) => a - b);
  if (order.length === 7) return 'todos los días';
  const names = order.map((d) => fmt.weekdayName((d + 1) % 7));
  const last = names[names.length - 1];
  const contiguous = order.every((d, i) => i === 0 || d === order[i - 1] + 1);
  if (contiguous && names.length > 2) return `de ${names[0]} a ${last}`;
  return names.length === 1
    ? names[0]
    : `${names.slice(0, -1).join(', ')} y ${last}`;
}

export function outOfHoursText(
  hours: AttentionHours,
  locale: string,
  hourCycle: HourCycle,
): string {
  const fmt = regionalFormat({ locale, hourCycle });
  return `Ahora recepción está fuera de su horario de atención: ${attentionDaysText(hours.days, fmt)}, de ${minuteText(hours.fromMinute, fmt)} a ${minuteText(hours.untilMinute, fmt)}.`;
}
