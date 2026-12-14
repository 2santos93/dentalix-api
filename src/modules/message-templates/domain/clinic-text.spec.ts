import { paymentLinkWhatsAppMessage } from '../../payment-links/domain/payment-link';
import { postOpWhatsAppMessage } from '../../post-op-instructions/domain/postop-whatsapp-message';
import {
  externalOrderDocumentLabel,
  externalOrderWhatsAppText,
} from '../../external-orders/domain/external-order-copy-link';
import { surveyWhatsAppMessage } from '../../satisfaction-surveys/domain/survey-whatsapp-message';
import { clinicWhatsAppText } from './clinic-text';
import {
  MESSAGE_LANGUAGES,
  defaultMessageText,
  type MessageKey,
  type MessageLanguage,
} from './message-catalog';
import type { MessageValues } from './message-variables';

const URL = 'https://demo.dentalix.app/x/tok';
const CLINICS = ['Clínica Dental Altamira', 'Odontología C.A.'];

/** Un caso: los valores de la plantilla y el texto de siempre. */
interface Case {
  key: MessageKey;
  values: MessageValues;
  byDefault: (language: MessageLanguage) => string;
}

function paymentCases(clinic: string): Case[] {
  return ['Ana', null].map((firstName) => ({
    key: 'payment-link',
    values: { paciente: firstName, clinica: clinic, enlace: URL },
    byDefault: (language) =>
      paymentLinkWhatsAppMessage({
        firstName,
        clinicName: clinic,
        url: URL,
        language,
      }),
  }));
}

function postOpCases(clinic: string): Case[] {
  return [
    {
      key: 'post-op-instructions',
      values: { paciente: 'Ana', clinica: clinic, enlace: URL },
      byDefault: (language) =>
        postOpWhatsAppMessage({
          firstName: 'Ana',
          clinicName: clinic,
          url: URL,
          language,
        }),
    },
  ];
}

function orderCases(clinic: string): Case[] {
  const out: Case[] = [];
  for (const kind of ['IMAGING', 'LAB', 'SPECIALIST', 'OTHER'] as const) {
    for (const [name, patient] of [
      ['Ana', null],
      [null, null],
      ['Carlos', 'Luis'],
      [null, 'Luis'],
    ] as const) {
      for (const expires of [
        '22/10/2026 6:00 p. m.',
        'jueves 22 de octubre de 2026',
      ]) {
        out.push({
          key: patient ? 'external-order-copy-guardian' : 'external-order-copy',
          // El documento va en el idioma del mensaje: se rellena al probar.
          values: {
            ...(patient
              ? { paciente: patient, responsable: name }
              : { paciente: name }),
            clinica: clinic,
            documento: kind,
            caduca: expires,
            enlace: URL,
          },
          byDefault: (language) =>
            externalOrderWhatsAppText({
              language,
              kind,
              name,
              clinic,
              patient,
              expiresAtLabel: expires,
              url: URL,
            }),
        });
      }
    }
  }
  return out;
}

/** DX-171: la encuesta de satisfacción (sin variante: va al móvil del paciente). */
function surveyCases(clinic: string): Case[] {
  return (['Ana', null] as const).flatMap((firstName) =>
    ['martes 20 de octubre de 2026', 'mañana'].map((date) => ({
      key: 'satisfaction-survey' as const,
      values: {
        paciente: firstName,
        clinica: clinic,
        fecha: date,
        enlace: URL,
      },
      byDefault: (language: MessageLanguage) =>
        surveyWhatsAppMessage({
          firstName,
          clinicName: clinic,
          dateLabel: date,
          url: URL,
          language,
        }),
    })),
  );
}

const CASES: Case[] = CLINICS.flatMap((clinic) => [
  ...paymentCases(clinic),
  ...postOpCases(clinic),
  ...orderCases(clinic),
  ...surveyCases(clinic),
]);

function valuesIn(c: Case, language: MessageLanguage): MessageValues {
  const kind = c.values.documento;
  return kind
    ? {
        ...c.values,
        documento: externalOrderDocumentLabel(
          kind as 'IMAGING' | 'LAB' | 'SPECIALIST' | 'OTHER',
          language,
        ),
      }
    : c.values;
}

describe('DX-565-ter: WhatsApp del enlace de pago, las indicaciones y la orden externa', () => {
  it('el texto por defecto del catálogo da lo mismo que el de siempre (es y en, con y sin nombre, clínica acabada en «.»)', () => {
    expect(CASES.length).toBeGreaterThan(60);
    for (const c of CASES) {
      for (const language of MESSAGE_LANGUAGES) {
        const text = defaultMessageText(c.key, 'WHATSAPP', language)!;
        const values = valuesIn(c, language);
        const expected = c.byDefault(language);
        expect([c.key, language, expected]).toEqual([
          c.key,
          language,
          clinicWhatsAppText(
            c.key,
            language,
            { [language]: text },
            values,
            () => 'x',
          ),
        ]);
      }
    }
  });

  it('con texto de la clínica: el de su idioma; el de otro idioma no se usa', () => {
    const overrides = {
      es: { subject: null, body: 'Hola {paciente}: paga aquí {enlace}' },
    };
    const values = { paciente: 'Ana', clinica: 'Clínica', enlace: URL };
    expect(
      clinicWhatsAppText('payment-link', 'es', overrides, values, () => 'x'),
    ).toBe(`Hola Ana: paga aquí ${URL}`);
    expect(
      clinicWhatsAppText('payment-link', 'en', overrides, values, () => 'def'),
    ).toBe('def');
  });

  it('un texto guardado que ya no es válido o que arma un enlace cae al de siempre', () => {
    const values = { paciente: 'Ana', clinica: 'Clínica', enlace: URL };
    expect(
      clinicWhatsAppText(
        'post-op-instructions',
        'es',
        { es: { subject: null, body: 'Tu {tratamiento}: {enlace}' } },
        values,
        () => 'def',
      ),
    ).toBe('def');
    expect(
      clinicWhatsAppText(
        'post-op-instructions',
        'es',
        { es: { subject: null, body: 'Sin enlace' } },
        values,
        () => 'def',
      ),
    ).toBe('def');
  });

  it('el texto de siempre en inglés: pago e indicaciones', () => {
    expect(
      paymentLinkWhatsAppMessage({
        firstName: 'John',
        clinicName: 'Clínica',
        url: URL,
        language: 'en',
      }),
    ).toBe(
      `Hello John, this is Clínica. Here are the details to make your payment and let us know once you have paid (the link is personal): ${URL}`,
    );
    expect(
      postOpWhatsAppMessage({
        firstName: 'John',
        clinicName: 'Clínica',
        url: URL,
        language: 'en',
      }),
    ).toBe(
      `Hello John, this is Clínica. Here are your care instructions after your visit: ${URL}`,
    );
  });
});
