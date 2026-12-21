import { resolveCatalogLanguage } from '../../../shared/i18n/patient-language';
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
  // DX-563: las citas del grupo familiar en un solo recordatorio.
  'appointment-reminder-family',
  'appointment-confirmation',
  // DX-565-quater: la confirmación por WhatsApp que va al responsable.
  'appointment-confirmation-guardian',
  'slot-offer',
  'slot-offer-reply',
  'quote-follow-up',
  'quote-follow-up-guardian',
  'appointment-series',
  'appointment-series-guardian',
  'signature-request',
  'signature-request-guardian',
  // DX-565-ter: seis mensajes más (la reserva online, uno por estado).
  'payment-link',
  'payment-report-rejected',
  'post-op-instructions',
  'post-op-instructions-guardian',
  'signed-consent-copy',
  'signed-consent-copy-guardian',
  'external-order-copy',
  'external-order-copy-guardian',
  'online-booking-received-booked',
  'online-booking-received-accepted',
  'online-booking-received-requested',
  // DX-171: la encuesta de satisfacción tras la visita.
  'satisfaction-survey',
  'satisfaction-survey-guardian',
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

/**
 * DX-565-ter: el grupo de la lista de Ajustes › Mensajes, en este orden. La
 * web pone el rótulo de cada uno.
 */
export const MESSAGE_GROUPS = [
  'APPOINTMENTS',
  'ONLINE_BOOKING',
  'SLOT_OFFERS',
  'PAYMENTS',
  'DOCUMENTS',
] as const;
export type MessageGroup = (typeof MESSAGE_GROUPS)[number];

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
  /** DX-565-ter: el grupo de la lista (el de su mensaje, en una variante). */
  group: MessageGroup;
  /**
   * DX-565-ter: la plantilla de email con la que sale cuando no se llama
   * como la clave (los tres estados de la reserva online y, en DX-563, el
   * recordatorio del grupo familiar). Sin el campo, la
   * de la clave o, en una variante, la de su mensaje.
   */
  emailTemplate?: string;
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

/** DX-565-ter: la serie lleva su lista de fechas como variable. */
const SERIES_VARS: readonly MessageVariable[] = [
  'paciente',
  'clinica',
  'sede',
  'profesional',
  'cantidad',
  'fechas',
];

/** DX-565-bis: la variable `{paciente}` en las variantes del responsable. */
const MINOR_PATIENT_DESCRIPTION =
  'Nombre de pila del menor (el paciente). El mensaje va a quien responde por él.';
const GUARDIAN_DESCRIPTIONS = { paciente: MINOR_PATIENT_DESCRIPTION } as const;
const GUARDIAN_DESCRIPTION_SUFFIX =
  ' Esta es la versión que recibe quien responde por un menor.';

/** DX-565-ter: las variables del acuse de la reserva online. */
const ONLINE_BOOKING_VARS: readonly MessageVariable[] = [
  'paciente',
  'clinica',
  'sede',
  'fecha',
  'hora',
  'profesional',
];

/**
 * DX-565-ter: la cita reservada y la solicitud aceptada dicen lo mismo (el
 * texto de siempre); cada una es su propia clave para poder distinguirlas.
 */
function onlineBookingBooked(): MessageChannelSpec {
  return {
    variables: ONLINE_BOOKING_VARS,
    required: [],
    defaults: {
      es: {
        subject: 'Tu cita en {clinica} está reservada',
        body:
          'Tu cita quedó reservada para el {fecha}[ a las {hora}] en {sede}[ con {profesional}].\n\n' +
          'Desde el enlace puedes confirmarla o, si no puedes ir, cancelarla para que otra persona aproveche la hora.',
      },
      en: {
        subject: 'Your appointment at {clinica} is booked',
        body:
          'Your appointment is booked for {fecha}[ a las {hora}] at {sede}[ with {profesional}].\n\n' +
          'From the link you can confirm it or, if you cannot make it, cancel it so that someone else can use the time.',
      },
    },
  };
}

/**
 * El wa.me de la confirmación (DX-565): el texto de siempre. DX-565-quater: la
 * variante del responsable sale con el mismo, byte a byte.
 */
const CONFIRMATION_WHATSAPP_DEFAULTS: MessageChannelSpec['defaults'] = {
  es: {
    subject: null,
    body: 'Hola[ {paciente}], te recordamos tu cita del {fecha} a las {hora}[ con {profesional}] en {sede}[ ({direccion})]. Confírmala, cancélala o pide que te llamemos aquí: {enlace}',
  },
  en: {
    subject: null,
    body: 'Hello[ {paciente}], this is a reminder of your appointment on {fecha} at {hora}[ with {profesional}] at {sede}[ ({direccion})]. Confirm it, cancel it or ask us to call you here: {enlace}',
  },
};

export const MESSAGE_CATALOG: Readonly<Record<MessageKey, MessageSpec>> = {
  'appointment-reminder': {
    key: 'appointment-reminder',
    title: 'Recordatorio de cita',
    description:
      'El email automático antes de la cita. El botón para confirmar, la política de cancelación, el cuestionario de salud, el calendario y las indicaciones previas se añaden solos.',
    noun: 'el recordatorio',
    guardianUsesDefault: false,
    audience: 'PATIENT',
    group: 'APPOINTMENTS',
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
    group: 'APPOINTMENTS',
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
  'appointment-reminder-family': {
    key: 'appointment-reminder-family',
    title: 'Recordatorio de citas del grupo familiar',
    description:
      'El email único antes de las citas agendadas juntas, que recibe quien es responsable del grupo, con la lista de citas ({citas}). Los enlaces para confirmar cada una, la política de cancelación, el cuestionario de salud y la baja se añaden solos.',
    noun: 'el recordatorio del grupo familiar',
    guardianUsesDefault: false,
    audience: 'PATIENT',
    group: 'APPOINTMENTS',
    emailTemplate: 'appointment-reminder',
    channels: {
      EMAIL: {
        variables: [
          'clinica',
          'sede',
          'direccion',
          'fecha',
          'cantidad',
          'citas',
        ],
        required: ['citas'],
        variableDescriptions: { cantidad: 'Cuántas citas lleva el mensaje.' },
        endSentence: true,
        defaults: {
          es: {
            subject:
              'Recordatorio de las citas de tu grupo familiar en {clinica}',
            body:
              'Te recordamos las citas de tu grupo familiar en {clinica}.\n\n' +
              'Fecha: {fecha}\n\n' +
              'Sede: {sede}[ ({direccion})]\n\n' +
              'Citas (hora de la sede):\n{citas}',
          },
          en: {
            subject: 'Reminder: your family group’s appointments at {clinica}',
            body:
              'This is a reminder of your family group’s appointments at {clinica}.\n\n' +
              'Date: {fecha}\n\n' +
              'Location: {sede}[ ({direccion})]\n\n' +
              'Appointments (local time at the clinic):\n{citas}',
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
    group: 'APPOINTMENTS',
    guardianVariant: 'appointment-confirmation-guardian',
    channels: {
      WHATSAPP: {
        variables: [...APPOINTMENT_VARS, 'enlace'],
        required: ['enlace'],
        defaults: CONFIRMATION_WHATSAPP_DEFAULTS,
      },
    },
  },
  // DX-565-quater: el wa.me de la confirmación va al móvil del responsable de
  // avisos (la regla de DX-126-ter/DX-203). Su texto por defecto es el de
  // siempre, que saluda al menor por su nombre de pila.
  'appointment-confirmation-guardian': {
    key: 'appointment-confirmation-guardian',
    title: 'Confirmación de cita por WhatsApp (responsable de un menor)',
    description:
      'El mensaje prellenado de WhatsApp con el enlace de confirmación de la cita de un menor, que se abre en el móvil de quien recibe sus avisos.' +
      GUARDIAN_DESCRIPTION_SUFFIX,
    noun: 'la confirmación por WhatsApp al responsable',
    guardianUsesDefault: false,
    audience: 'GUARDIAN',
    group: 'APPOINTMENTS',
    variantOf: 'appointment-confirmation',
    channels: {
      WHATSAPP: {
        variables: [...APPOINTMENT_VARS, 'enlace', 'responsable'],
        required: ['enlace'],
        variableDescriptions: GUARDIAN_DESCRIPTIONS,
        defaults: CONFIRMATION_WHATSAPP_DEFAULTS,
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
    group: 'SLOT_OFFERS',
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
    group: 'SLOT_OFFERS',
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
    group: 'PAYMENTS',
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
    group: 'PAYMENTS',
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
      'El email único al crear una serie de citas, con la lista de fechas ({fechas}). La baja se añade sola.',
    noun: 'el aviso de la serie de citas',
    guardianUsesDefault: false,
    audience: 'PATIENT',
    group: 'APPOINTMENTS',
    guardianVariant: 'appointment-series-guardian',
    channels: {
      EMAIL: {
        variables: SERIES_VARS,
        // DX-565-ter: la lista de fechas va en el texto y no se puede quitar.
        required: ['fechas'],
        defaults: {
          es: {
            subject: 'Tus próximas citas en {clinica}',
            body:
              'Te agendamos {cantidad} citas en {sede}[ con {profesional}].\n\n' +
              'Fechas y horas:\n{fechas}',
          },
          en: {
            subject: 'Your upcoming appointments at {clinica}',
            body:
              'We booked {cantidad} appointments for you at {sede}[ with {profesional}].\n\n' +
              'Dates and times:\n{fechas}',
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
    group: 'APPOINTMENTS',
    variantOf: 'appointment-series',
    channels: {
      EMAIL: {
        variables: [...SERIES_VARS, 'responsable'],
        required: ['fechas'],
        variableDescriptions: GUARDIAN_DESCRIPTIONS,
        defaults: {
          es: {
            subject: 'Las próximas citas de {paciente} en {clinica}',
            body:
              'Agendamos {cantidad} citas de {paciente} en {sede}[ con {profesional}].\n\n' +
              'Fechas y horas:\n{fechas}',
          },
          en: {
            subject: 'Upcoming appointments for {paciente} at {clinica}',
            body:
              'We booked {cantidad} appointments for {paciente} at {sede}[ with {profesional}].\n\n' +
              'Dates and times:\n{fechas}',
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
    group: 'DOCUMENTS',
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
    group: 'DOCUMENTS',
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
  // DX-565-ter: el enlace de pago (DX-569): sin importes ni el concepto.
  'payment-link': {
    key: 'payment-link',
    title: 'Enlace de pago',
    description:
      'El mensaje con el enlace para ver los datos de pago y avisar del pago, por email o WhatsApp. Nunca lleva el importe. La caducidad y el botón se añaden solos en el email.',
    noun: 'el enlace de pago',
    guardianUsesDefault: false,
    audience: 'PATIENT',
    group: 'PAYMENTS',
    channels: {
      EMAIL: {
        variables: ['paciente', 'clinica', 'caduca'],
        required: [],
        defaults: {
          es: {
            subject: '{clinica} te envía los datos para tu pago',
            body: 'En el enlace tienes los datos de {clinica} para hacer tu pago. Cuando lo hagas, avísanos desde la misma página con la referencia y, si puedes, el comprobante.',
          },
          en: {
            subject: '{clinica} sent you the details for your payment',
            body: 'The link has the details from {clinica} to make your payment. Once you have paid, let us know from the same page with the reference and, if you can, the receipt.',
          },
        },
      },
      WHATSAPP: {
        variables: ['paciente', 'clinica', 'enlace'],
        required: ['enlace'],
        defaults: {
          es: {
            subject: null,
            body: 'Hola[ {paciente}], te saludamos de {clinica}. Aquí tienes los datos para hacer tu pago y avisarnos cuando lo hagas (el enlace es personal): {enlace}',
          },
          en: {
            subject: null,
            body: 'Hello[ {paciente}], this is {clinica}. Here are the details to make your payment and let us know once you have paid (the link is personal): {enlace}',
          },
        },
      },
    },
  },
  'payment-report-rejected': {
    key: 'payment-report-rejected',
    title: 'Pago reportado no confirmado',
    description:
      'El email cuando la clínica no puede confirmar un pago que el paciente reportó. Nunca lleva el motivo interno ni el importe.',
    noun: 'el aviso del pago no confirmado',
    guardianUsesDefault: false,
    audience: 'PATIENT',
    group: 'PAYMENTS',
    channels: {
      EMAIL: {
        variables: ['paciente', 'clinica'],
        required: [],
        defaults: {
          es: {
            subject: '{clinica} no pudo confirmar tu pago',
            body: '{clinica} no pudo confirmar el pago que nos reportaste. La clínica te contactará para revisarlo.',
          },
          en: {
            subject: '{clinica} could not confirm your payment',
            body: '{clinica} could not confirm the payment you reported. The clinic will contact you to look into it.',
          },
        },
      },
    },
  },
  // DX-565-ter: las indicaciones de cuidado (DX-222): nunca el procedimiento.
  'post-op-instructions': {
    key: 'post-op-instructions',
    title: 'Indicaciones de cuidado',
    description:
      'El mensaje con el enlace a las indicaciones tras la visita, por email o WhatsApp. Nunca lleva el procedimiento. El teléfono de la sede y el botón se añaden solos en el email.',
    noun: 'el envío de las indicaciones',
    guardianUsesDefault: false,
    audience: 'PATIENT',
    group: 'DOCUMENTS',
    guardianVariant: 'post-op-instructions-guardian',
    channels: {
      EMAIL: {
        variables: ['paciente', 'clinica'],
        required: [],
        defaults: {
          es: {
            subject: 'Indicaciones de {clinica}',
            body: 'Te enviamos tus indicaciones de cuidado tras tu visita a {clinica}.',
          },
          en: {
            subject: 'Care instructions from {clinica}',
            body: 'Here are your care instructions after your visit to {clinica}.',
          },
        },
      },
      // Por WhatsApp van siempre al móvil del paciente: sin variante.
      WHATSAPP: {
        variables: ['paciente', 'clinica', 'enlace'],
        required: ['enlace'],
        defaults: {
          es: {
            subject: null,
            body: 'Hola[ {paciente}], te saludamos de {clinica}. Aquí tienes tus indicaciones de cuidado tras la visita: {enlace}',
          },
          en: {
            subject: null,
            body: 'Hello[ {paciente}], this is {clinica}. Here are your care instructions after your visit: {enlace}',
          },
        },
      },
    },
  },
  'post-op-instructions-guardian': {
    key: 'post-op-instructions-guardian',
    title: 'Indicaciones de cuidado (responsable de un menor)',
    description:
      'El email con el enlace a las indicaciones de un menor tras su visita.' +
      GUARDIAN_DESCRIPTION_SUFFIX,
    noun: 'el envío de las indicaciones al responsable',
    guardianUsesDefault: false,
    audience: 'GUARDIAN',
    group: 'DOCUMENTS',
    variantOf: 'post-op-instructions',
    channels: {
      EMAIL: {
        variables: ['paciente', 'responsable', 'clinica'],
        required: [],
        variableDescriptions: GUARDIAN_DESCRIPTIONS,
        defaults: {
          es: {
            subject: 'Indicaciones de {clinica}',
            body: 'Te enviamos las indicaciones de cuidado de {paciente} tras su visita a {clinica}.',
          },
          en: {
            subject: 'Care instructions from {clinica}',
            body: 'Here are the care instructions for {paciente} after their visit to {clinica}.',
          },
        },
      },
    },
  },
  // DX-565-ter: la copia del documento firmado a distancia (DX-243).
  'signed-consent-copy': {
    key: 'signed-consent-copy',
    title: 'Copia del documento firmado',
    description:
      'El email con el enlace a la copia en PDF de un documento firmado a distancia. Nunca lleva el título del documento. La caducidad y el botón se añaden solos.',
    noun: 'la copia del documento firmado',
    guardianUsesDefault: false,
    audience: 'PATIENT',
    group: 'DOCUMENTS',
    guardianVariant: 'signed-consent-copy-guardian',
    channels: {
      EMAIL: {
        variables: ['paciente', 'clinica', 'caduca'],
        required: [],
        defaults: {
          es: {
            subject: 'Tu copia del documento firmado en {clinica}',
            body: '{clinica} te envía la copia en PDF del documento que firmaste a distancia. Ábrela y descárgala desde el enlace.',
          },
          en: {
            subject: 'Your copy of the document you signed at {clinica}',
            body: '{clinica} is sending you the PDF copy of the document you signed remotely. Open it and download it from the link.',
          },
        },
      },
    },
  },
  'signed-consent-copy-guardian': {
    key: 'signed-consent-copy-guardian',
    title: 'Copia del documento firmado (responsable de un menor)',
    description:
      'El email con la copia en PDF de un documento que el responsable firmó en nombre de un menor.' +
      GUARDIAN_DESCRIPTION_SUFFIX,
    noun: 'la copia del documento firmado al responsable',
    guardianUsesDefault: false,
    audience: 'GUARDIAN',
    group: 'DOCUMENTS',
    variantOf: 'signed-consent-copy',
    channels: {
      EMAIL: {
        variables: ['paciente', 'responsable', 'clinica', 'caduca'],
        required: [],
        variableDescriptions: GUARDIAN_DESCRIPTIONS,
        defaults: {
          es: {
            subject: 'Tu copia del documento firmado en {clinica}',
            body: '{clinica} te envía la copia en PDF del documento que firmaste en nombre de {paciente} a distancia. Ábrela y descárgala desde el enlace.',
          },
          en: {
            subject: 'Your copy of the document you signed at {clinica}',
            body: '{clinica} is sending you the PDF copy of the document you signed remotely on behalf of {paciente}. Open it and download it from the link.',
          },
        },
      },
    },
  },
  // DX-565-ter: la copia de una orden externa (DX-572). `{documento}` es solo
  // el tipo («la orden de laboratorio clínico»).
  'external-order-copy': {
    key: 'external-order-copy',
    title: 'Copia de una orden o referencia',
    description:
      'El mensaje con el enlace a la copia de una orden de estudios o una referencia, por email o WhatsApp. Solo dice qué documento es: nunca los estudios, el centro ni la nota. La caducidad y el botón se añaden solos en el email.',
    noun: 'la copia de la orden',
    guardianUsesDefault: false,
    audience: 'PATIENT',
    group: 'DOCUMENTS',
    guardianVariant: 'external-order-copy-guardian',
    channels: {
      EMAIL: {
        variables: ['paciente', 'clinica', 'documento', 'caduca'],
        required: [],
        defaults: {
          es: {
            subject: 'Tu copia de la orden de {clinica}',
            body: '{clinica} te envía una copia de {documento}. Descárgala desde el enlace para llevarla al centro o al especialista.',
          },
          en: {
            subject: 'Your copy of the order from {clinica}',
            body: '{clinica} is sending you a copy of {documento}. Download it from the link to take it to the center or the specialist.',
          },
        },
      },
      WHATSAPP: {
        variables: ['paciente', 'clinica', 'documento', 'caduca', 'enlace'],
        required: ['enlace'],
        defaults: {
          es: {
            subject: null,
            body: 'Hola[ {paciente}], le saludamos de {clinica}. Aquí tiene {documento} (enlace personal de una sola descarga, caduca el {caduca}): {enlace}',
          },
          en: {
            subject: null,
            body: 'Hello[ {paciente}], this is {clinica}. Here is {documento} (personal link, single download, expires on {caduca}): {enlace}',
          },
        },
      },
    },
  },
  'external-order-copy-guardian': {
    key: 'external-order-copy-guardian',
    title: 'Copia de una orden o referencia (responsable de un menor)',
    description:
      'El mensaje con el enlace a la copia de una orden o referencia de un menor.' +
      GUARDIAN_DESCRIPTION_SUFFIX,
    noun: 'la copia de la orden al responsable',
    guardianUsesDefault: false,
    audience: 'GUARDIAN',
    group: 'DOCUMENTS',
    variantOf: 'external-order-copy',
    channels: {
      EMAIL: {
        variables: [
          'paciente',
          'responsable',
          'clinica',
          'documento',
          'caduca',
        ],
        required: [],
        variableDescriptions: GUARDIAN_DESCRIPTIONS,
        defaults: {
          es: {
            subject: 'Tu copia de la orden de {clinica}',
            body: '{clinica} te envía una copia de {documento} de {paciente}. Descárgala desde el enlace para llevarla al centro o al especialista.',
          },
          en: {
            subject: 'Your copy of the order from {clinica}',
            body: '{clinica} is sending you a copy of {documento} for {paciente}. Download it from the link to take it to the center or the specialist.',
          },
        },
      },
      WHATSAPP: {
        variables: [
          'paciente',
          'responsable',
          'clinica',
          'documento',
          'caduca',
          'enlace',
        ],
        required: ['enlace'],
        variableDescriptions: GUARDIAN_DESCRIPTIONS,
        defaults: {
          es: {
            subject: null,
            body: 'Hola[ {responsable}], le saludamos de {clinica}. Aquí tiene {documento} de {paciente} (enlace personal de una sola descarga, caduca el {caduca}): {enlace}',
          },
          en: {
            subject: null,
            body: 'Hello[ {responsable}], this is {clinica}. Here is {documento} for {paciente} (personal link, single download, expires on {caduca}): {enlace}',
          },
        },
      },
    },
  },
  // DX-565-ter: el acuse de la reserva online (DX-016), una clave por estado.
  'online-booking-received-booked': {
    key: 'online-booking-received-booked',
    title: 'Reserva online: cita reservada',
    description:
      'El email cuando el paciente reserva una cita desde la página de reservas. El botón para ver la cita y el aviso de que el enlace es personal se añaden solos.',
    noun: 'el aviso de la cita reservada',
    guardianUsesDefault: false,
    audience: 'PATIENT',
    group: 'ONLINE_BOOKING',
    emailTemplate: 'online-booking-received',
    channels: { EMAIL: onlineBookingBooked() },
  },
  'online-booking-received-accepted': {
    key: 'online-booking-received-accepted',
    title: 'Reserva online: solicitud aceptada',
    description:
      'El email cuando la clínica acepta una solicitud de cita de la página de reservas. El botón para ver la cita y el aviso de que el enlace es personal se añaden solos.',
    noun: 'el aviso de la solicitud aceptada',
    guardianUsesDefault: false,
    audience: 'PATIENT',
    group: 'ONLINE_BOOKING',
    emailTemplate: 'online-booking-received',
    channels: { EMAIL: onlineBookingBooked() },
  },
  'online-booking-received-requested': {
    key: 'online-booking-received-requested',
    title: 'Reserva online: solicitud recibida',
    description:
      'El email cuando el paciente pide una cita que la clínica tiene que aceptar. No lleva enlace; el aviso por si no la pidió se añade solo.',
    noun: 'el aviso de la solicitud recibida',
    guardianUsesDefault: false,
    audience: 'PATIENT',
    group: 'ONLINE_BOOKING',
    emailTemplate: 'online-booking-received',
    channels: {
      EMAIL: {
        variables: ONLINE_BOOKING_VARS,
        required: [],
        defaults: {
          es: {
            subject: '{clinica} recibió tu solicitud de cita',
            body:
              'Recibimos tu solicitud de cita para el {fecha}[ a las {hora}] en {sede}[ con {profesional}].\n\n' +
              'La clínica la revisará y te escribirá para confirmarla. Hasta entonces la hora no queda reservada.',
          },
          en: {
            subject: '{clinica} received your appointment request',
            body:
              'We received your appointment request for {fecha}[ a las {hora}] at {sede}[ with {profesional}].\n\n' +
              'The clinic will review it and write to you to confirm it. Until then, the time is not reserved.',
          },
        },
      },
    },
  },
  // DX-171: la encuesta de satisfacción tras la visita. Solo la clínica, el
  // día de la cita y el enlace: ni el profesional ni nada clínico.
  'satisfaction-survey': {
    key: 'satisfaction-survey',
    title: 'Encuesta de satisfacción',
    description:
      'El mensaje con el enlace a la encuesta de una pregunta tras la visita, por email o WhatsApp. El botón, la vigencia del enlace y la baja se añaden solos en el email.',
    noun: 'la encuesta de satisfacción',
    guardianUsesDefault: false,
    audience: 'PATIENT',
    group: 'APPOINTMENTS',
    guardianVariant: 'satisfaction-survey-guardian',
    channels: {
      EMAIL: {
        variables: ['paciente', 'clinica', 'fecha'],
        required: [],
        defaults: {
          es: {
            subject: '¿Cómo fue tu visita a {clinica}?',
            body: 'Gracias por tu visita del {fecha} a {clinica}. ¿Nos cuentas cómo te fue? Es una sola pregunta y te lleva menos de un minuto.',
          },
          en: {
            subject: 'How was your visit to {clinica}?',
            body: 'Thank you for your visit on {fecha} to {clinica}. Would you tell us how it went? It is a single question and takes less than a minute.',
          },
        },
      },
      // Por WhatsApp va siempre al móvil del paciente: sin variante.
      WHATSAPP: {
        variables: ['paciente', 'clinica', 'fecha', 'enlace'],
        required: ['enlace'],
        defaults: {
          es: {
            subject: null,
            body: 'Hola[ {paciente}], te saludamos de {clinica}. ¿Cómo fue tu visita del {fecha}? Cuéntanos en un minuto aquí: {enlace}',
          },
          en: {
            subject: null,
            body: 'Hello[ {paciente}], this is {clinica}. How was your visit on {fecha}? Tell us in a minute here: {enlace}',
          },
        },
      },
    },
  },
  'satisfaction-survey-guardian': {
    key: 'satisfaction-survey-guardian',
    title: 'Encuesta de satisfacción (responsable de un menor)',
    description:
      'El email con el enlace a la encuesta tras la visita de un menor.' +
      GUARDIAN_DESCRIPTION_SUFFIX,
    noun: 'la encuesta de satisfacción al responsable',
    guardianUsesDefault: false,
    audience: 'GUARDIAN',
    group: 'APPOINTMENTS',
    variantOf: 'satisfaction-survey',
    channels: {
      EMAIL: {
        variables: ['paciente', 'responsable', 'clinica', 'fecha'],
        required: [],
        variableDescriptions: GUARDIAN_DESCRIPTIONS,
        defaults: {
          es: {
            subject: '¿Cómo fue la visita de {paciente} a {clinica}?',
            body: 'Gracias por acompañar a {paciente} a su visita del {fecha} en {clinica}. ¿Nos cuentas cómo le fue? Es una sola pregunta y te lleva menos de un minuto.',
          },
          en: {
            subject: 'How was {paciente}’s visit to {clinica}?',
            body: 'Thank you for coming with {paciente} to their visit on {fecha} at {clinica}. Would you tell us how it went? It is a single question and takes less than a minute.',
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
 * DX-565-ter: el idioma de un mensaje al paciente: su etiqueta exacta o su
 * idioma base si hay texto (`en-US` → `en`); si no, el de la clínica.
 */
export function patientMessageLanguage(
  preferred: string | null | undefined,
): MessageLanguage {
  return resolveCatalogLanguage(preferred, MESSAGE_LANGUAGES, 'es').language;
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
