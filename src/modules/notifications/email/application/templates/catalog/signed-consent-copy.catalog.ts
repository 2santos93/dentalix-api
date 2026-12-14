import type { EmailLocale } from '../../../domain/email-message';

/**
 * DX-565-ter: textos del email con la copia del documento firmado a distancia
 * (DX-243), por clave y por idioma (DX-497). El español es el de siempre,
 * palabra por palabra. Nada clínico: ni el título del documento.
 */
export interface SignedConsentCopyTexts {
  htmlLang: string;
  subject: (clinic: string) => string;
  heading: (name: string) => string;
  /** `patient`: el nombre de pila del menor si firmó su responsable. */
  intro: (clinic: string, patient: string | null) => string;
  note: (expiresAtLabel: string) => string;
  action: string;
  buttonFallback: string;
  footerClinic: (clinic: string, product: string) => string;
  footerPlatform: (product: string) => string;
}

export const SIGNED_CONSENT_COPY_CATALOG: Readonly<
  Record<EmailLocale, SignedConsentCopyTexts>
> = {
  es: {
    htmlLang: 'es',
    subject: (clinic) => `Tu copia del documento firmado en ${clinic}`,
    heading: (name) => `Hola, ${name}`,
    intro: (clinic, patient) =>
      `${clinic} te envía la copia en PDF del documento${patient ? ` que firmaste en nombre de ${patient}` : ' que firmaste'} a distancia. Ábrela y descárgala desde el enlace.`,
    note: (expires) =>
      `El enlace caduca el ${expires} y solo sirve una vez: guarda el PDF al descargarlo. Si necesitas otra copia, pídesela a la clínica. Si no esperabas este correo, no lo abras y avisa a la clínica.`,
    action: 'Descargar mi copia',
    buttonFallback:
      'Si el botón no funciona, copia este enlace en tu navegador:',
    footerClinic: (clinic, product) =>
      `Enviado por ${clinic} a través de ${product}.`,
    footerPlatform: (product) => `Enviado por ${product}.`,
  },
  en: {
    htmlLang: 'en',
    subject: (clinic) => `Your copy of the document you signed at ${clinic}`,
    heading: (name) => `Hello ${name},`,
    intro: (clinic, patient) =>
      `${clinic} is sending you the PDF copy of the document you signed remotely${patient ? ` on behalf of ${patient}` : ''}. Open it and download it from the link.`,
    note: (expires) =>
      `The link expires on ${expires} and can only be used once: save the PDF when you download it. If you need another copy, ask the clinic. If you were not expecting this email, do not open it and let the clinic know.`,
    action: 'Download my copy',
    buttonFallback:
      'If the button does not work, copy this link into your browser:',
    footerClinic: (clinic, product) => `Sent by ${clinic} via ${product}.`,
    footerPlatform: (product) => `Sent by ${product}.`,
  },
};
