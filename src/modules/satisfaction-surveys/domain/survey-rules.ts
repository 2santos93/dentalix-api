import { wholePercent } from '../../../shared/format/whole-percent';
import type { ContactChannel } from '@prisma/client';
import { inSendWindow } from '../../quote-follow-up/domain/quote-follow-up-schedule';

/**
 * Reglas de la encuesta de satisfacción (DX-171). Todo puro: la hora la da
 * quien llama (la de la BD en producción, un reloj fijo en las pruebas) y la
 * franja es la del reloj de pared de la sede.
 */

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** Días que vale el enlace desde el envío (CHECK de la tabla). */
export const SURVEY_LINK_TTL_DAYS = 7;
/** Tope del comentario (CHECK de la tabla). */
export const SURVEY_COMMENT_MAX = 500;
/**
 * Pasada esta holgura tras la hora del envío, una cita que no se pudo decidir
 * (la API caída días) ya no entra: una encuesta de hace una semana confunde.
 */
export const SURVEY_LATE_GRACE_HOURS = 48;

export type SurveySkipReason =
  | 'OPTED_OUT'
  | 'CHANNEL_NONE'
  | 'CHANNEL_DISABLED'
  | 'NO_EMAIL'
  | 'NO_PHONE'
  | 'NO_CONSENT'
  | 'RECENT_SURVEY'
  | 'NO_LINK_HOST';

export type SurveyChannel = 'EMAIL' | 'WHATSAPP';

export interface SurveyScheduleSettings {
  delayHours: number;
  minIntervalDays: number;
  sendFromHour: number;
  sendUntilHour: number;
  emailEnabled: boolean;
  whatsappEnabled: boolean;
  timeZone: string;
}

export interface SurveyContactFacts {
  contactChannel: ContactChannel;
  reminderOptOutAt: Date | null;
  /** La última fila del consentimiento GENERAL (DX-037) es una revocación. */
  consentRevoked: boolean;
  /** El email al que iría (el del paciente o el de su responsable), o null. */
  email: string | null;
  /** Dígitos de wa.me del móvil del paciente, o null si no sirve. */
  whatsappDigits: string | null;
}

/** La hora a partir de la que sale la encuesta de una cita. */
export function surveyDueAt(completedAt: Date, delayHours: number): Date {
  return new Date(completedAt.getTime() + delayHours * HOUR_MS);
}

/**
 * Intervalo mínimo por paciente: con una encuesta (no omitida) decidida hace
 * menos de `minIntervalDays` días, no sale otra. Con 0, siempre sale.
 */
export function withinMinInterval(
  lastSurveyAt: Date | null,
  minIntervalDays: number,
  now: Date,
): boolean {
  if (!lastSurveyAt || minIntervalDays <= 0) return false;
  return now.getTime() - lastSurveyAt.getTime() < minIntervalDays * DAY_MS;
}

/**
 * La baja y el canal (DX-128) y el consentimiento GENERAL revocado (DX-037):
 * con cualquiera de ellos no sale nada, por ningún canal.
 */
export function surveyContactBlocker(
  contact: Pick<
    SurveyContactFacts,
    'contactChannel' | 'reminderOptOutAt' | 'consentRevoked'
  >,
): SurveySkipReason | null {
  if (contact.reminderOptOutAt) return 'OPTED_OUT';
  if (contact.contactChannel === 'NONE') return 'CHANNEL_NONE';
  if (contact.consentRevoked) return 'NO_CONSENT';
  return null;
}

export type SurveyWait = 'NOT_DUE' | 'OUTSIDE_WINDOW' | 'TOO_LATE';

export type SurveyDecision =
  | { kind: 'WAIT'; why: SurveyWait }
  | { kind: 'SKIP'; reason: SurveySkipReason }
  | { kind: 'SEND'; channel: SurveyChannel };

/**
 * Qué hacer con la encuesta de UNA cita completada en esta pasada:
 * - WAIT: aún no toca (horas tras la salida), está fuera de la franja de la
 *   sede (sale en la primera pasada dentro), o ya es tarde (no se registra);
 * - SKIP: se registra omitida con su motivo (baja, canal, consentimiento,
 *   intervalo, sin email o sin móvil);
 * - SEND: sale por el canal preferido del paciente (DX-128), si la sede lo
 *   tiene activo.
 */
export function decideSurvey(input: {
  now: Date;
  completedAt: Date;
  settings: SurveyScheduleSettings;
  contact: SurveyContactFacts;
  /** La última encuesta no omitida del paciente (cualquier cita). */
  lastSurveyAt: Date | null;
}): SurveyDecision {
  const { now, settings, contact } = input;
  const dueAt = surveyDueAt(input.completedAt, settings.delayHours);
  if (now.getTime() < dueAt.getTime()) return { kind: 'WAIT', why: 'NOT_DUE' };
  if (now.getTime() - dueAt.getTime() > SURVEY_LATE_GRACE_HOURS * HOUR_MS) {
    return { kind: 'WAIT', why: 'TOO_LATE' };
  }
  if (
    !inSendWindow(
      now,
      settings.timeZone,
      settings.sendFromHour,
      settings.sendUntilHour,
    )
  ) {
    return { kind: 'WAIT', why: 'OUTSIDE_WINDOW' };
  }
  const blocker = surveyContactBlocker(contact);
  if (blocker) return { kind: 'SKIP', reason: blocker };
  if (withinMinInterval(input.lastSurveyAt, settings.minIntervalDays, now)) {
    return { kind: 'SKIP', reason: 'RECENT_SURVEY' };
  }
  if (contact.contactChannel === 'WHATSAPP') {
    if (!settings.whatsappEnabled) {
      return { kind: 'SKIP', reason: 'CHANNEL_DISABLED' };
    }
    if (!contact.whatsappDigits) return { kind: 'SKIP', reason: 'NO_PHONE' };
    return { kind: 'SEND', channel: 'WHATSAPP' };
  }
  if (!settings.emailEnabled)
    return { kind: 'SKIP', reason: 'CHANNEL_DISABLED' };
  if (!contact.email?.trim()) return { kind: 'SKIP', reason: 'NO_EMAIL' };
  return { kind: 'SEND', channel: 'EMAIL' };
}

/** La caducidad de un enlace enviado en `sentAt`. */
export function surveyLinkExpiry(sentAt: Date): Date {
  return new Date(sentAt.getTime() + SURVEY_LINK_TTL_DAYS * DAY_MS);
}

/** Una nota que cuenta como detractor (0–6) y deja el aviso al ADMIN. */
export function isDetractor(score: number): boolean {
  return score <= 6;
}

export type NpsCategory = 'PROMOTER' | 'PASSIVE' | 'DETRACTOR';

export function npsCategory(score: number): NpsCategory {
  if (score >= 9) return 'PROMOTER';
  if (score >= 7) return 'PASSIVE';
  return 'DETRACTOR';
}

export interface NpsSummary {
  responses: number;
  promoters: number;
  passives: number;
  detractors: number;
  /** % promotores − % detractores, de −100 a 100 (entero); null sin respuestas. */
  nps: number | null;
}

/** Recuento y NPS de unas respuestas ya agrupadas por categoría. */
export function npsOf(counts: {
  promoters: number;
  passives: number;
  detractors: number;
}): NpsSummary {
  const responses = counts.promoters + counts.passives + counts.detractors;
  return {
    responses,
    ...counts,
    nps:
      responses === 0
        ? null
        : wholePercent((counts.promoters - counts.detractors) / responses),
  };
}

/** NPS de una lista de notas (0–10). */
export function computeNps(scores: readonly number[]): NpsSummary {
  const counts = { promoters: 0, passives: 0, detractors: 0 };
  for (const score of scores) {
    const c = npsCategory(score);
    if (c === 'PROMOTER') counts.promoters += 1;
    else if (c === 'PASSIVE') counts.passives += 1;
    else counts.detractors += 1;
  }
  return npsOf(counts);
}

/** Tasa de respuesta en % (una decimal); null sin envíos. */
export function responseRate(sent: number, answered: number): number | null {
  if (sent <= 0) return null;
  // Una decimal: el % entero de diez veces la fracción, entre 10.
  return wholePercent((answered / sent) * 10) / 10;
}
