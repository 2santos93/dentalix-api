import {
  CONSENT_VARIABLES,
  findUnknownVariables,
  formatConsentDate,
  renderConsent,
  renderConsentAsRepresentative,
  withoutTreatmentLabelLines,
  type ConsentVariables,
} from './render-consent';
import { regionalFormat } from '../../../shared/format/regional-format';

const values: ConsentVariables = {
  paciente: 'Ana Pérez',
  documento: 'Documento nacional 1020304050',
  profesional: 'Dra. Laura Gómez',
  clinica: 'Clínica Demo',
  fecha: '16 de octubre de 2026',
  tratamiento: 'Exodoncia simple (diente 48)',
};

describe('renderConsent', () => {
  it('sustituye cada variable conocida por su valor', () => {
    const body =
      'Yo, {{paciente}} ({{documento}}), autorizo a {{profesional}} de {{clinica}} ' +
      'a realizar {{tratamiento}} el {{fecha}}.';
    expect(renderConsent(body, values)).toBe(
      'Yo, Ana Pérez (Documento nacional 1020304050), autorizo a Dra. Laura Gómez de Clínica Demo ' +
        'a realizar Exodoncia simple (diente 48) el 16 de octubre de 2026.',
    );
  });

  it('tolera espacios y mayúsculas dentro de las llaves y repite ocurrencias', () => {
    expect(renderConsent('{{ Paciente }} / {{PACIENTE}}', values)).toBe(
      'Ana Pérez / Ana Pérez',
    );
  });

  it('no interpreta los valores como plantilla (sin inyección de variables)', () => {
    expect(
      renderConsent('{{paciente}}', { ...values, paciente: '{{clinica}}' }),
    ).toBe('{{clinica}}');
  });

  it('deja intacta una variable desconocida', () => {
    expect(renderConsent('Hola {{otro}}', values)).toBe('Hola {{otro}}');
  });

  it('expone las seis variables del alcance', () => {
    expect([...CONSENT_VARIABLES]).toEqual([
      'paciente',
      'documento',
      'profesional',
      'clinica',
      'fecha',
      'tratamiento',
    ]);
  });
});

describe('findUnknownVariables', () => {
  it('devuelve las variables que no existen, sin repetir', () => {
    expect(
      findUnknownVariables('{{paciente}} {{edad}} {{ edad }} {{firma}}'),
    ).toEqual(['edad', 'firma']);
  });

  it('rechaza nombres con dígitos sin duplicarlos ni confundirlos con paciente', () => {
    expect(
      findUnknownVariables(
        '{{paciente2}} {{ Paciente2 }} {{2paciente}} {{paciente}}',
      ),
    ).toEqual(['paciente2', '2paciente']);
  });

  it('acepta un texto sin variables o solo con las conocidas', () => {
    expect(findUnknownVariables('Texto plano')).toEqual([]);
    expect(findUnknownVariables('{{fecha}} {{ clinica }}')).toEqual([]);
  });
});

describe('formatConsentDate', () => {
  it('formatea la fecha larga en español en la zona horaria dada', () => {
    // 03:00 UTC del 17 es todavía el 16 en UTC-4.
    expect(
      formatConsentDate(
        new Date('2026-10-17T03:00:00.000Z'),
        'America/Caracas',
        regionalFormat({ locale: 'es-VE', hourCycle: 'h23' }),
      ),
    ).toBe('16 de octubre de 2026');
  });

  it('consent date is Spanish words for any locale', () => {
    const date = new Date('2026-10-17T03:00:00.000Z');
    for (const [locale, hourCycle] of [
      ['en-US', 'h12'],
      ['ja-JP', 'h23'],
      ['de-DE', 'h23'],
    ] as const) {
      // Sin día de la semana: el documento firmado dice solo la fecha.
      expect(
        formatConsentDate(
          date,
          'Asia/Tokyo',
          regionalFormat({ locale, hourCycle }),
        ),
      ).toBe('17 de octubre de 2026');
    }
  });
});

describe('withoutTreatmentLabelLines (DX-060, m-2)', () => {
  it('quita la línea que solo rotula {{tratamiento}} y el renglón en blanco que la separaba', () => {
    const body = [
      'Yo, {{paciente}}, autorizo el procedimiento.',
      '',
      'Tratamiento: {{ Tratamiento }}.',
      '',
      'Fecha: {{fecha}}.',
    ].join('\n');
    expect(withoutTreatmentLabelLines(body)).toBe(
      [
        'Yo, {{paciente}}, autorizo el procedimiento.',
        '',
        'Fecha: {{fecha}}.',
      ].join('\n'),
    );
  });

  it('no toca {{tratamiento}} dentro de una frase ni otras líneas rotuladas', () => {
    const body = [
      'Yo, {{paciente}}, autorizo a {{profesional}} a realizar un blanqueamiento dental: {{tratamiento}}.',
      'Fecha: {{fecha}}.',
    ].join('\n');
    expect(withoutTreatmentLabelLines(body)).toBe(body);
  });
});

describe('renderConsentAsRepresentative (DX-421)', () => {
  const values = {
    paciente: 'Sofía Ortiz',
    documento: 'Cédula V-30111222',
    profesional: 'Dra. Laura Gómez',
    clinica: 'Clínica Caracas',
    fecha: '16 de octubre de 2026',
    tratamiento: 'Exodoncia (diente 48)',
  };

  it('«Yo, {{paciente}}» pasa a ir en nombre del responsable y en representación del menor', () => {
    expect(
      renderConsentAsRepresentative(
        'Yo, {{paciente}}, identificado(a) con {{documento}}, autorizo a {{profesional}}, de {{clinica}}, a realizar: {{tratamiento}}.',
        values,
        'Claudia Navarro',
      ),
    ).toBe(
      'Yo, Claudia Navarro, en representación de Sofía Ortiz, identificado(a) con Cédula V-30111222, autorizo a Dra. Laura Gómez, de Clínica Caracas, a realizar: Exodoncia (diente 48).',
    );
  });

  it('tolera espacios, mayúsculas, sin coma y varias aperturas; el resto de {{paciente}} sigue igual', () => {
    expect(
      renderConsentAsRepresentative(
        'YO {{ Paciente }} ({{documento}}) autorizo. Más adelante, yo,{{paciente}}, declaro. Paciente: {{paciente}}.',
        values,
        'Claudia Navarro',
      ),
    ).toBe(
      'YO, Claudia Navarro, en representación de Sofía Ortiz (Cédula V-30111222) autorizo. ' +
        'Más adelante, yo, Claudia Navarro, en representación de Sofía Ortiz, declaro. Paciente: Sofía Ortiz.',
    );
  });

  it('sin apertura en primera persona, el texto sale igual que renderConsent', () => {
    const body =
      'El paciente {{paciente}} autoriza a {{profesional}}. Hoyo, {{paciente}}.';
    expect(renderConsentAsRepresentative(body, values, 'Claudia Navarro')).toBe(
      renderConsent(body, values),
    );
  });

  it('el nombre del responsable nunca se interpreta como variable', () => {
    expect(
      renderConsentAsRepresentative(
        'Yo, {{paciente}}, en {{clinica}}.',
        values,
        '{{clinica}}',
      ),
    ).toBe(
      'Yo, {{clinica}}, en representación de Sofía Ortiz, en Clínica Caracas.',
    );
  });
});
