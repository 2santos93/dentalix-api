import type { AssistantOption } from './whatsapp-assistant';

/** DX-575: el asistente de una sede. */
export interface AssistantSettingsInput {
  enabled: boolean;
  /** null = la bienvenida por defecto. */
  welcomeText: string | null;
  options: AssistantOption[];
  /** Días en que atiende recepción (0 = domingo … 6 = sábado). */
  attentionDays: number[];
  /** Minutos desde las 00:00, hora de la sede. */
  attentionFromMinute: number;
  attentionUntilMinute: number;
}

export const WELCOME_TEXT_MAX = 500;

/** Las opciones que hoy sabe atender (BOOK llega en otra entrega). */
export const AVAILABLE_ASSISTANT_OPTIONS = [
  'CONFIRM',
  'RESCHEDULE',
] as const satisfies readonly AssistantOption[];

export const DEFAULT_ASSISTANT_SETTINGS: Readonly<AssistantSettingsInput> = {
  enabled: false,
  welcomeText: null,
  options: ['CONFIRM'],
  attentionDays: [1, 2, 3, 4, 5],
  attentionFromMinute: 9 * 60,
  attentionUntilMinute: 18 * 60,
};

export const ASSISTANT_SETTINGS_MESSAGES = {
  welcomeTooLong: `El mensaje de bienvenida admite hasta ${WELCOME_TEXT_MAX} caracteres.`,
  options: 'Alguna de las opciones del menú no está disponible.',
  days: 'Elige al menos un día de atención.',
  hours: 'La hora de cierre de recepción debe ser posterior a la de apertura.',
} as const;

const unique = <T>(values: readonly T[]): T[] => [...new Set(values)];

/** Lo que se guarda: sin espacios de más, sin repetidos y en orden. */
export function normalizeAssistantSettings(
  input: AssistantSettingsInput,
): AssistantSettingsInput {
  const welcome = input.welcomeText
    ?.replace(/[\p{Cf}]/gu, '')
    .replace(/\r\n?/g, '\n')
    .trim();
  return {
    ...input,
    welcomeText: welcome ? welcome : null,
    options: unique(input.options),
    attentionDays: unique(input.attentionDays).sort((a, b) => a - b),
  };
}

/** El primer problema, en español; null = se puede guardar. */
export function assistantSettingsError(
  input: AssistantSettingsInput,
): string | null {
  const m = ASSISTANT_SETTINGS_MESSAGES;
  if ([...(input.welcomeText ?? '')].length > WELCOME_TEXT_MAX) {
    return m.welcomeTooLong;
  }
  const available: readonly AssistantOption[] = AVAILABLE_ASSISTANT_OPTIONS;
  if (input.options.some((o) => !available.includes(o))) return m.options;
  const days = input.attentionDays;
  if (
    days.length === 0 ||
    days.some((d) => !Number.isInteger(d) || d < 0 || d > 6)
  ) {
    return m.days;
  }
  const from = input.attentionFromMinute;
  const until = input.attentionUntilMinute;
  if (
    !Number.isInteger(from) ||
    !Number.isInteger(until) ||
    from < 0 ||
    until > 1440 ||
    until <= from
  ) {
    return m.hours;
  }
  return null;
}
