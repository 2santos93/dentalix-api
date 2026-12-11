import { EMAIL_LOCALES } from '../../notifications/email/domain/email-message';
import {
  LISTED_MESSAGE_KEYS,
  MESSAGE_CATALOG,
  MESSAGE_CHANNELS,
  MESSAGE_KEYS,
  MESSAGE_LANGUAGES,
  defaultMessageText,
  offeredMessageLanguages,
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
]);

describe('DX-565: catálogo de mensajes editables', () => {
  it('es un catálogo cerrado: 11 claves con sus canales (DX-565-bis: variantes del responsable y oferta sin enlace)', () => {
    expect(
      Object.fromEntries(
        MESSAGE_KEYS.map((k) => [k, Object.keys(MESSAGE_CATALOG[k].channels)]),
      ),
    ).toEqual({
      'appointment-reminder': ['EMAIL'],
      'appointment-reminder-guardian': ['EMAIL'],
      'appointment-confirmation': ['WHATSAPP'],
      'slot-offer': ['EMAIL', 'WHATSAPP'],
      'slot-offer-reply': ['WHATSAPP'],
      'quote-follow-up': ['EMAIL'],
      'quote-follow-up-guardian': ['EMAIL'],
      'appointment-series': ['EMAIL'],
      'appointment-series-guardian': ['EMAIL'],
      'signature-request': ['EMAIL'],
      'signature-request-guardian': ['EMAIL'],
    });
    for (const key of MESSAGE_KEYS) expect(MESSAGE_CATALOG[key].key).toBe(key);
  });

  it('DX-565-bis: cada variante del responsable apunta a su mensaje y viceversa, con los mismos canales e idiomas', () => {
    const variants = MESSAGE_KEYS.filter(
      (k) => MESSAGE_CATALOG[k].audience === 'GUARDIAN',
    );
    expect(variants).toEqual([
      'appointment-reminder-guardian',
      'quote-follow-up-guardian',
      'appointment-series-guardian',
      'signature-request-guardian',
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
      'quote-follow-up',
      'appointment-series',
      'signature-request',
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
});
