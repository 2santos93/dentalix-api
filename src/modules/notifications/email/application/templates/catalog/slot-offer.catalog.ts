import type { EmailLocale } from '../../../domain/email-message';

/**
 * DX-565-bis: textos del email de la oferta de hueco con enlace (DX-435), por
 * clave y por idioma (DX-497). El español es el de siempre, palabra por
 * palabra. La fecha y la hora llegan ya escritas con el formato de la sede
 * (DX-315), sea cual sea el idioma del paciente.
 */
export interface SlotOfferTexts {
  htmlLang: string;
  subject: (clinic: string) => string;
  heading: (name: string) => string;
  /** «Se liberó un hueco el … en …[ con …].» */
  slot: (p: {
    slotLabel: string;
    location: string;
    withWhom: string;
  }) => string;
  withWhom: (provider: string) => string;
  howTo: string;
  note: (expiresAtLabel: string) => string;
  action: string;
  buttonFallback: string;
  footerClinic: (clinic: string, product: string) => string;
  footerPlatform: (product: string) => string;
}

export const SLOT_OFFER_CATALOG: Readonly<Record<EmailLocale, SlotOfferTexts>> =
  {
    es: {
      htmlLang: 'es',
      subject: (clinic) => `${clinic} tiene un hueco libre para ti`,
      heading: (name) => `Hola, ${name}`,
      slot: ({ slotLabel, location, withWhom }) =>
        `Se liberó un hueco el ${slotLabel} en ${location}${withWhom}.`,
      withWhom: (provider) => ` con ${provider}`,
      howTo:
        'Si te viene bien, ábrelo y acéptalo: se lo queda el primero que lo acepte. Si no, puedes rechazarlo desde el mismo enlace.',
      note: (expires) =>
        `La oferta caduca el ${expires} y el enlace solo sirve una vez. Si no esperabas este correo, ignóralo.`,
      action: 'Ver el hueco',
      buttonFallback:
        'Si el botón no funciona, copia este enlace en tu navegador:',
      footerClinic: (clinic, product) =>
        `Enviado por ${clinic} a través de ${product}.`,
      footerPlatform: (product) => `Enviado por ${product}.`,
    },
    en: {
      htmlLang: 'en',
      subject: (clinic) => `${clinic} has an open slot for you`,
      heading: (name) => `Hello ${name},`,
      slot: ({ slotLabel, location, withWhom }) =>
        `A slot opened up on ${slotLabel} at ${location}${withWhom}.`,
      withWhom: (provider) => ` with ${provider}`,
      howTo:
        'If it suits you, open it and accept it: the first person to accept it gets it. If not, you can decline it from the same link.',
      note: (expires) =>
        `The offer expires on ${expires} and the link can only be used once. If you were not expecting this email, ignore it.`,
      action: 'View the slot',
      buttonFallback:
        'If the button does not work, copy this link into your browser:',
      footerClinic: (clinic, product) => `Sent by ${clinic} via ${product}.`,
      footerPlatform: (product) => `Sent by ${product}.`,
    },
  };
