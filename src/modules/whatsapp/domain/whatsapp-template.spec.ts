import { QUICK_REPLY_PAYLOADS } from './messaging-provider.port';
import {
  buildReminderTemplate,
  templateLanguageFor,
  templateParam,
  type ReminderTemplateInput,
} from './whatsapp-template';

// 2026-12-15 19:30 UTC = martes 15, 15:30 en Caracas (UTC-4).
const START = new Date('2026-12-15T19:30:00.000Z');

function input(
  over: Partial<ReminderTemplateInput> = {},
): ReminderTemplateInput {
  return {
    to: '+584141234567',
    patientFirstName: 'María José',
    start: START,
    timeZone: 'America/Caracas',
    locale: 'es-VE',
    hourCycle: 'h12',
    locationName: 'Sede Altamira',
    templateName: 'recordatorio_cita',
    templateLanguage: null,
    ...over,
  };
}

describe('plantilla del recordatorio por WhatsApp (DX-126)', () => {
  it('cuatro variables cerradas: nombre, fecha, hora y sede, y tres botones', () => {
    const t = buildReminderTemplate(input());
    expect(t).toEqual({
      to: '+584141234567',
      templateName: 'recordatorio_cita',
      languageCode: 'es',
      bodyParams: [
        'María José',
        'martes 15 de diciembre',
        expect.any(String),
        'Sede Altamira',
      ],
      quickReplies: QUICK_REPLY_PAYLOADS,
    });
    expect(t.bodyParams[2]).toMatch(/^3:30\sp\.\s?m\.$/);
  });

  it('sin datos clínicos: la entrada no admite motivo, tratamiento ni profesional', () => {
    const withExtras = {
      ...input(),
      reason: 'Endodoncia del 36',
      providerName: 'Dra. Pérez',
      treatment: 'Implante',
    } as ReminderTemplateInput;
    const text = JSON.stringify(buildReminderTemplate(withExtras));
    expect(text).not.toMatch(/Endodoncia|Pérez|Implante/);
    expect(buildReminderTemplate(withExtras).bodyParams).toHaveLength(4);
  });

  it('la hora sale con el reloj de la sede: 24 h', () => {
    const t = buildReminderTemplate(input({ hourCycle: 'h23' }));
    expect(t.bodyParams[2]).toBe('15:30');
  });

  it('fecha y hora en la ZONA de la sede (no en UTC): cruza el día', () => {
    // 03:30 UTC del 16 = 23:30 del 15 en Caracas.
    const t = buildReminderTemplate(
      input({ start: new Date('2026-12-16T03:30:00.000Z'), hourCycle: 'h23' }),
    );
    expect(t.bodyParams[1]).toBe('martes 15 de diciembre');
    expect(t.bodyParams[2]).toBe('23:30');
  });

  it('en una sede en-US, la plantilla en en_US y las palabras en inglés con 12 h', () => {
    const t = buildReminderTemplate(
      input({
        locale: 'en-US',
        timeZone: 'America/New_York',
        hourCycle: 'h12',
      }),
    );
    expect(t.languageCode).toBe('en_US');
    expect(t.bodyParams[1]).toBe('Tuesday, December 15');
    expect(t.bodyParams[2]).toMatch(/^2:30\sPM$/);
  });

  it('el idioma que fijó la clínica manda sobre el de la sede', () => {
    expect(
      buildReminderTemplate(input({ templateLanguage: 'es_ES' })).languageCode,
    ).toBe('es_ES');
  });

  it.each([
    ['es-VE', 'es'],
    ['es-ES', 'es_ES'],
    ['es-MX', 'es_MX'],
    ['en-US', 'en_US'],
    ['en-GB', 'en_GB'],
    ['en-CA', 'en'],
    ['pt-BR', 'pt_BR'],
    ['pt-PT', 'pt_PT'],
    ['pt', 'pt_BR'],
    ['fr-FR', 'fr'],
  ])('locale %s → idioma de Meta %s', (locale, code) => {
    expect(templateLanguageFor(locale, null)).toBe(code);
  });

  it('una variable no lleva saltos de línea ni tabuladores, y se recorta', () => {
    expect(templateParam('Sede\nNorte\t  Centro')).toBe('Sede Norte Centro');
    const long = templateParam('x'.repeat(80));
    expect([...long]).toHaveLength(60);
    expect(long.endsWith('…')).toBe(true);
  });
});
