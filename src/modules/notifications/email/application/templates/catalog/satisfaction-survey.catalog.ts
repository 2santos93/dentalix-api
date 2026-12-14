import type { EmailLocale } from '../../../domain/email-message';

/**
 * DX-171: textos de la encuesta de satisfacción tras la visita, por idioma
 * (DX-497: nunca `if (locale === 'en')` en la plantilla). SOLO el nombre de la
 * clínica, el día de la cita, el saludo, el enlace y la baja: ni el
 * profesional ni nada clínico.
 */
export interface SatisfactionSurveyTexts {
  htmlLang: string;
  /** `patient`: el nombre de pila del menor si escribe a su responsable. */
  subject: (clinic: string, patient: string | null) => string;
  heading: (name: string | null) => string;
  /** `patient`: el nombre de pila del menor si escribe a su responsable. */
  intro: (clinic: string, date: string, patient: string | null) => string;
  action: string;
  /** Vigencia y un solo uso. */
  expires: (days: number) => string;
  note: string;
  unsubscribeLead: string;
  unsubscribeLabel: string;
  buttonFallback: string;
  footerClinic: (clinic: string, product: string) => string;
  footerPlatform: (product: string) => string;
}

export const SATISFACTION_SURVEY_CATALOG: Readonly<
  Record<EmailLocale, SatisfactionSurveyTexts>
> = {
  es: {
    htmlLang: 'es',
    subject: (clinic, patient) =>
      patient
        ? `¿Cómo fue la visita de ${patient} a ${clinic}?`
        : `¿Cómo fue tu visita a ${clinic}?`,
    heading: (name) => (name ? `Hola, ${name}` : 'Hola'),
    intro: (clinic, date, patient) =>
      patient
        ? `Gracias por acompañar a ${patient} a su visita del ${date} en ${clinic}. ¿Nos cuentas cómo le fue? Es una sola pregunta y te lleva menos de un minuto.`
        : `Gracias por tu visita del ${date} a ${clinic}. ¿Nos cuentas cómo te fue? Es una sola pregunta y te lleva menos de un minuto.`,
    action: 'Responder la encuesta',
    expires: (days) =>
      `El enlace vale ${days} días y solo se puede responder una vez.`,
    note: 'El enlace es personal. Si no esperabas este correo, ignóralo.',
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
        ? `How was ${patient}’s visit to ${clinic}?`
        : `How was your visit to ${clinic}?`,
    heading: (name) => (name ? `Hello ${name},` : 'Hello,'),
    intro: (clinic, date, patient) =>
      patient
        ? `Thank you for coming with ${patient} to their visit on ${date} at ${clinic}. Would you tell us how it went? It is a single question and takes less than a minute.`
        : `Thank you for your visit on ${date} to ${clinic}. Would you tell us how it went? It is a single question and takes less than a minute.`,
    action: 'Answer the survey',
    expires: (days) =>
      `The link is valid for ${days} days and can only be answered once.`,
    note: 'The link is personal. If you were not expecting this email, ignore it.',
    unsubscribeLead: 'Don’t want to receive more messages from the clinic?',
    unsubscribeLabel: 'Stop receiving notices',
    buttonFallback:
      'If the button does not work, copy this link into your browser:',
    footerClinic: (clinic, product) => `Sent by ${clinic} via ${product}.`,
    footerPlatform: (product) => `Sent by ${product}.`,
  },
};
