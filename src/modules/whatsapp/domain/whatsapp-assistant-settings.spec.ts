import type { AssistantOption } from './whatsapp-assistant';
import {
  ASSISTANT_SETTINGS_MESSAGES as M,
  DEFAULT_ASSISTANT_SETTINGS,
  WELCOME_TEXT_MAX,
  assistantSettingsError,
  normalizeAssistantSettings,
  type AssistantSettingsInput,
} from './whatsapp-assistant-settings';

const input = (
  over: Partial<AssistantSettingsInput> = {},
): AssistantSettingsInput => ({ ...DEFAULT_ASSISTANT_SETTINGS, ...over });

describe('ajustes del asistente de WhatsApp (DX-575)', () => {
  it('los de fábrica son válidos y están apagados', () => {
    expect(assistantSettingsError(input())).toBeNull();
    expect(input().enabled).toBe(false);
  });

  it('normaliza: sin repetidos, días en orden y bienvenida vacía = la de fábrica', () => {
    expect(
      normalizeAssistantSettings(
        input({
          welcomeText: ' \u200b ',
          options: ['CONFIRM', 'RESCHEDULE', 'CONFIRM'],
          attentionDays: [5, 1, 5],
        }),
      ),
    ).toMatchObject({
      welcomeText: null,
      options: ['CONFIRM', 'RESCHEDULE'],
      attentionDays: [1, 5],
    });
    expect(
      normalizeAssistantSettings(
        input({ welcomeText: ' ¡Hola!\r\nBienvenido ' }),
      ).welcomeText,
    ).toBe('¡Hola!\nBienvenido');
  });

  it.each<[string, Partial<AssistantSettingsInput>, string]>([
    [
      'bienvenida larga',
      { welcomeText: 'a'.repeat(WELCOME_TEXT_MAX + 1) },
      M.welcomeTooLong,
    ],
    ['opción inventada', { options: ['OTRA' as AssistantOption] }, M.options],
    ['sin días', { attentionDays: [] }, M.days],
    ['día inventado', { attentionDays: [7] }, M.days],
    [
      'cierre igual a la apertura',
      { attentionFromMinute: 600, attentionUntilMinute: 600 },
      M.hours,
    ],
    ['cierre pasado el día', { attentionUntilMinute: 1441 }, M.hours],
  ])('rechaza %s', (_name, over, message) => {
    expect(assistantSettingsError(input(over))).toBe(message);
  });

  it('sin opciones vale: queda «Hablar con recepción»', () => {
    expect(assistantSettingsError(input({ options: [] }))).toBeNull();
  });
});
