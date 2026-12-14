import type { AuditEventDraft } from '../../audit/domain/audit-event';
import type { AuditRequestContext } from '../../audit/domain/audit-request-context';
import { configAuditEvent } from '../../audit/domain/config-audit';

/**
 * Ajustes de la encuesta de satisfacción de una sede (DX-171). Mismos límites
 * que los CHECK de `location_satisfaction_survey_settings`; los mensajes son
 * los que ve el ADMIN.
 */
export const MIN_DELAY_HOURS = 1;
export const MAX_DELAY_HOURS = 72;
export const MIN_INTERVAL_DAYS = 0;
export const MAX_INTERVAL_DAYS = 365;
export const MIN_FROM_HOUR = 0;
export const MAX_FROM_HOUR = 23;
export const MIN_UNTIL_HOUR = 1;
export const MAX_UNTIL_HOUR = 24;
export const REVIEW_URL_MAX = 500;

/** Lo que propone la web al activar una sede sin ajustes (y lo que devuelve sin fila). */
export const DEFAULT_DELAY_HOURS = 2;
export const DEFAULT_MIN_INTERVAL_DAYS = 30;
export const DEFAULT_SEND_FROM_HOUR = 9;
export const DEFAULT_SEND_UNTIL_HOUR = 19;

export const DELAY_MESSAGE = `La encuesta sale de ${MIN_DELAY_HOURS} a ${MAX_DELAY_HOURS} horas después de terminar la visita.`;
export const INTERVAL_MESSAGE = `El intervalo entre encuestas a un mismo paciente va de ${MIN_INTERVAL_DAYS} a ${MAX_INTERVAL_DAYS} días.`;
export const FROM_HOUR_MESSAGE = `La franja empieza a una hora entera de ${MIN_FROM_HOUR} a ${MAX_FROM_HOUR}.`;
export const UNTIL_HOUR_MESSAGE = `La franja termina a una hora entera de ${MIN_UNTIL_HOUR} a ${MAX_UNTIL_HOUR}.`;
export const WINDOW_ORDER_MESSAGE =
  'La franja horaria debe terminar después de empezar (por ejemplo, de 9 a 19).';
export const CHANNEL_MESSAGE =
  'Elige al menos un canal (email o WhatsApp) para activar la encuesta.';
export const REVIEW_URL_MESSAGE = `El enlace de reseña tiene que empezar por https://, sin espacios y con ${REVIEW_URL_MAX} caracteres como máximo.`;

export interface SurveySettingsInput {
  enabled: boolean;
  emailEnabled: boolean;
  whatsappEnabled: boolean;
  delayHours: number;
  minIntervalDays: number;
  sendFromHour: number;
  sendUntilHour: number;
  /** Enlace de reseña de Google de la sede; null o vacío = sin enlace. */
  reviewUrl: string | null;
}

/** Lo que se guarda y se audita (el antes sin fila es el por defecto, apagada). */
export type SurveySettingsSnapshot = SurveySettingsInput;

export const DEFAULT_SURVEY_SETTINGS: SurveySettingsSnapshot = {
  enabled: false,
  emailEnabled: true,
  whatsappEnabled: true,
  delayHours: DEFAULT_DELAY_HOURS,
  minIntervalDays: DEFAULT_MIN_INTERVAL_DAYS,
  sendFromHour: DEFAULT_SEND_FROM_HOUR,
  sendUntilHour: DEFAULT_SEND_UNTIL_HOUR,
  reviewUrl: null,
};

const isInt = (n: unknown): n is number =>
  typeof n === 'number' && Number.isInteger(n);

const REVIEW_URL_SHAPE = /^https:\/\/\S+$/;

/** El enlace de reseña tal como se guarda: recortado; vacío = null. */
export function normalizeReviewUrl(
  value: string | null | undefined,
): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

/** ¿Vale como enlace de reseña? (https, sin espacios, con host, ≤ 500). */
export function isValidReviewUrl(url: string): boolean {
  if (url.length > REVIEW_URL_MAX || !REVIEW_URL_SHAPE.test(url)) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' && parsed.hostname.includes('.');
  } catch {
    return false;
  }
}

/** El primer problema de unos ajustes, en español; `null` si valen. */
export function surveySettingsError(input: SurveySettingsInput): string | null {
  if (
    !isInt(input.delayHours) ||
    input.delayHours < MIN_DELAY_HOURS ||
    input.delayHours > MAX_DELAY_HOURS
  ) {
    return DELAY_MESSAGE;
  }
  if (
    !isInt(input.minIntervalDays) ||
    input.minIntervalDays < MIN_INTERVAL_DAYS ||
    input.minIntervalDays > MAX_INTERVAL_DAYS
  ) {
    return INTERVAL_MESSAGE;
  }
  if (
    !isInt(input.sendFromHour) ||
    input.sendFromHour < MIN_FROM_HOUR ||
    input.sendFromHour > MAX_FROM_HOUR
  ) {
    return FROM_HOUR_MESSAGE;
  }
  if (
    !isInt(input.sendUntilHour) ||
    input.sendUntilHour < MIN_UNTIL_HOUR ||
    input.sendUntilHour > MAX_UNTIL_HOUR
  ) {
    return UNTIL_HOUR_MESSAGE;
  }
  if (input.sendUntilHour <= input.sendFromHour) return WINDOW_ORDER_MESSAGE;
  if (input.enabled && !input.emailEnabled && !input.whatsappEnabled) {
    return CHANNEL_MESSAGE;
  }
  const url = normalizeReviewUrl(input.reviewUrl);
  if (url !== null && !isValidReviewUrl(url)) return REVIEW_URL_MESSAGE;
  return null;
}

export const SATISFACTION_SURVEY_SETTINGS_REASON =
  'SATISFACTION_SURVEY_SETTINGS_UPDATED';

/**
 * Auditoría de `PUT /satisfaction-survey-settings/:locationId`: UPDATE de
 * CLINIC_SETTINGS con el antes y el después, `resourceId` = la sede y en la
 * sede de los ajustes (patrón de DX-360 y DX-561). `null` si nada cambió.
 */
export function surveySettingsAuditEvent(
  ctx: AuditRequestContext,
  locationId: string,
  before: SurveySettingsSnapshot,
  after: SurveySettingsSnapshot,
): AuditEventDraft | null {
  const snap = (s: SurveySettingsSnapshot) => ({
    enabled: s.enabled,
    emailEnabled: s.emailEnabled,
    whatsappEnabled: s.whatsappEnabled,
    delayHours: s.delayHours,
    minIntervalDays: s.minIntervalDays,
    sendFromHour: s.sendFromHour,
    sendUntilHour: s.sendUntilHour,
    reviewUrl: s.reviewUrl,
  });
  return configAuditEvent(ctx, {
    action: 'UPDATE',
    resourceType: 'CLINIC_SETTINGS',
    resourceId: locationId,
    locationId,
    reason: SATISFACTION_SURVEY_SETTINGS_REASON,
    before: snap(before),
    after: snap(after),
  });
}
