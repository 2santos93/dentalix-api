import type { EmailLocale } from '../../../domain/email-message';

/**
 * DX-391: textos del aviso automático de recall, por idioma (DX-497). SOLO el
 * nombre de la clínica, el saludo, cómo pedir la cita y la baja: ni el tipo de
 * control, ni la fecha de la última visita, ni nada clínico, ni promociones.
 */
export interface RecallNoticeTexts {
  htmlLang: string;
  /** `patient`: el nombre de pila del menor si escribe a su responsable. */
  subject: (clinic: string, patient: string | null) => string;
  heading: (name: string | null) => string;
  /** `patient`: el nombre de pila del menor si escribe a su responsable. */
  intro: (clinic: string, patient: string | null) => string;
  /** Lo mismo cuando puede elegir la hora en internet. */
  introOnline: (clinic: string, patient: string | null) => string;
  /** El botón que abre la reserva. */
  bookAction: string;
  /** Vigencia del enlace de reserva. */
  bookNote: string;
  /** Con enlace de reserva: la alternativa por teléfono. */
  orCallUs: (phone: string) => string;
  /** El botón que abre el WhatsApp de la sede. */
  whatsappAction: string;
  /** La sede sin móvil: su teléfono, en texto. */
  callUs: (phone: string) => string;
  /** La sede sin teléfono. */
  contactUs: string;
  note: string;
  unsubscribeLead: string;
  unsubscribeLabel: string;
  buttonFallback: string;
  footerClinic: (clinic: string, product: string) => string;
  footerPlatform: (product: string) => string;
}

export const RECALL_NOTICE_CATALOG: Readonly<
  Record<EmailLocale, RecallNoticeTexts>
> = {
  es: {
    htmlLang: 'es',
    subject: (clinic, patient) =>
      patient
        ? `Es momento de programar la próxima visita de ${patient} a ${clinic}`
        : `Es momento de programar tu próxima visita a ${clinic}`,
    heading: (name) => (name ? `Hola, ${name}` : 'Hola'),
    intro: (clinic, patient) =>
      patient
        ? `En ${clinic} queremos ayudarte a programar la próxima visita de ${patient}. Escríbenos y buscamos juntos el día que mejor les venga.`
        : `En ${clinic} queremos ayudarte a programar tu próxima visita. Escríbenos y buscamos juntos el día que mejor te venga.`,
    introOnline: (clinic, patient) =>
      patient
        ? `En ${clinic} queremos ayudarte a programar la próxima visita de ${patient}. Elige tú el día y la hora que mejor les vengan.`
        : `En ${clinic} queremos ayudarte a programar tu próxima visita. Elige tú el día y la hora que mejor te vengan.`,
    bookAction: 'Elegir día y hora',
    bookNote: 'El enlace caduca en 14 días y sirve para una sola cita.',
    orCallUs: (phone) => `Si prefieres que te ayudemos, llámanos al ${phone}.`,
    whatsappAction: 'Pedir cita por WhatsApp',
    callUs: (phone) => `Para pedir la cita, llámanos al ${phone}.`,
    contactUs: 'Para pedir la cita, ponte en contacto con la clínica.',
    note: 'Si ya tienes la cita, ignora este correo.',
    unsubscribeLead: '¿No quieres recibir más mensajes de la clínica?',
    unsubscribeLabel: 'Dejar de recibir avisos',
    buttonFallback:
      'Si el botón no funciona, copia este enlace en tu navegador:',
    footerClinic: (clinic, product) =>
      `Enviado por ${clinic} a través de ${product}.`,
    footerPlatform: (product) => `Enviado por ${product}.`,
  },
  en: {
    htmlLang: 'en',
    subject: (clinic, patient) =>
      patient
        ? `It’s time to schedule ${patient}’s next visit to ${clinic}`
        : `It’s time to schedule your next visit to ${clinic}`,
    heading: (name) => (name ? `Hello ${name},` : 'Hello,'),
    intro: (clinic, patient) =>
      patient
        ? `At ${clinic} we would like to help you schedule ${patient}’s next visit. Write to us and we will find a day that suits you.`
        : `At ${clinic} we would like to help you schedule your next visit. Write to us and we will find a day that suits you.`,
    introOnline: (clinic, patient) =>
      patient
        ? `At ${clinic} we would like to help you schedule ${patient}’s next visit. Choose the day and time that suit you.`
        : `At ${clinic} we would like to help you schedule your next visit. Choose the day and time that suit you.`,
    bookAction: 'Choose a day and time',
    bookNote: 'The link expires in 14 days and works for one appointment.',
    orCallUs: (phone) =>
      `If you would rather have our help, call us at ${phone}.`,
    whatsappAction: 'Book on WhatsApp',
    callUs: (phone) => `To book, call us at ${phone}.`,
    contactUs: 'To book, please contact the clinic.',
    note: 'If you already have an appointment, ignore this email.',
    unsubscribeLead: 'Don’t want to receive more messages from the clinic?',
    unsubscribeLabel: 'Stop receiving notices',
    buttonFallback:
      'If the button does not work, copy this link into your browser:',
    footerClinic: (clinic, product) => `Sent by ${clinic} via ${product}.`,
    footerPlatform: (product) => `Sent by ${product}.`,
  },
};
