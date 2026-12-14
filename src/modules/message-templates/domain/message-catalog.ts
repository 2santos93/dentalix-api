import type { MessageVariable } from './message-variables';

/**
 * DX-565: catálogo CERRADO de los mensajes al paciente que la clínica puede
 * reescribir. Por clave: los canales, y por canal los idiomas con
 * texto por defecto, las variables permitidas, las obligatorias y el texto
 * por defecto, que es el que sale hoy (la prueba de equivalencia lo
 * comprueba). Sin fila guardada, el mensaje sale con el código de siempre.
 *
 * Qué NO es editable (estructura fija del layout): cabecera y saludo, botón
 * con su enlace, pie, baja (DX-128), política de cancelación, anamnesis,
 * calendario, «Antes de tu cita» (DX-564), la lista de fechas de una serie,
 * el aviso del código de firma y las notas de caducidad.
 *
 * Sintaxis del texto: `{variable}` y tramos opcionales entre corchetes, que
 * solo salen si TODAS sus variables tienen valor: «Hola[ {paciente}]»,
 * «[ con {profesional}]». DX-565-bis: `{{`, `}}`, `[[` y `]]` escriben la
 * llave o el corchete como texto.
 *
 * DX-565-bis: el mensaje al responsable de un menor es una VARIANTE con su
 * propia clave (`…-guardian`), su texto por defecto (el de siempre) y sus
 * variables: `{paciente}` es el menor y `{responsable}`, quien lo recibe. La
 * oferta de hueco sin enlace (`slot-offer-reply`) es otra clave.
 */
export const MESSAGE_KEYS = [
  'appointment-reminder',
  'appointment-reminder-guardian',
  'appointment-confirmation',
  'slot-offer',
  'slot-offer-reply',
  'quote-follow-up',
  'quote-follow-up-guardian',
  'appointment-series',
  'appointment-series-guardian',
  'signature-request',
  'signature-request-guardian',
] as const;
export type MessageKey = (typeof MESSAGE_KEYS)[number];

export const MESSAGE_CHANNELS = ['EMAIL', 'WHATSAPP'] as const;
export type MessageChannel = (typeof MESSAGE_CHANNELS)[number];

/** Idiomas con texto por defecto (los de `EMAIL_LOCALES`). */
export const MESSAGE_LANGUAGES = ['es', 'en'] as const;
export type MessageLanguage = (typeof MESSAGE_LANGUAGES)[number];

/** Topes (caracteres, tras normalizar). */
export const MESSAGE_SUBJECT_MAX = 150;
export const MESSAGE_EMAIL_BODY_MAX = 2000;
export const MESSAGE_WHATSAPP_BODY_MAX = 1000;

/**
 * Topes del texto YA renderizado (con valores reales). Al guardar se calcula
 * el peor caso con el largo máximo de cada variable; al enviar, si un texto
 * se pasa, sale el texto por defecto. WhatsApp deja sitio al cuestionario de
 * salud y a «Antes de tu cita» dentro de los 1500 del mensaje entero.
 */
// DX-565-bis: 250 (antes 200) para que quepa el asunto por defecto de la
// variante del responsable, que nombra al menor y a la clínica.
export const MESSAGE_SUBJECT_RENDERED_MAX = 250;
export const MESSAGE_EMAIL_BODY_RENDERED_MAX = 4000;
export const MESSAGE_WHATSAPP_RENDERED_MAX = 1300;

export function messageRenderedBodyMax(channel: MessageChannel): number {
  return channel === 'EMAIL'
    ? MESSAGE_EMAIL_BODY_RENDERED_MAX
    : MESSAGE_WHATSAPP_RENDERED_MAX;
}

/**
 * DX-565: la sintaxis y sus límites, para la ayuda del editor (GET).
 */
export const MESSAGE_SYNTAX_HELP =
  'Escribe las variables entre llaves, como {paciente}. Lo que va entre corchetes solo sale si todas sus variables tienen valor, como [ con {profesional}]. Una línea en blanco separa párrafos. Para escribir una llave o un corchete como texto, duplícalo: {{ sale «{», }} sale «}», [[ sale «[» y ]] sale «]». Sin enlaces, direcciones web, correos ni HTML: en el email el enlace va en el botón y en WhatsApp con {enlace}.';

export function messageBodyMax(channel: MessageChannel): number {
  return channel === 'EMAIL'
    ? MESSAGE_EMAIL_BODY_MAX
    : MESSAGE_WHATSAPP_BODY_MAX;
}

export interface MessageText {
  /** Solo email; null en WhatsApp. */
  subject: string | null;
  body: string;
}

export interface MessageChannelSpec {
  /** Variables del cuerpo (y del asunto, salvo `{enlace}`). */
  variables: readonly MessageVariable[];
  /** Variables que el cuerpo tiene que llevar. */
  required: readonly MessageVariable[];
  /** Texto por defecto por idioma: los idiomas que se pueden editar. */
  defaults: Readonly<Partial<Record<MessageLanguage, MessageText>>>;
  /**
   * DX-565-bis: lo que una variable significa en ESTE mensaje cuando no es lo
   * de siempre (en la variante del responsable, `{paciente}` es el menor).
   */
  variableDescriptions?: Readonly<Partial<Record<MessageVariable, string>>>;
  /**
   * Como `endSentence`: tras CUALQUIER variable que acabe en «.», el «.» del
   * texto no se dobla (el texto de siempre de ese mensaje lo hace así). Sin
   * él, solo tras `{hora}` y `{caduca}` («9:30 a. m.»).
   */
  endSentence?: boolean;
}

export type MessageAudience = 'PATIENT' | 'GUARDIAN';

export interface MessageSpec {
  key: MessageKey;
  /** Título en Ajustes › Mensajes. */
  title: string;
  /** Qué es y cuándo sale. */
  description: string;
  /** Con artículo, para los errores: «no se puede usar en el recordatorio». */
  noun: string;
  /**
   * Al responsable de un menor le llega siempre el texto por defecto: el
   * mensaje también le llega y no tiene variante propia. DX-565-bis: todos
   * los que van al responsable la tienen (`guardianVariant`).
   */
  guardianUsesDefault: boolean;
  /** DX-565-bis: a quién escribe: al paciente o al responsable de un menor. */
  audience: MessageAudience;
  /** DX-565-bis: la variante para el responsable de un menor (su propia clave). */
  guardianVariant?: MessageKey;
  /** DX-565-bis: el mensaje del que esta es la variante del responsable. */
  variantOf?: MessageKey;
  channels: Readonly<Partial<Record<MessageChannel, MessageChannelSpec>>>;
}

const APPOINTMENT_VARS: readonly MessageVariable[] = [
  'paciente',
  'clinica',
  'sede',
  'direccion',
  'fecha',
  'hora',
  'profesional',
];

/** DX-565-bis: la variable `{paciente}` en las variantes del responsable. */
const MINOR_PATIENT_DESCRIPTION =
  'Nombre de pila del menor (el paciente). El mensaje va a quien responde por él.';
const GUARDIAN_DESCRIPTIONS = { paciente: MINOR_PATIENT_DESCRIPTION } as const;
const GUARDIAN_DESCRIPTION_SUFFIX =
  ' Esta es la versión que recibe quien responde por un menor.';

export const MESSAGE_CATALOG: Readonly<Record<MessageKey, MessageSpec>> = {
  'appointment-reminder': {
    key: 'appointment-reminder',
    title: 'Recordatorio de cita',
    description:
      'El email automático antes de la cita. El botón para confirmar, la política de cancelación, el cuestionario de salud, el calendario y las indicaciones previas se añaden solos.',
    noun: 'el recordatorio',
    guardianUsesDefault: false,
    audience: 'PATIENT',
    guardianVariant: 'appointment-reminder-guardian',
    channels: {
      EMAIL: {
        variables: APPOINTMENT_VARS,
        required: [],
        defaults: {
          es: {
            subject: 'Recordatorio de tu cita en {clinica}',
            body:
              'Te recordamos tu cita en {clinica}.\n\n' +
              'Fecha y hora: {fecha}[ a las {hora}] (hora de la sede)\n\n' +
              'Sede: {sede}[ ({direccion})]\n\n' +
              '[Profesional: {profesional}]',
          },
          en: {
            subject: 'Reminder: your appointment at {clinica}',
            body:
              'This is a reminder of your appointment at {clinica}.\n\n' +
              'Date and time: {fecha}[ a las {hora}] (local time at the clinic)\n\n' +
              'Location: {sede}[ ({direccion})]\n\n' +
              '[Provider: {profesional}]',
          },
        },
      },
    },
  },
  'appointment-reminder-guardian': {
    key: 'appointment-reminder-guardian',
    title: 'Recordatorio de cita (responsable de un menor)',
    description:
      'El recordatorio de la cita de un menor, que recibe quien responde por él.' +
      GUARDIAN_DESCRIPTION_SUFFIX,
    noun: 'el recordatorio al responsable',
    guardianUsesDefault: false,
    audience: 'GUARDIAN',
    variantOf: 'appointment-reminder',
    channels: {
      EMAIL: {
        variables: [...APPOINTMENT_VARS, 'responsable'],
        required: [],
        variableDescriptions: GUARDIAN_DESCRIPTIONS,
        defaults: {
          es: {
            subject: 'Recordatorio de la cita de {paciente} en {clinica}',
            body:
              'Te recordamos la cita de {paciente} en {clinica}.\n\n' +
              'Fecha y hora: {fecha}[ a las {hora}] (hora de la sede)\n\n' +
              'Sede: {sede}[ ({direccion})]\n\n' +
              '[Profesional: {profesional}]',
          },
          en: {
            subject: 'Reminder: {paciente}’s appointment at {clinica}',
            body:
              'This is a reminder of {paciente}’s appointment at {clinica}.\n\n' +
              'Date and time: {fecha}[ a las {hora}] (local time at the clinic)\n\n' +
              'Location: {sede}[ ({direccion})]\n\n' +
              '[Provider: {profesional}]',
          },
        },
      },
    },
  },
  'appointment-confirmation': {
    key: 'appointment-confirmation',
    title: 'Confirmación de cita por WhatsApp',
    description:
      'El mensaje prellenado de WhatsApp con el enlace para confirmar, cancelar o pedir que te llamen. El cuestionario de salud y las indicaciones previas se añaden solos.',
    noun: 'la confirmación por WhatsApp',
    guardianUsesDefault: false,
    audience: 'PATIENT',
    channels: {
      WHATSAPP: {
        variables: [...APPOINTMENT_VARS, 'enlace'],
        required: ['enlace'],
        defaults: {
          es: {
            subject: null,
            body: 'Hola[ {paciente}], te recordamos tu cita del {fecha} a las {hora}[ con {profesional}] en {sede}[ ({direccion})]. Confírmala, cancélala o pide que te llamemos aquí: {enlace}',
          },
          en: {
            subject: null,
            body: 'Hello[ {paciente}], this is a reminder of your appointment on {fecha} at {hora}[ with {profesional}] at {sede}[ ({direccion})]. Confirm it, cancel it or ask us to call you here: {enlace}',
          },
        },
      },
    },
  },
  'slot-offer': {
    key: 'slot-offer',
    title: 'Oferta de hueco libre',
    description:
      'La oferta con enlace de un hueco que se liberó, por email o WhatsApp. La caducidad y el botón se añaden solos en el email.',
    noun: 'la oferta de hueco',
    guardianUsesDefault: false,
    audience: 'PATIENT',
    channels: {
      EMAIL: {
        variables: [
          'paciente',
          'clinica',
          'sede',
          'fecha',
          'hora',
          'profesional',
          'caduca',
        ],
        required: [],
        defaults: {
          es: {
            subject: '{clinica} tiene un hueco libre para ti',
            body:
              'Se liberó un hueco el {fecha}[ a las {hora}] en {sede}[ con {profesional}].\n\n' +
              'Si te viene bien, ábrelo y acéptalo: se lo queda el primero que lo acepte. Si no, puedes rechazarlo desde el mismo enlace.',
          },
          // DX-565-bis: la oferta, también en inglés.
          en: {
            subject: '{clinica} has an open slot for you',
            body:
              'A slot opened up on {fecha}[ a las {hora}] at {sede}[ with {profesional}].\n\n' +
              'If it suits you, open it and accept it: the first person to accept it gets it. If not, you can decline it from the same link.',
          },
        },
      },
      WHATSAPP: {
        variables: [
          'paciente',
          'clinica',
          'sede',
          'fecha',
          'hora',
          'profesional',
          'caduca',
          'enlace',
        ],
        required: ['enlace'],
        // `linkOfferMessage` de siempre cierra la frase con `endSentence`.
        endSentence: true,
        defaults: {
          es: {
            subject: null,
            body: 'Hola[ {paciente}], te escribimos de {sede}. Se liberó un hueco el {fecha} a las {hora}[ con {profesional}]. Si te viene bien, acéptalo aquí (se lo queda el primero que lo acepte): {enlace}',
          },
          en: {
            subject: null,
            body: 'Hello[ {paciente}], this is {sede}. A slot opened up on {fecha} at {hora}[ with {profesional}]. If it suits you, accept it here (the first person to accept it gets it): {enlace}',
          },
        },
      },
    },
  },
  'slot-offer-reply': {
    key: 'slot-offer-reply',
    title: 'Oferta de hueco por WhatsApp sin enlace',
    description:
      'El mensaje prellenado de «Ofrecer por WhatsApp»: el paciente contesta por el mismo chat y la recepción le reserva el hueco. No lleva enlace.',
    noun: 'la oferta de hueco sin enlace',
    guardianUsesDefault: false,
    audience: 'PATIENT',
    channels: {
      WHATSAPP: {
        variables: [
          'paciente',
          'clinica',
          'sede',
          'fecha',
          'hora',
          'profesional',
        ],
        required: [],
        endSentence: true,
        defaults: {
          es: {
            subject: null,
            body: 'Hola[ {paciente}], te escribimos de {sede}. Se liberó un hueco el {fecha} a las {hora}[ con {profesional}]. ¿Te gustaría tomarlo? Respóndenos por aquí y te lo reservamos.',
          },
          en: {
            subject: null,
            body: 'Hello[ {paciente}], this is {sede}. A slot opened up on {fecha} at {hora}[ with {profesional}]. Would you like to take it? Reply here and we will book it for you.',
          },
        },
      },
    },
  },
  'quote-follow-up': {
    key: 'quote-follow-up',
    title: 'Seguimiento de presupuesto',
    description:
      'El aviso automático de un presupuesto presentado y sin respuesta. Los enlaces de las opciones, la caducidad y la baja se añaden solos.',
    noun: 'el seguimiento del presupuesto',
    guardianUsesDefault: false,
    audience: 'PATIENT',
    guardianVariant: 'quote-follow-up-guardian',
    channels: {
      EMAIL: {
        variables: ['paciente', 'clinica'],
        required: [],
        defaults: {
          es: {
            subject: 'Tienes un presupuesto pendiente en {clinica}',
            body: 'Tienes un presupuesto pendiente de revisar en {clinica}.',
          },
          en: {
            subject: 'You have a pending quote at {clinica}',
            body: 'You have a quote waiting for review at {clinica}.',
          },
        },
      },
    },
  },
  'quote-follow-up-guardian': {
    key: 'quote-follow-up-guardian',
    title: 'Seguimiento de presupuesto (responsable de un menor)',
    description:
      'El aviso de un presupuesto de un menor, presentado y sin respuesta.' +
      GUARDIAN_DESCRIPTION_SUFFIX,
    noun: 'el seguimiento del presupuesto al responsable',
    guardianUsesDefault: false,
    audience: 'GUARDIAN',
    variantOf: 'quote-follow-up',
    channels: {
      EMAIL: {
        variables: ['paciente', 'responsable', 'clinica'],
        required: [],
        variableDescriptions: GUARDIAN_DESCRIPTIONS,
        defaults: {
          es: {
            subject: 'Hay un presupuesto de {paciente} pendiente en {clinica}',
            body: 'Hay un presupuesto de {paciente} pendiente de revisar en {clinica}.',
          },
          en: {
            subject: 'There is a pending quote for {paciente} at {clinica}',
            body: 'There is a quote for {paciente} waiting for review at {clinica}.',
          },
        },
      },
    },
  },
  'appointment-series': {
    key: 'appointment-series',
    title: 'Aviso de serie de citas',
    description:
      'El email único al crear una serie de citas. La lista de fechas y la baja se añaden solas.',
    noun: 'el aviso de la serie de citas',
    guardianUsesDefault: false,
    audience: 'PATIENT',
    guardianVariant: 'appointment-series-guardian',
    channels: {
      EMAIL: {
        variables: ['paciente', 'clinica', 'sede', 'profesional', 'cantidad'],
        required: [],
        defaults: {
          es: {
            subject: 'Tus próximas citas en {clinica}',
            body: 'Te agendamos {cantidad} citas en {sede}[ con {profesional}].',
          },
          en: {
            subject: 'Your upcoming appointments at {clinica}',
            body: 'We booked {cantidad} appointments for you at {sede}[ with {profesional}].',
          },
        },
      },
    },
  },
  'appointment-series-guardian': {
    key: 'appointment-series-guardian',
    title: 'Aviso de serie de citas (responsable de un menor)',
    description:
      'El email único al crear una serie de citas de un menor.' +
      GUARDIAN_DESCRIPTION_SUFFIX,
    noun: 'el aviso de la serie de citas al responsable',
    guardianUsesDefault: false,
    audience: 'GUARDIAN',
    variantOf: 'appointment-series',
    channels: {
      EMAIL: {
        variables: [
          'paciente',
          'responsable',
          'clinica',
          'sede',
          'profesional',
          'cantidad',
        ],
        required: [],
        variableDescriptions: GUARDIAN_DESCRIPTIONS,
        defaults: {
          es: {
            subject: 'Las próximas citas de {paciente} en {clinica}',
            body: 'Agendamos {cantidad} citas de {paciente} en {sede}[ con {profesional}].',
          },
          en: {
            subject: 'Upcoming appointments for {paciente} at {clinica}',
            body: 'We booked {cantidad} appointments for {paciente} at {sede}[ with {profesional}].',
          },
        },
      },
    },
  },
  'signature-request': {
    key: 'signature-request',
    title: 'Documento para firmar',
    description:
      'El email con el enlace para firmar a distancia. El aviso del código de 6 dígitos, la caducidad y el botón se añaden solos.',
    noun: 'la solicitud de firma',
    guardianUsesDefault: false,
    audience: 'PATIENT',
    guardianVariant: 'signature-request-guardian',
    channels: {
      EMAIL: {
        variables: ['paciente', 'clinica', 'caduca'],
        required: [],
        defaults: {
          es: {
            subject: '{clinica} te envió un documento para firmar',
            body: '{clinica} te envió un documento para que lo leas y lo firmes desde tu teléfono o tu computador.',
          },
          en: {
            subject: '{clinica} sent you a document to sign',
            body: '{clinica} sent you a document to read and sign from your phone or computer.',
          },
        },
      },
    },
  },
  'signature-request-guardian': {
    key: 'signature-request-guardian',
    title: 'Documento para firmar (responsable de un menor)',
    description:
      'El email con el enlace para firmar a distancia un documento de un menor.' +
      GUARDIAN_DESCRIPTION_SUFFIX,
    noun: 'la solicitud de firma al responsable',
    guardianUsesDefault: false,
    audience: 'GUARDIAN',
    variantOf: 'signature-request',
    channels: {
      EMAIL: {
        variables: ['paciente', 'responsable', 'clinica', 'caduca'],
        required: [],
        variableDescriptions: GUARDIAN_DESCRIPTIONS,
        defaults: {
          es: {
            subject: '{clinica} te envió un documento para firmar',
            body: '{clinica} te envió un documento de {paciente} para que lo leas y lo firmes desde tu teléfono o tu computador.',
          },
          en: {
            subject: '{clinica} sent you a document to sign',
            body: '{clinica} sent you a document for {paciente} to read and sign from your phone or computer.',
          },
        },
      },
    },
  },
};

/** DX-565-bis: los mensajes de la lista de Ajustes (las variantes van dentro). */
export const LISTED_MESSAGE_KEYS: readonly MessageKey[] = MESSAGE_KEYS.filter(
  (key) => !MESSAGE_CATALOG[key].variantOf,
);

export function isMessageKey(value: string): value is MessageKey {
  return (MESSAGE_KEYS as readonly string[]).includes(value);
}

export function isMessageChannel(value: string): value is MessageChannel {
  return (MESSAGE_CHANNELS as readonly string[]).includes(value);
}

export function isMessageLanguage(value: string): value is MessageLanguage {
  return (MESSAGE_LANGUAGES as readonly string[]).includes(value);
}

/** El canal de una clave, o null si esa clave no se envía por ese canal. */
export function messageChannelSpec(
  key: MessageKey,
  channel: MessageChannel,
): MessageChannelSpec | null {
  return MESSAGE_CATALOG[key].channels[channel] ?? null;
}

/** Texto por defecto de (clave, canal, idioma), o null si no existe. */
export function defaultMessageText(
  key: MessageKey,
  channel: MessageChannel,
  language: MessageLanguage,
): MessageText | null {
  return messageChannelSpec(key, channel)?.defaults[language] ?? null;
}

/**
 * Los idiomas editables para la clínica: los del catálogo que su lista de
 * idiomas de pacientes ofrece (por idioma base: «en-US» ofrece «en»). El
 * español, siempre (es el de la clínica).
 */
export function offeredMessageLanguages(
  patientLanguages: readonly string[],
): MessageLanguage[] {
  const bases = new Set(
    patientLanguages.map((tag) => tag.trim().toLowerCase().split('-')[0]),
  );
  return MESSAGE_LANGUAGES.filter((l) => l === 'es' || bases.has(l));
}
