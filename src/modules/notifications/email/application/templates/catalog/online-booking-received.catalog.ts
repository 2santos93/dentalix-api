import type { EmailLocale } from '../../../domain/email-message';

/**
 * DX-565-ter: textos del acuse de la reserva online (DX-016), por clave y por
 * idioma (DX-497): la cita reservada (o la solicitud aceptada) y la solicitud
 * pendiente. El español es el de siempre, palabra por palabra. La fecha y la
 * hora llegan ya escritas con el formato de la sede (DX-315).
 */
export interface OnlineBookingReceivedTexts {
  htmlLang: string;
  heading: (name: string) => string;
  /** «el … en …[ con …]» (sin punto final). */
  when: (p: {
    slotLabel: string;
    location: string;
    provider: string | null;
  }) => string;
  bookedSubject: (clinic: string) => string;
  booked: (when: string) => string;
  bookedHowTo: string;
  bookedNote: string;
  action: string;
  requestedSubject: (clinic: string) => string;
  requested: (when: string) => string;
  requestedHowTo: string;
  requestedNote: string;
  buttonFallback: string;
  footerClinic: (clinic: string, product: string) => string;
  footerPlatform: (product: string) => string;
}

export const ONLINE_BOOKING_RECEIVED_CATALOG: Readonly<
  Record<EmailLocale, OnlineBookingReceivedTexts>
> = {
  es: {
    htmlLang: 'es',
    heading: (name) => `Hola, ${name}`,
    when: ({ slotLabel, location, provider }) =>
      `el ${slotLabel} en ${location}${provider ? ` con ${provider}` : ''}`,
    bookedSubject: (clinic) => `Tu cita en ${clinic} está reservada`,
    booked: (when) => `Tu cita quedó reservada para ${when}.`,
    bookedHowTo:
      'Desde el enlace puedes confirmarla o, si no puedes ir, cancelarla para que otra persona aproveche la hora.',
    bookedNote:
      'El enlace es personal: no lo compartas. Si no pediste esta cita, avisa a la clínica.',
    action: 'Ver mi cita',
    requestedSubject: (clinic) => `${clinic} recibió tu solicitud de cita`,
    requested: (when) => `Recibimos tu solicitud de cita para ${when}.`,
    requestedHowTo:
      'La clínica la revisará y te escribirá para confirmarla. Hasta entonces la hora no queda reservada.',
    requestedNote: 'Si no pediste esta cita, ignora este correo.',
    buttonFallback:
      'Si el botón no funciona, copia este enlace en tu navegador:',
    footerClinic: (clinic, product) =>
      `Enviado por ${clinic} a través de ${product}.`,
    footerPlatform: (product) => `Enviado por ${product}.`,
  },
  en: {
    htmlLang: 'en',
    heading: (name) => `Hello ${name},`,
    when: ({ slotLabel, location, provider }) =>
      `${slotLabel} at ${location}${provider ? ` with ${provider}` : ''}`,
    bookedSubject: (clinic) => `Your appointment at ${clinic} is booked`,
    booked: (when) => `Your appointment is booked for ${when}.`,
    bookedHowTo:
      'From the link you can confirm it or, if you cannot make it, cancel it so that someone else can use the time.',
    bookedNote:
      'The link is personal: do not share it. If you did not request this appointment, let the clinic know.',
    action: 'View my appointment',
    requestedSubject: (clinic) => `${clinic} received your appointment request`,
    requested: (when) => `We received your appointment request for ${when}.`,
    requestedHowTo:
      'The clinic will review it and write to you to confirm it. Until then, the time is not reserved.',
    requestedNote:
      'If you did not request this appointment, ignore this email.',
    buttonFallback:
      'If the button does not work, copy this link into your browser:',
    footerClinic: (clinic, product) => `Sent by ${clinic} via ${product}.`,
    footerPlatform: (product) => `Sent by ${product}.`,
  },
};
