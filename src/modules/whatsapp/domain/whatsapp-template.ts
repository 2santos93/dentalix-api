import {
  regionalFormat,
  type HourCycle,
} from '../../../shared/format/regional-format';
import {
  QUICK_REPLY_PAYLOADS,
  type TemplateMessage,
} from './messaging-provider.port';

/**
 * DX-126: las variables de la plantilla utility del recordatorio son
 * CERRADAS y van en este orden:
 *   {{1}} nombre de pila del paciente
 *   {{2}} fecha de la cita («martes 20 de octubre»)
 *   {{3}} hora («3:05 p. m.» en una sede de 12 h, «15:05» en una de 24 h)
 *   {{4}} nombre de la sede
 * Ningún dato clínico: ni tratamiento, ni motivo, ni profesional. Los tipos
 * de abajo no los aceptan, así que no hay forma de colarlos.
 */
export interface ReminderTemplateInput {
  /** E.164 con `+` del móvil del paciente. */
  to: string;
  patientFirstName: string;
  start: Date;
  /** Zona IANA, locale BCP 47 y reloj de la SEDE de la cita. */
  timeZone: string;
  locale: string;
  hourCycle: HourCycle;
  locationName: string;
  templateName: string;
  /** El que fijó la clínica; null = el del locale de la sede. */
  templateLanguage: string | null;
}

const MAX_PARAM = 60;

/**
 * Meta rechaza una variable con saltos de línea, tabuladores o más de 4
 * espacios seguidos: todo eso pasa a un espacio. Recortada con «…».
 */
export function templateParam(value: string): string {
  const clean = value
    .replace(/\p{Cf}/gu, '')
    .replace(/[\p{Cc}\u2028\u2029]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const chars = [...clean];
  return chars.length > MAX_PARAM
    ? `${chars.slice(0, MAX_PARAM - 1).join('')}…`
    : clean;
}

/** Variantes regionales de Meta que existen como código propio. */
const META_REGIONAL = new Set([
  'en_GB',
  'en_US',
  'es_AR',
  'es_ES',
  'es_MX',
  'pt_BR',
  'pt_PT',
  'zh_CN',
  'zh_HK',
  'zh_TW',
]);

/**
 * Código de idioma de Meta para el locale de la sede: «es-VE» → «es»,
 * «en-US» → «en_US», «pt-BR» → «pt_BR»; portugués sin región, «pt_BR» (Meta
 * no tiene «pt» a secas). Si la clínica fijó uno, manda el suyo.
 */
export function templateLanguageFor(
  sedeLocale: string,
  clinicLanguage: string | null,
): string {
  if (clinicLanguage) return clinicLanguage;
  const [language = 'es', region] = sedeLocale.split(/[-_]/);
  const base = language.toLowerCase();
  const regional = region ? `${base}_${region.toUpperCase()}` : null;
  if (regional && META_REGIONAL.has(regional)) return regional;
  if (base === 'pt') return 'pt_BR';
  return base;
}

/**
 * Fecha y hora en la zona de la sede. En español, el formato de la API
 * (regional-format, «martes 20 de octubre»); en otro idioma, las palabras del
 * locale de la sede. La hora, siempre con el reloj de la sede (12/24 h).
 */
export function reminderDateTimeLabels(
  start: Date,
  timeZone: string,
  locale: string,
  hourCycle: HourCycle,
): { date: string; time: string } {
  const fmt = regionalFormat({ locale, hourCycle });
  if (locale.toLowerCase().startsWith('es')) {
    const date = fmt.longDate(start, timeZone);
    // «martes 20 de octubre de 2026» → sin el año (la cita es en días).
    return {
      date: date.replace(/ de \d{4}$/, ''),
      time: fmt.time(start, timeZone),
    };
  }
  const date = new Intl.DateTimeFormat(locale, {
    timeZone,
    weekday: 'long',
    day: 'numeric',
    month: 'long',
  }).format(start);
  const time = new Intl.DateTimeFormat(locale, {
    timeZone,
    hour: 'numeric',
    minute: '2-digit',
    hourCycle,
  }).format(start);
  return { date, time };
}

export function buildReminderTemplate(
  input: ReminderTemplateInput,
): TemplateMessage {
  const { date, time } = reminderDateTimeLabels(
    input.start,
    input.timeZone,
    input.locale,
    input.hourCycle,
  );
  return {
    to: input.to,
    templateName: input.templateName,
    languageCode: templateLanguageFor(input.locale, input.templateLanguage),
    bodyParams: [
      templateParam(input.patientFirstName),
      templateParam(date),
      templateParam(time),
      templateParam(input.locationName),
    ],
    quickReplies: QUICK_REPLY_PAYLOADS,
  };
}
