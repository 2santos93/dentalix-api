import type { EmailLocale } from '../../../domain/email-message';

/**
 * DX-565-ter: textos del email con la copia de una orden de estudios o
 * referencia (DX-572), por clave y por idioma (DX-497). El español es el de
 * siempre, palabra por palabra. Del documento, solo su tipo
 * (`documentLabel`): ni los estudios, ni el centro, ni la nota.
 */
export interface ExternalOrderCopyTexts {
  htmlLang: string;
  subject: (clinic: string) => string;
  heading: (name: string | null) => string;
  /** `patient`: el nombre de pila del menor si escribe a su responsable. */
  intro: (clinic: string, document: string, patient: string | null) => string;
  note: (expiresAtLabel: string) => string;
  action: string;
  buttonFallback: string;
  footerClinic: (clinic: string, product: string) => string;
  footerPlatform: (product: string) => string;
}

export const EXTERNAL_ORDER_COPY_CATALOG: Readonly<
  Record<EmailLocale, ExternalOrderCopyTexts>
> = {
  es: {
    htmlLang: 'es',
    subject: (clinic) => `Tu copia de la orden de ${clinic}`,
    heading: (name) => (name ? `Hola, ${name}` : 'Hola'),
    intro: (clinic, document, patient) =>
      patient
        ? `${clinic} te envía una copia de ${document} de ${patient}. Descárgala desde el enlace para llevarla al centro o al especialista.`
        : `${clinic} te envía una copia de ${document}. Descárgala desde el enlace para llevarla al centro o al especialista.`,
    note: (expires) =>
      `El enlace es personal, sirve para una sola descarga y caduca el ${expires}. Si no esperabas este correo, no lo abras y avisa a la clínica.`,
    action: 'Descargar mi copia',
    buttonFallback:
      'Si el botón no funciona, copia este enlace en tu navegador:',
    footerClinic: (clinic, product) =>
      `Enviado por ${clinic} a través de ${product}.`,
    footerPlatform: (product) => `Enviado por ${product}.`,
  },
  en: {
    htmlLang: 'en',
    subject: (clinic) => `Your copy of the order from ${clinic}`,
    heading: (name) => (name ? `Hello ${name},` : 'Hello,'),
    intro: (clinic, document, patient) =>
      patient
        ? `${clinic} is sending you a copy of ${document} for ${patient}. Download it from the link to take it to the center or the specialist.`
        : `${clinic} is sending you a copy of ${document}. Download it from the link to take it to the center or the specialist.`,
    note: (expires) =>
      `The link is personal, can only be downloaded once and expires on ${expires}. If you were not expecting this email, do not open it and let the clinic know.`,
    action: 'Download my copy',
    buttonFallback:
      'If the button does not work, copy this link into your browser:',
    footerClinic: (clinic, product) => `Sent by ${clinic} via ${product}.`,
    footerPlatform: (product) => `Sent by ${product}.`,
  },
};
