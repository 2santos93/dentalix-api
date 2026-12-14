import type { EmailVarsByTemplate } from '../../notifications/email/domain/email-message';
import type { EditableEmailTemplate } from '../../notifications/email/application/templates/editable-text';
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
  };
  return vars[template] as EmailVarsByTemplate[T];
}

export function sampleConfirmationInput(
  clinicName: string,
  language: string,
): ConfirmationWhatsAppInput {
  return {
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
