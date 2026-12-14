import type { EmailLocale } from '../../../domain/email-message';

/**
 * DX-565-ter: textos del email de las indicaciones de cuidado (DX-222), por
 * clave y por idioma (DX-497). El español es el de siempre, palabra por
 * palabra. Nada clínico: ni el procedimiento ni el título de la plantilla.
 */
export interface PostOpInstructionsTexts {
  htmlLang: string;
  subject: (clinic: string) => string;
  heading: (name: string) => string;
  /** `patient`: el nombre de pila del menor si escribe a su responsable. */
  intro: (clinic: string, patient: string | null) => string;
  phone: (phone: string) => string;
  action: string;
  buttonFallback: string;
  footerClinic: (clinic: string, product: string) => string;
  footerPlatform: (product: string) => string;
}

export const POST_OP_INSTRUCTIONS_CATALOG: Readonly<
  Record<EmailLocale, PostOpInstructionsTexts>
> = {
  es: {
    htmlLang: 'es',
    subject: (clinic) => `Indicaciones de ${clinic}`,
    heading: (name) => `Hola, ${name}`,
    intro: (clinic, patient) =>
      patient
        ? `Te enviamos las indicaciones de cuidado de ${patient} tras su visita a ${clinic}.`
        : `Te enviamos tus indicaciones de cuidado tras tu visita a ${clinic}.`,
    phone: (phone) => `Si tienes dudas, llama a la sede al ${phone}.`,
    action: 'Ver indicaciones',
    buttonFallback:
      'Si el botón no funciona, copia este enlace en tu navegador:',
    footerClinic: (clinic, product) =>
      `Enviado por ${clinic} a través de ${product}.`,
    footerPlatform: (product) => `Enviado por ${product}.`,
  },
  en: {
    htmlLang: 'en',
    subject: (clinic) => `Care instructions from ${clinic}`,
    heading: (name) => `Hello ${name},`,
    intro: (clinic, patient) =>
      patient
        ? `Here are the care instructions for ${patient} after their visit to ${clinic}.`
        : `Here are your care instructions after your visit to ${clinic}.`,
    phone: (phone) => `If you have any questions, call the clinic at ${phone}.`,
    action: 'View instructions',
    buttonFallback:
      'If the button does not work, copy this link into your browser:',
    footerClinic: (clinic, product) => `Sent by ${clinic} via ${product}.`,
    footerPlatform: (product) => `Sent by ${product}.`,
  },
};
