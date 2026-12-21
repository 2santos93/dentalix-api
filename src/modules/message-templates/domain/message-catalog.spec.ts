import { EMAIL_LOCALES } from '../../notifications/email/domain/email-message';
import {
  LISTED_MESSAGE_KEYS,
  MESSAGE_CATALOG,
  MESSAGE_CHANNELS,
  MESSAGE_KEYS,
  MESSAGE_LANGUAGES,
  MESSAGE_GROUPS,
  defaultMessageText,
  offeredMessageLanguages,
  patientMessageLanguage,
} from './message-catalog';
import { validateMessageTemplate } from './message-template-engine';
import {
  FORBIDDEN_MESSAGE_VARIABLES,
  MESSAGE_VARIABLES,
  MESSAGE_VARIABLE_INFO,
  type MessageValues,
} from './message-variables';

// Lo que un mensaje al paciente puede contar: quién, dónde, cuándo, con quién
// y el enlace. Nada de importes, tratamientos, diagnósticos ni de otro paciente.
const ALLOWED_DATA = new Set([
  'paciente',
  'clinica',
  'sede',
  'direccion',
  'fecha',
  'hora',
  'profesional',
  'enlace',
  'caduca',
  'cantidad',
  // DX-565-bis: el nombre de pila de quien responde por un menor.
  'responsable',
  // DX-565-ter: el TIPO de documento de la orden (nunca su contenido) y la
  // lista de fechas de la serie.
  'documento',
  'fechas',
  // DX-563: nombre, hora y profesional de cada cita del grupo familiar.
  'citas',
]);

describe('DX-565: catálogo de mensajes editables', () => {
  it('es un catálogo cerrado: 26 claves con sus canales (DX-565-bis: variantes del responsable y oferta sin enlace; DX-565-ter: seis mensajes más; DX-565-quater: la confirmación al responsable; DX-563: el recordatorio del grupo familiar)', () => {
    expect(
      Object.fromEntries(
        MESSAGE_KEYS.map((k) => [k, Object.keys(MESSAGE_CATALOG[k].channels)]),
      ),
    ).toEqual({
      'appointment-reminder': ['EMAIL'],
      'appointment-reminder-guardian': ['EMAIL'],
      'appointment-reminder-family': ['EMAIL'],
      'appointment-confirmation': ['WHATSAPP'],
      'appointment-confirmation-guardian': ['WHATSAPP'],
      'slot-offer': ['EMAIL', 'WHATSAPP'],
      'slot-offer-reply': ['WHATSAPP'],
      'quote-follow-up': ['EMAIL'],
      'quote-follow-up-guardian': ['EMAIL'],
      'appointment-series': ['EMAIL'],
      'appointment-series-guardian': ['EMAIL'],
      'signature-request': ['EMAIL'],
      'signature-request-guardian': ['EMAIL'],
      'payment-link': ['EMAIL', 'WHATSAPP'],
      'payment-report-rejected': ['EMAIL'],
      'post-op-instructions': ['EMAIL', 'WHATSAPP'],
      'post-op-instructions-guardian': ['EMAIL'],
      'signed-consent-copy': ['EMAIL'],
      'signed-consent-copy-guardian': ['EMAIL'],
      'external-order-copy': ['EMAIL', 'WHATSAPP'],
      'external-order-copy-guardian': ['EMAIL', 'WHATSAPP'],
      'online-booking-received-booked': ['EMAIL'],
      'online-booking-received-accepted': ['EMAIL'],
      'online-booking-received-requested': ['EMAIL'],
      // DX-171
      'satisfaction-survey': ['EMAIL', 'WHATSAPP'],
      'satisfaction-survey-guardian': ['EMAIL'],
    });
    for (const key of MESSAGE_KEYS) expect(MESSAGE_CATALOG[key].key).toBe(key);
  });

  it('DX-565-bis: cada variante del responsable apunta a su mensaje y viceversa, con los mismos canales e idiomas', () => {
    const variants = MESSAGE_KEYS.filter(
      (k) => MESSAGE_CATALOG[k].audience === 'GUARDIAN',
    );
    expect(variants).toEqual([
      'appointment-reminder-guardian',
      'appointment-confirmation-guardian',
      'quote-follow-up-guardian',
      'appointment-series-guardian',
      'signature-request-guardian',
      'post-op-instructions-guardian',
      'signed-consent-copy-guardian',
      'external-order-copy-guardian',
      'satisfaction-survey-guardian',
    ]);
    // DX-565-ter: las indicaciones por WhatsApp van siempre al móvil del
    // paciente (nunca al responsable): esa variante solo tiene email. DX-171:
    // la encuesta, igual.
    const onlyEmail = new Set([
      'post-op-instructions-guardian',
      'satisfaction-survey-guardian',
    ]);
    for (const key of variants) {
      const variant = MESSAGE_CATALOG[key];
      const base = MESSAGE_CATALOG[variant.variantOf!];
      expect(base.guardianVariant).toBe(key);
      expect(base.audience).toBe('PATIENT');
      expect(variant.guardianVariant).toBeUndefined();
      for (const channel of MESSAGE_CHANNELS) {
        const b = base.channels[channel];
        const v = variant.channels[channel];
        if (onlyEmail.has(key) && channel === 'WHATSAPP') {
          expect([key, !!v]).toEqual([key, false]);
          continue;
        }
        expect(!!v).toBe(!!b);
        if (!b || !v) continue;
        expect(Object.keys(v.defaults)).toEqual(Object.keys(b.defaults));
        // Las mismas variables más {responsable}; {paciente} es el menor.
        expect([...v.variables].sort()).toEqual(
          [...b.variables, 'responsable'].sort(),
        );
        expect(v.variableDescriptions?.paciente).toMatch(/menor/);
      }
    }
    expect(LISTED_MESSAGE_KEYS).toEqual(
      MESSAGE_KEYS.filter((k) => !MESSAGE_CATALOG[k].variantOf),
    );
  });

  it('{responsable} solo existe en las variantes del responsable', () => {
    for (const key of MESSAGE_KEYS) {
      for (const channel of MESSAGE_CHANNELS) {
        const spec = MESSAGE_CATALOG[key].channels[channel];
        if (!spec) continue;
        expect([key, spec.variables.includes('responsable')]).toEqual([
          key,
          MESSAGE_CATALOG[key].audience === 'GUARDIAN',
        ]);
      }
    }
  });

  it('las variables son solo datos permitidos (ninguna de importes ni clínica)', () => {
    expect([...MESSAGE_VARIABLES].sort()).toEqual([...ALLOWED_DATA].sort());
    for (const v of MESSAGE_VARIABLES) {
      expect(FORBIDDEN_MESSAGE_VARIABLES).not.toContain(v);
      expect(MESSAGE_VARIABLE_INFO[v].description).toBeTruthy();
      expect(MESSAGE_VARIABLE_INFO[v].sample).toBeTruthy();
    }
  });

  it('el contexto de render no tiene sitio para un importe (tipo cerrado)', () => {
    // @ts-expect-error `importe` no es una variable: el tipo no la admite.
    const values: MessageValues = { importe: '20,00 USD' };
    expect(values).toBeDefined();
  });

  it('cada canal: variables del catálogo, obligatorias entre sus variables y {enlace} solo en WhatsApp (obligatorio)', () => {
    for (const key of MESSAGE_KEYS) {
      for (const channel of MESSAGE_CHANNELS) {
        const spec = MESSAGE_CATALOG[key].channels[channel];
        if (!spec) continue;
        for (const v of spec.variables) expect(ALLOWED_DATA.has(v)).toBe(true);
        for (const r of spec.required) expect(spec.variables).toContain(r);
        // DX-565-bis: la oferta sin enlace es el único WhatsApp sin {enlace}.
        const linked = channel === 'WHATSAPP' && key !== 'slot-offer-reply';
        expect([key, spec.variables.includes('enlace')]).toEqual([key, linked]);
        expect([key, spec.required.includes('enlace')]).toEqual([key, linked]);
        expect(Object.keys(spec.defaults)).toContain('es');
      }
    }
  });

  it('todo texto por defecto pasa su propia validación sin cambiar', () => {
    for (const key of MESSAGE_KEYS) {
      for (const channel of MESSAGE_CHANNELS) {
        for (const language of MESSAGE_LANGUAGES) {
          const text = defaultMessageText(key, channel, language);
          if (!text) continue;
          expect([
            key,
            channel,
            language,
            validateMessageTemplate(key, channel, text),
          ]).toEqual([key, channel, language, { ok: true, text }]);
        }
      }
    }
  });

  it('DX-565-bis: ningún mensaje deja al responsable con el texto por defecto: todos los que le escriben tienen variante', () => {
    for (const key of MESSAGE_KEYS) {
      expect([key, MESSAGE_CATALOG[key].guardianUsesDefault]).toEqual([
        key,
        false,
      ]);
    }
    expect(
      LISTED_MESSAGE_KEYS.filter((k) => MESSAGE_CATALOG[k].guardianVariant),
    ).toEqual([
      'appointment-reminder',
      'appointment-confirmation',
      'quote-follow-up',
      'appointment-series',
      'signature-request',
      'post-op-instructions',
      'signed-consent-copy',
      'external-order-copy',
      'satisfaction-survey',
    ]);
  });

  it('DX-565-bis: todos los mensajes tienen texto por defecto en español y en inglés', () => {
    for (const key of MESSAGE_KEYS) {
      for (const channel of MESSAGE_CHANNELS) {
        const spec = MESSAGE_CATALOG[key].channels[channel];
        if (!spec) continue;
        expect([key, channel, Object.keys(spec.defaults)]).toEqual([
          key,
          channel,
          ['es', 'en'],
        ]);
      }
    }
  });

  it('el ejemplo de {enlace} es un dominio reservado (RFC 2606), nunca uno que pueda ser una clínica', () => {
    expect(new URL(MESSAGE_VARIABLE_INFO.enlace.sample).hostname).toBe(
      'example.com',
    );
  });

  it('los idiomas del catálogo son los de los emails', () => {
    expect([...MESSAGE_LANGUAGES]).toEqual([...EMAIL_LOCALES]);
  });

  it('idiomas ofrecidos: español siempre; inglés si la clínica ofrece alguna variante', () => {
    expect(offeredMessageLanguages(['es'])).toEqual(['es']);
    expect(offeredMessageLanguages([])).toEqual(['es']);
    expect(offeredMessageLanguages(['es', 'en-US', 'pt-BR'])).toEqual([
      'es',
      'en',
    ]);
    expect(offeredMessageLanguages(['ca'])).toEqual(['es']);
  });

  it('DX-565-ter: cada mensaje tiene su grupo (la variante, el de su mensaje); la reserva online, una clave por estado', () => {
    for (const key of MESSAGE_KEYS) {
      const spec = MESSAGE_CATALOG[key];
      expect(MESSAGE_GROUPS).toContain(spec.group);
      if (spec.variantOf) {
        expect([key, spec.group]).toEqual([
          key,
          MESSAGE_CATALOG[spec.variantOf].group,
        ]);
      }
    }
    expect(
      MESSAGE_KEYS.filter((k) => MESSAGE_CATALOG[k].group === 'ONLINE_BOOKING'),
    ).toEqual([
      'online-booking-received-booked',
      'online-booking-received-accepted',
      'online-booking-received-requested',
    ]);
    for (const key of MESSAGE_KEYS) {
      expect([key, MESSAGE_CATALOG[key].emailTemplate ?? null]).toEqual([
        key,
        MESSAGE_CATALOG[key].group === 'ONLINE_BOOKING'
          ? 'online-booking-received'
          : key === 'appointment-reminder-family'
            ? 'appointment-reminder'
            : null,
      ]);
      expect(key.length).toBeLessThanOrEqual(64);
      expect(key).toMatch(/^[a-z]+(-[a-z]+)*$/);
    }
  });

  it('DX-565-ter: {fechas} es obligatoria en la serie y en su variante, y solo allí', () => {
    for (const key of MESSAGE_KEYS) {
      for (const channel of MESSAGE_CHANNELS) {
        const spec = MESSAGE_CATALOG[key].channels[channel];
        if (!spec) continue;
        const series =
          key === 'appointment-series' || key === 'appointment-series-guardian';
        expect([key, spec.variables.includes('fechas')]).toEqual([key, series]);
        expect([key, spec.required.includes('fechas')]).toEqual([key, series]);
      }
    }
    expect(MESSAGE_VARIABLE_INFO.fechas.block).toBe(true);
  });

  it('DX-563: {citas} es obligatoria en el recordatorio del grupo familiar, y solo allí', () => {
    for (const key of MESSAGE_KEYS) {
      for (const channel of MESSAGE_CHANNELS) {
        const spec = MESSAGE_CATALOG[key].channels[channel];
        if (!spec) continue;
        const family = key === 'appointment-reminder-family';
        expect([key, spec.variables.includes('citas')]).toEqual([key, family]);
        expect([key, spec.required.includes('citas')]).toEqual([key, family]);
      }
    }
    expect(MESSAGE_VARIABLE_INFO.citas.block).toBe(true);
  });

  it('DX-565-ter: {documento} solo en la copia de la orden', () => {
    for (const key of MESSAGE_KEYS) {
      for (const channel of MESSAGE_CHANNELS) {
        const spec = MESSAGE_CATALOG[key].channels[channel];
        if (!spec) continue;
        expect([key, spec.variables.includes('documento')]).toEqual([
          key,
          key.startsWith('external-order-copy'),
        ]);
      }
    }
  });

  it('DX-565-ter: patientMessageLanguage elige el idioma del paciente si hay texto; si no, español', () => {
    expect(patientMessageLanguage('en-GB')).toBe('en');
    expect(patientMessageLanguage('en')).toBe('en');
    expect(patientMessageLanguage('pt-BR')).toBe('es');
    expect(patientMessageLanguage(null)).toBe('es');
  });
});
