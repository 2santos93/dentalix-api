import type { EmailLocale } from '../../../domain/email-message';

/**
 * DX-565-ter: textos del email del enlace de pago (DX-569) y del aviso de un
 * pago reportado que la clínica no pudo confirmar, por clave y por idioma
 * (DX-497). El español es el de siempre, palabra por palabra. Sin importes ni
 * el motivo interno del rechazo.
 */
export interface PaymentLinkTexts {
  htmlLang: string;
  heading: (name: string | null) => string;
  subject: (clinic: string) => string;
  intro: (clinic: string) => string;
  note: (expiresAtLabel: string) => string;
  action: string;
  rejectedSubject: (clinic: string) => string;
  rejectedIntro: (clinic: string) => string;
  rejectedNote: string;
  buttonFallback: string;
  footerClinic: (clinic: string, product: string) => string;
  footerPlatform: (product: string) => string;
}

export const PAYMENT_LINK_CATALOG: Readonly<
  Record<EmailLocale, PaymentLinkTexts>
> = {
  es: {
    htmlLang: 'es',
    heading: (name) => (name ? `Hola, ${name}` : 'Hola'),
    subject: (clinic) => `${clinic} te envía los datos para tu pago`,
    intro: (clinic) =>
      `En el enlace tienes los datos de ${clinic} para hacer tu pago. Cuando lo hagas, avísanos desde la misma página con la referencia y, si puedes, el comprobante.`,
    note: (expires) =>
      `El enlace es personal, caduca el ${expires} y solo sirve para un reporte. Si no esperabas este correo, no lo abras y avisa a la clínica.`,
    action: 'Ver los datos para pagar',
    rejectedSubject: (clinic) => `${clinic} no pudo confirmar tu pago`,
    rejectedIntro: (clinic) =>
      `${clinic} no pudo confirmar el pago que nos reportaste. La clínica te contactará para revisarlo.`,
    rejectedNote: 'Si tienes dudas, escribe o llama a la clínica.',
    buttonFallback:
      'Si el botón no funciona, copia este enlace en tu navegador:',
    footerClinic: (clinic, product) =>
      `Enviado por ${clinic} a través de ${product}.`,
    footerPlatform: (product) => `Enviado por ${product}.`,
  },
  en: {
    htmlLang: 'en',
    heading: (name) => (name ? `Hello ${name},` : 'Hello,'),
    subject: (clinic) => `${clinic} sent you the details for your payment`,
    intro: (clinic) =>
      `The link has the details from ${clinic} to make your payment. Once you have paid, let us know from the same page with the reference and, if you can, the receipt.`,
    note: (expires) =>
      `The link is personal, expires on ${expires} and can only be used for one report. If you were not expecting this email, do not open it and let the clinic know.`,
    action: 'View payment details',
    rejectedSubject: (clinic) => `${clinic} could not confirm your payment`,
    rejectedIntro: (clinic) =>
      `${clinic} could not confirm the payment you reported. The clinic will contact you to look into it.`,
    rejectedNote: 'If you have any questions, write to or call the clinic.',
    buttonFallback:
      'If the button does not work, copy this link into your browser:',
    footerClinic: (clinic, product) => `Sent by ${clinic} via ${product}.`,
    footerPlatform: (product) => `Sent by ${product}.`,
  },
};
