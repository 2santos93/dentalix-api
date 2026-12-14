import { clinicWhatsAppText } from '../../message-templates/domain/clinic-text';
import type {
  MessageLanguage,
  MessageText,
} from '../../message-templates/domain/message-catalog';

/**
 * DX-171: el texto prellenado del wa.me de la encuesta. Solo el nombre de pila,
 * la clínica, el día de la cita y el enlace: nada clínico (un chat no es un
 * canal seguro).
 */
export function surveyWhatsAppMessage(input: {
  firstName: string | null;
  clinicName: string;
  dateLabel: string;
  url: string;
  language: MessageLanguage;
}): string {
  const { firstName, clinicName, dateLabel, url } = input;
  if (input.language === 'en') {
    return `${firstName ? `Hello ${firstName}` : 'Hello'}, this is ${clinicName}. How was your visit on ${dateLabel}? Tell us in a minute here: ${url}`;
  }
  return `${firstName ? `Hola ${firstName}` : 'Hola'}, te saludamos de ${clinicName}. ¿Cómo fue tu visita del ${dateLabel}? Cuéntanos en un minuto aquí: ${url}`;
}

/**
 * El wa.me con el texto de la clínica para ese idioma o, si no hay o no sale,
 * el de siempre (DX-565-ter, `clinicWhatsAppText`).
 */
export function surveyWhatsAppText(
  input: Parameters<typeof surveyWhatsAppMessage>[0],
  overrides: Readonly<Partial<Record<MessageLanguage, MessageText | null>>>,
): string {
  return clinicWhatsAppText(
    'satisfaction-survey',
    input.language,
    overrides,
    {
      paciente: input.firstName,
      clinica: input.clinicName,
      fecha: input.dateLabel,
      enlace: input.url,
    },
    () => surveyWhatsAppMessage(input),
  );
}
