import type {
  EmailVarsByTemplate,
  OnlineBookingReceivedEmailVars,
} from '../../notifications/email/domain/email-message';
import {
  emailTemplateOf,
  type EditableEmailTemplate,
} from '../../notifications/email/application/templates/editable-text';
import type {
  MessageKey,
  MessageLanguage,
  MessageText,
} from '../domain/message-catalog';
import { clinicWhatsAppText } from '../domain/clinic-text';
import { paymentLinkWhatsAppMessage } from '../../payment-links/domain/payment-link';
import { postOpWhatsAppMessage } from '../../post-op-instructions/domain/postop-whatsapp-message';
import { surveyWhatsAppText } from '../../satisfaction-surveys/domain/survey-whatsapp-message';
import {
  externalOrderDocumentLabel,
  externalOrderWhatsAppText,
} from '../../external-orders/domain/external-order-copy-link';
import { MESSAGE_VARIABLE_INFO as S } from '../domain/message-variables';
import {
  longAppointmentDay,
  type ConfirmationWhatsAppInput,
  type LinkOfferWhatsAppInput,
  type ReplyOfferWhatsAppInput,
} from '../domain/whatsapp-messages';

/**
 * DX-565: datos FICTICIOS de la vista previa y de la prueba (nunca de un
 * paciente real): los ejemplos del catálogo de variables. Solo el nombre de
 * la clínica es el suyo. Sin enlace de baja (la prueba no es un envío real).
 */
/** El día de ejemplo con las palabras del wa.me («martes, 20 de octubre»). */
const SAMPLE_DAY = longAppointmentDay(
  new Date('2026-10-20T12:00:00.000Z'),
  'UTC',
);

/** DX-565-ter: teléfono de la sede en la vista previa: ficticio y sin país (DX-368). */
const SAMPLE_PHONE = '+00 000 000 0000';

/** DX-565-ter: el estado de la reserva online de cada clave. */
const ONLINE_BOOKING_STATES: Partial<
  Record<MessageKey, OnlineBookingReceivedEmailVars['state']>
> = {
  'online-booking-received-booked': 'BOOKED',
  'online-booking-received-accepted': 'ACCEPTED',
  'online-booking-received-requested': 'REQUESTED',
};

/**
 * DX-565-ter: la plantilla de email de una clave del catálogo y sus datos de
 * ejemplo (la variante del responsable y el estado de la reserva incluidos).
 */
export function sampleEmailFor(
  key: MessageKey,
  clinicName: string,
  language: MessageLanguage = 'es',
): { template: EditableEmailTemplate; vars: unknown } | null {
  const email = emailTemplateOf(key);
  if (!email) return null;
  // DX-563: el del grupo familiar: Ana responde por Luis.
  if (key === 'appointment-reminder-family') {
    const vars = sampleEmailVars('appointment-reminder', clinicName);
    const member = {
      providerName: vars.providerName,
      confirmUrl: S.enlace.sample,
      unsubscribeUrl: null,
    };
    return {
      template: email.template,
      vars: {
        ...vars,
        guardianName: S.paciente.sample,
        family: [
          {
            ...member,
            firstName: S.paciente.sample,
            startsAtLabel: `${S.fecha.sample} a las ${S.hora.sample}`,
          },
          {
            ...member,
            firstName: 'Luis',
            startsAtLabel: `${S.fecha.sample} a las 10:00 a. m.`,
          },
        ],
      },
    };
  }
  return {
    template: email.template,
    vars: sampleEmailVars(
      email.template,
      clinicName,
      email.guardian,
      ONLINE_BOOKING_STATES[key] ?? 'BOOKED',
      language,
    ),
  };
}

const SAMPLE_DATES = [
  `${S.fecha.sample} a las ${S.hora.sample}`,
  `martes 27 de octubre de 2026 a las ${S.hora.sample}`,
  `martes 3 de noviembre de 2026 a las ${S.hora.sample}`,
  `martes 10 de noviembre de 2026 a las ${S.hora.sample}`,
];

export function sampleEmailVars<T extends EditableEmailTemplate>(
  template: T,
  clinicName: string,
  /** DX-565-bis: la variante del responsable: el ejemplo escribe a «Carlos» por «Ana». */
  guardian = false,
  /** DX-565-ter: el estado del acuse de la reserva online (una clave por estado). */
  onlineBookingState: OnlineBookingReceivedEmailVars['state'] = 'BOOKED',
  /** DX-565-ter: el idioma del ejemplo (`{documento}` va en ese idioma). */
  language: MessageLanguage = 'es',
): EmailVarsByTemplate[T] {
  const recipient = guardian ? S.responsable.sample : S.paciente.sample;
  const minor = guardian ? S.paciente.sample : null;
  const vars: Pick<EmailVarsByTemplate, EditableEmailTemplate> = {
    'appointment-reminder': {
      patientName: S.paciente.sample,
      guardianName: guardian ? S.responsable.sample : null,
      startsAtLabel: `${S.fecha.sample} a las ${S.hora.sample}`,
      locationName: S.sede.sample,
      locationAddress: S.direccion.sample,
      providerName: S.profesional.sample,
      confirmUrl: S.enlace.sample,
      unsubscribeUrl: null,
      calendar: null,
      cancellationPolicy: null,
    },
    'slot-offer': {
      patientFirstName: S.paciente.sample,
      clinicName,
      slotLabel: `${S.fecha.sample} a las ${S.hora.sample}`,
      locationName: S.sede.sample,
      providerName: S.profesional.sample,
      url: S.enlace.sample,
      expiresAtLabel: S.caduca.sample,
    },
    'quote-follow-up': {
      recipientFirstName: recipient,
      patientFirstName: minor,
      clinicName,
      urls: [S.enlace.sample],
      expiresInHours: 72,
      unsubscribeUrl: null,
    },
    'appointment-series': {
      recipientFirstName: recipient,
      patientFirstName: minor,
      clinicName,
      locationName: S.sede.sample,
      providerName: S.profesional.sample,
      dateLabels: SAMPLE_DATES.slice(0, Number(S.cantidad.sample)),
      unsubscribeUrl: null,
    },
    'signature-request': {
      recipientFirstName: recipient,
      patientFirstName: minor,
      clinicName,
      url: S.enlace.sample,
      expiresAtLabel: S.caduca.sample,
    },
    // DX-565-ter
    'payment-link': {
      patientFirstName: S.paciente.sample,
      clinicName,
      url: S.enlace.sample,
      expiresAtLabel: S.caduca.sample,
    },
    'payment-report-rejected': {
      patientFirstName: S.paciente.sample,
      clinicName,
    },
    'post-op-instructions': {
      patientFirstName: S.paciente.sample,
      clinicName,
      locationPhone: SAMPLE_PHONE,
      url: S.enlace.sample,
      responsibleName: guardian ? S.responsable.sample : null,
    },
    'signed-consent-copy': {
      recipientFirstName: recipient,
      patientFirstName: minor,
      clinicName,
      url: S.enlace.sample,
      expiresAtLabel: S.caduca.sample,
    },
    'external-order-copy': {
      recipientFirstName: recipient,
      patientFirstName: minor,
      clinicName,
      documentLabel: externalOrderDocumentLabel('LAB', language),
      url: S.enlace.sample,
      expiresAtLabel: S.caduca.sample,
    },
    'online-booking-received': {
      recipientFirstName: S.paciente.sample,
      clinicName,
      state: onlineBookingState,
      slotLabel: `${S.fecha.sample} a las ${S.hora.sample}`,
      locationName: S.sede.sample,
      providerName: S.profesional.sample,
      manageUrl: onlineBookingState === 'REQUESTED' ? null : S.enlace.sample,
    },
    // DX-171
    'satisfaction-survey': {
      recipientFirstName: recipient,
      patientFirstName: minor,
      clinicName,
      visitDateLabel: S.fecha.sample,
      url: S.enlace.sample,
      expiresInDays: 7,
      unsubscribeUrl: null,
    },
  };
  return vars[template] as EmailVarsByTemplate[T];
}

export function sampleConfirmationInput(
  clinicName: string,
  language: string,
  /** DX-565-quater: la variante del responsable: escribe a «Carlos» por «Ana». */
  guardian = false,
): ConfirmationWhatsAppInput {
  return {
    guardian: guardian ? { firstName: S.responsable.sample } : null,
    url: S.enlace.sample,
    patientFirstName: S.paciente.sample,
    day: SAMPLE_DAY,
    time: S.hora.sample,
    providerName: S.profesional.sample,
    locationName: S.sede.sample,
    locationAddress: S.direccion.sample,
    clinicName,
    anamnesisUrl: null,
    anamnesisPending: false,
    patientLanguage: language,
    preVisitInstructions: null,
  };
}

export function sampleLinkOfferInput(
  clinicName: string,
  language: string,
): LinkOfferWhatsAppInput {
  return {
    patientLanguage: language,
    firstName: S.paciente.sample,
    day: SAMPLE_DAY,
    time: S.hora.sample,
    locationName: S.sede.sample,
    providerName: S.profesional.sample,
    clinicName,
    url: S.enlace.sample,
    expiresAtLabel: S.caduca.sample,
  };
}

/** DX-565-bis: la oferta sin enlace de ejemplo. */
export function sampleReplyOfferInput(
  clinicName: string,
  language: string,
): ReplyOfferWhatsAppInput {
  return {
    firstName: S.paciente.sample,
    day: SAMPLE_DAY,
    time: S.hora.sample,
    locationName: S.sede.sample,
    providerName: S.profesional.sample,
    clinicName,
    patientLanguage: language,
  };
}

/**
 * DX-565-ter: el WhatsApp de ejemplo del enlace de pago, las indicaciones y
 * la copia de la orden (y su variante del responsable), con el borrador.
 */
export function sampleLinkWhatsAppText(
  key:
    | 'payment-link'
    | 'post-op-instructions'
    | 'external-order-copy'
    | 'external-order-copy-guardian'
    | 'satisfaction-survey',
  clinicName: string,
  language: MessageLanguage,
  text: MessageText,
): string {
  const overrides = { [language]: text };
  const url = S.enlace.sample;
  switch (key) {
    case 'payment-link':
      return clinicWhatsAppText(
        key,
        language,
        overrides,
        { paciente: S.paciente.sample, clinica: clinicName, enlace: url },
        () =>
          paymentLinkWhatsAppMessage({
            firstName: S.paciente.sample,
            clinicName,
            url,
            language,
          }),
      );
    case 'post-op-instructions':
      return clinicWhatsAppText(
        key,
        language,
        overrides,
        { paciente: S.paciente.sample, clinica: clinicName, enlace: url },
        () =>
          postOpWhatsAppMessage({
            firstName: S.paciente.sample,
            clinicName,
            url,
            language,
          }),
      );
    // DX-171
    case 'satisfaction-survey':
      return surveyWhatsAppText(
        {
          firstName: S.paciente.sample,
          clinicName,
          dateLabel: S.fecha.sample,
          url,
          language,
        },
        overrides,
      );
    default: {
      const guardian = key === 'external-order-copy-guardian';
      const name = guardian ? S.responsable.sample : S.paciente.sample;
      const patient = guardian ? S.paciente.sample : null;
      return clinicWhatsAppText(
        key,
        language,
        overrides,
        {
          ...(guardian
            ? { paciente: patient, responsable: name }
            : { paciente: name }),
          clinica: clinicName,
          documento: externalOrderDocumentLabel('LAB', language),
          caduca: S.caduca.sample,
          enlace: url,
        },
        () =>
          externalOrderWhatsAppText({
            language,
            kind: 'LAB',
            name,
            clinic: clinicName,
            patient,
            expiresAtLabel: S.caduca.sample,
            url,
          }),
      );
    }
  }
}
