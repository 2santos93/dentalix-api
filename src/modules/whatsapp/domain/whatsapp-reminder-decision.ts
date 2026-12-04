import type {
  AppointmentStatus,
  ContactChannel,
  OutboundRecipientKind,
} from '@prisma/client';
import {
  mobileNoticeRecipient,
  type MobileNoticeRecipientInput,
} from '../../patients/domain/communication/notice-recipient';
import {
  REMINDER_CATCH_UP_MS,
  reminderDueAt,
} from '../../reminders/domain/reminder-window';
import {
  addCivilDays,
  civilDateIn,
  zonedStartOfDay,
} from '../../../shared/time/civil-day';

/**
 * DX-126: por qué un recordatorio de WhatsApp no sale. Se registra en el log
 * y, si ya había fila pendiente, la cancela con el motivo. DX-126-bis/ter:
 * NO_OPT_IN, NO_MOBILE y RESPONSIBLE_NO_MOBILE dejan además su fila «no
 * enviado» aunque no la hubiera (la cifra «No enviados» del panel).
 */
export type WhatsappSkipReason =
  | 'DELETED'
  | 'CANCELLED'
  | 'COMPLETED'
  | 'NO_SHOW'
  | 'IN_CLINIC'
  | 'RESCHEDULED'
  | 'CONFIRMED'
  | 'DISABLED'
  | 'NOT_CONFIGURED'
  | 'TOO_LATE'
  | 'OPTED_OUT'
  | 'CHANNEL_NOT_WHATSAPP'
  | 'NO_OPT_IN'
  | 'NO_MOBILE'
  /** DX-126-bis: menor con responsable de avisos, ninguno con móvil válido. */
  | 'RESPONSIBLE_NO_MOBILE';

/** Lo que decide si el paciente recibe el recordatorio por WhatsApp. */
export interface WhatsappContact {
  contactChannel: ContactChannel;
  whatsappOptInAt: Date | null;
  reminderOptOutAt: Date | null;
  /**
   * E.164 del móvil AL QUE VA (el del paciente o, DX-126-bis, el de su
   * responsable) si es válido y de tipo móvil; si no, null.
   */
  mobileE164: string | null;
  /** DX-126-bis: debía ir al responsable y ninguno tiene móvil válido. */
  responsibleWithoutMobile?: boolean;
}

/** DX-126-bis: a quién y a qué móvil va el recordatorio por WhatsApp. */
export interface WhatsappRecipient {
  kind: OutboundRecipientKind;
  mobileE164: string | null;
  /** Menor cuyo responsable de avisos no tiene móvil válido: no sale. */
  responsibleWithoutMobile: boolean;
}

/**
 * DX-126-bis: el destinatario del recordatorio con la regla de DX-203 (la del
 * email, ver `mobileNoticeRecipient`): un menor o un paciente sin móvil
 * válido, al móvil del responsable que recibe avisos. Un menor cuyo
 * responsable no tiene móvil válido NO lo recibe en su propio móvil (el
 * email sí cae en el del menor saludando al responsable; un WhatsApp al
 * teléfono de un niño no): no sale y queda el motivo. El canal, el
 * consentimiento y la baja que cuentan son los del PACIENTE (los aplica
 * `decideWhatsappReminder`); la baja del responsable que es paciente, la suya.
 */
export function whatsappRecipient(
  input: MobileNoticeRecipientInput,
): WhatsappRecipient {
  const r = mobileNoticeRecipient(input);
  if (r.kind === 'RESPONSIBLE') {
    return {
      kind: 'RESPONSIBLE',
      mobileE164: r.mobileE164,
      responsibleWithoutMobile: false,
    };
  }
  if (r.kind === 'GUARDIAN') {
    return {
      kind: 'RESPONSIBLE',
      mobileE164: null,
      responsibleWithoutMobile: true,
    };
  }
  return {
    kind: 'PATIENT',
    mobileE164: r.mobileE164,
    responsibleWithoutMobile: false,
  };
}

export interface WhatsappDecisionInput {
  appointment: { status: AppointmentStatus; start: Date; deleted: boolean };
  /** Hora de inicio con la que se encoló (la de la clave de idempotencia). */
  expectedStart: Date;
  leadHours: number;
  /** Ajustes VIGENTES de la sede; null = sin fila (desactivado). */
  settings: { whatsappEnabled: boolean; whatsappLeadHours: number[] } | null;
  /** ¿La clínica tiene su canal de WhatsApp configurado? */
  channelConfigured: boolean;
  contact: WhatsappContact;
  /** Zona de la sede: «el mismo día» es su día civil. */
  timeZone: string;
  now: Date;
}

export type WhatsappDecision =
  { action: 'SEND' } | { action: 'SKIP'; reason: WhatsappSkipReason };

const STATUS_SKIP: Partial<Record<AppointmentStatus, WhatsappSkipReason>> = {
  CANCELLED: 'CANCELLED',
  COMPLETED: 'COMPLETED',
  NO_SHOW: 'NO_SHOW',
  ARRIVED: 'IN_CLINIC',
  IN_CHAIR: 'IN_CLINIC',
  READY_FOR_CHECKOUT: 'IN_CLINIC',
};

/**
 * ¿El recordatorio sale el MISMO día civil (de la sede) que la cita? El de
 * 2 h antes de una cita de las 10:00, sí; el de 48 h, no. Una cita confirmada
 * solo recibe el del mismo día.
 */
export function isSameDayReminder(
  start: Date,
  leadHours: number,
  timeZone: string,
): boolean {
  return (
    civilDateIn(reminderDueAt(start, leadHours), timeZone) ===
    civilDateIn(start, timeZone)
  );
}

/**
 * Revisión JUSTO antes de enviar, con todo releído: entre el barrido y la
 * hora del envío la cita pudo cancelarse, confirmarse, reprogramarse (otra
 * clave: el horario nuevo genera el suyo) o pasar, la sede apagar el canal y
 * el paciente darse de baja o cambiar de canal. El primer motivo gana.
 */
export function decideWhatsappReminder(
  input: WhatsappDecisionInput,
): WhatsappDecision {
  const { appointment, settings, contact } = input;
  if (appointment.deleted) return { action: 'SKIP', reason: 'DELETED' };
  const byStatus = STATUS_SKIP[appointment.status];
  if (byStatus) return { action: 'SKIP', reason: byStatus };
  if (appointment.start.getTime() !== input.expectedStart.getTime()) {
    return { action: 'SKIP', reason: 'RESCHEDULED' };
  }
  if (
    appointment.status === 'CONFIRMED' &&
    !isSameDayReminder(appointment.start, input.leadHours, input.timeZone)
  ) {
    return { action: 'SKIP', reason: 'CONFIRMED' };
  }
  if (!input.channelConfigured) {
    return { action: 'SKIP', reason: 'NOT_CONFIGURED' };
  }
  if (
    !settings?.whatsappEnabled ||
    !settings.whatsappLeadHours.includes(input.leadHours)
  ) {
    return { action: 'SKIP', reason: 'DISABLED' };
  }
  const now = input.now.getTime();
  const due = reminderDueAt(appointment.start, input.leadHours).getTime();
  if (appointment.start.getTime() <= now || due <= now - REMINDER_CATCH_UP_MS) {
    return { action: 'SKIP', reason: 'TOO_LATE' };
  }
  // DX-128: la baja se respeta en todo envío automático.
  if (contact.reminderOptOutAt) return { action: 'SKIP', reason: 'OPTED_OUT' };
  if (contact.contactChannel !== 'WHATSAPP') {
    return { action: 'SKIP', reason: 'CHANNEL_NOT_WHATSAPP' };
  }
  if (!contact.whatsappOptInAt) return { action: 'SKIP', reason: 'NO_OPT_IN' };
  if (contact.responsibleWithoutMobile) {
    return { action: 'SKIP', reason: 'RESPONSIBLE_NO_MOBILE' };
  }
  if (!contact.mobileE164) return { action: 'SKIP', reason: 'NO_MOBILE' };
  return { action: 'SEND' };
}

/**
 * Un trabajo por (cita, antelación, hora de inicio), como el email (DX-026)
 * pero con su prefijo: los dos canales no se pisan.
 */
export function whatsappReminderIdempotencyKey(
  appointmentId: string,
  leadHours: number,
  start: Date,
): string {
  return `whatsapp-reminder:${appointmentId}:${leadHours}h:${start.toISOString()}`;
}

/** Mes civil de la sede que contiene `now`: [desde, hasta). */
export function sedeMonthRange(
  now: Date,
  timeZone: string,
): { month: string; from: Date; to: Date } {
  const today = civilDateIn(now, timeZone);
  const first = `${today.slice(0, 7)}-01`;
  const nextFirst = `${addCivilDays(first, 32).slice(0, 7)}-01`;
  return {
    month: today.slice(0, 7),
    from: zonedStartOfDay(first, timeZone),
    to: zonedStartOfDay(nextFirst, timeZone),
  };
}

/** ¿Con `used` mensajes del mes ya no cabe otro? Sin tope, nunca. */
export function monthlyCapReached(used: number, cap: number | null): boolean {
  return cap !== null && used >= cap;
}
